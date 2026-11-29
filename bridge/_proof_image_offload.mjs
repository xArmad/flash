/**
 * @proof-kind offline
 * Proof for image-offload.mjs: screenshots become file references, the model
 * sees the same images, and nothing can make a turn fail.
 */
import { offloadImages, offloadSites, imageKey, usesFiles, isFileRefusal, MIN_OFFLOAD_BYTES, KEEP_INLINE_TAIL } from "./image-offload.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` - ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const b64 = (seed, n) => Buffer.alloc(n, seed).toString("base64");
const img = (seed, n = 200_000) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b64(seed, n) } });

function chat({ frames = 30, repeat = false } = {}) {
  const messages = [];
  for (let i = 0; i < frames; i += 1) {
    messages.push({ role: "assistant", content: [{ type: "text", text: `step ${i}` }, { type: "tool_use", id: `t${i}`, name: "Screenshot", input: {} }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: `frame ${i}` }, img(repeat ? 1 : i + 1)] }] });
  }
  messages.push({ role: "user", content: [{ type: "text", text: "what next?" }, img(250)] });
  return { model: "claude-opus-5-5", max_tokens: 1000, messages };
}

function memCache() {
  const map = new Map();
  return { map, get: (k) => map.get(k), set: (k, v) => map.set(k, v) };
}
const NOW = 1_800_000_000_000;
function fakeUpload(log) {
  let n = 0;
  return async ({ bytes: b, mediaType }) => {
    n += 1;
    log.push({ size: b.length, mediaType });
    return { fileId: `file_${n}`, expiresAtMs: NOW + 30 * 86_400_000 };
  };
}

// 1. Big chat: images become file refs, body shrinks, text untouched.
{
  const body = chat();
  const before = bytes(body);
  const log = [];
  const cache = memCache();
  const r = await offloadImages(body, { cache, upload: fakeUpload(log), now: () => NOW });
  const after = bytes(r.body);
  check("a screenshot-heavy body is reduced to a small fraction", after < before / 10, `before=${before} after=${after}`);
  // The last frame's tool_result sits in the newest 2 messages, so 29 of 30 frames are offloaded.
  check("every eligible screenshot became a file reference", r.offloaded === 29 && r.failed === 0, JSON.stringify({ o: r.offloaded, f: r.failed }));
  check("each distinct image is uploaded once", log.length === 29 && r.uploaded === 29);
  check("the newest message's image stays inline (the turn never waits on an upload)", JSON.stringify(r.body.messages.at(-1)).includes('"type":"base64"'));
  check("message count and every text block are unchanged", r.body.messages.length === body.messages.length &&
    r.body.messages.every((m, i) => JSON.stringify(m.content.filter((c) => c.type === "text")) === JSON.stringify(body.messages[i].content.filter((c) => c.type === "text"))));
  check("tool_use/tool_result pairing is unchanged", r.body.messages.every((m, i) => JSON.stringify(m).match(/"t\d+"/g)?.join() === JSON.stringify(body.messages[i]).match(/"t\d+"/g)?.join()));
  check("the input body is not mutated", bytes(body) === before);
  check("usesFiles detects the references", usesFiles(r.body) && !usesFiles(body));

  // 2. Next turn: nothing re-uploaded, identical references (stable prefix for the prompt cache).
  const log2 = [];
  const next = await offloadImages(body, { cache, upload: fakeUpload(log2), now: () => NOW + 60_000 });
  check("the next turn re-uploads nothing", log2.length === 0 && next.reused === 29);
  check("the next turn produces byte-identical references", JSON.stringify(next.body.messages.slice(0, -1)) === JSON.stringify(r.body.messages.slice(0, -1)));

  // 3. A file close to expiry is refreshed before it can vanish mid-chat.
  const log3 = [];
  const late = await offloadImages(body, { cache, upload: fakeUpload(log3), now: () => NOW + 29.5 * 86_400_000 });
  check("files within a day of expiry are re-uploaded", log3.length === 29 && late.uploaded === 29);
}

// 4. Same screenshot repeated: one upload, all references identical.
{
  const log = [];
  const r = await offloadImages(chat({ frames: 10, repeat: true }), { cache: memCache(), upload: fakeUpload(log), now: () => NOW });
  check("a repeated identical screenshot is uploaded once", log.length === 1 && r.offloaded === 9);
}

// 5. Upload failure: the image stays inline, the request still goes out.
{
  const body = chat({ frames: 5 });
  const r = await offloadImages(body, { cache: memCache(), upload: async () => { throw new Error("network down"); }, now: () => NOW });
  check("an upload failure leaves every image inline and changes nothing", !r.changed && r.failed === 4 && r.body === body);
}

// 6. Partial failure: an upload that fails twice stays inline; one that fails once is retried and succeeds.
{
  let n = 0;
  const flaky = async () => { n += 1; if (n % 2) throw new Error("flaky"); return { fileId: `f${n}`, expiresAtMs: NOW + 86_400_000 * 30 }; };
  const r = await offloadImages(chat({ frames: 6 }), { cache: memCache(), upload: flaky, now: () => NOW, concurrency: 1 });
  check("an upload that fails once is retried and succeeds", r.offloaded === 5 && r.failed === 0, JSON.stringify({ o: r.offloaded, f: r.failed }));
  const always = await offloadImages(chat({ frames: 6 }), { cache: memCache(), upload: async () => { throw new Error("down"); }, now: () => NOW });
  check("an upload that keeps failing leaves only that image inline", always.offloaded === 0 && always.failed === 5 && !always.changed);
}

// 6b. Parallel uploads with a per-turn cap: the first turn of a huge chat stays fast.
{
  let inFlight = 0;
  let peak = 0;
  const slow = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight -= 1;
    return { fileId: `p${Math.random()}`, expiresAtMs: NOW + 30 * 86_400_000 };
  };
  const cache = memCache();
  const t = Date.now();
  const r = await offloadImages(chat({ frames: 60 }), { cache, upload: slow, now: () => NOW, concurrency: 8, maxNewPerTurn: 40 });
  const ms = Date.now() - t;
  check("uploads run in parallel (8 at a time)", peak === 8, `peak=${peak}`);
  check("a turn uploads at most 40 new screenshots; the rest wait for later turns", r.uploaded === 40 && r.deferred === 19, JSON.stringify({ u: r.uploaded, d: r.deferred }));
  check("40 uploads of 30 ms finish in well under the serial 1.2 s", ms < 600, `ms=${ms}`);
  const again = await offloadImages(chat({ frames: 60 }), { cache, upload: slow, now: () => NOW, concurrency: 8, maxNewPerTurn: 40 });
  check("the next turn reuses 40 and uploads the remaining 19", again.reused === 40 && again.uploaded === 19 && again.deferred === 0);
}

// 7. Small images and a short chat are left alone.
{
  const small = { messages: [{ role: "user", content: [img(9, 1000)] }, { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: [{ type: "text", text: "hi" }] }] };
  check("an image under the minimum size is not offloaded", offloadSites(small.messages).length === 0 && MIN_OFFLOAD_BYTES > 2000);
  check(`the newest ${KEEP_INLINE_TAIL} messages are never offloaded`, offloadSites(chat({ frames: 1 }).messages).every((s) => s.m < 3 - KEEP_INLINE_TAIL + 1));
}

// 8. Cache markers on an image survive the swap.
{
  const body = chat({ frames: 3 });
  body.messages[1].content[0].content[1].cache_control = { type: "ephemeral" };
  const r = await offloadImages(body, { cache: memCache(), upload: fakeUpload([]), now: () => NOW });
  check("a cache_control marker on an image is kept on its reference", JSON.stringify(r.body.messages[1]).includes('"cache_control":{"type":"ephemeral"}'));
}

// 9. Refusal detection for an expired or missing file.
check("a 400 naming a missing file is detected", isFileRefusal(400, "file_id file_abc not found"));
check("a normal 400 is not treated as a file refusal", !isFileRefusal(400, "messages.3: tool_use ids must be unique"));
check("imageKey is stable and content-addressed", imageKey(img(3).source) === imageKey(img(3).source) && imageKey(img(3).source) !== imageKey(img(4).source));

console.log(failures ? `\n${failures} FAILED` : "\nALL GREEN");
process.exitCode = failures ? 1 : 0;
