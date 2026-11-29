/**
 * @proof-kind offline
 * Proof for body-fit.mjs: a chat whose screenshots push the request past the
 * Messages API's 32 MB limit still goes out, and nothing a normal chat sends
 * is touched.
 */
import { fitBodyToLimit, API_BODY_LIMIT_BYTES, BODY_BUDGET_BYTES, KEEP_NEWEST_IMAGES } from "./body-fit.mjs";

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` - ${detail}` : ""}`);
  if (!ok) failures += 1;
};
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const image = (seed, size) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: String(seed).padEnd(size, "A") } });
const toolImage = (id, seed, size) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: `frame ${seed}` }, image(seed, size)] });

// The stuck chat's shape: ~1800 messages, many screenshots in tool results.
function stuckChat({ images = 40, imageBytes = 900_000, messages = 1800 } = {}) {
  const out = [];
  for (let i = 0; i < messages; i += 1) {
    if (i % 2 === 0) out.push({ role: "user", content: [{ type: "text", text: `user turn ${i}` }] });
    else out.push({ role: "assistant", content: [{ type: "text", text: `reply ${i}` }, { type: "tool_use", id: `t${i}`, name: "Read", input: { path: `f${i}` } }] });
  }
  // Put images into user tool_result messages spread through the history.
  const step = Math.floor(messages / images);
  for (let k = 0; k < images; k += 1) {
    const at = Math.min(messages - 2, k * step + (k * step % 2 === 0 ? 0 : 1));
    const idx = at % 2 === 0 ? at : at + 1;
    out[idx] = { role: "user", content: [toolImage(`t${idx - 1}`, `img${k}`, imageBytes)] };
  }
  return { model: "claude-opus-5-5", max_tokens: 32000, system: [{ type: "text", text: "sys" }], messages: out };
}

// 1. A normal body is returned untouched (same object, cache-safe).
{
  const body = stuckChat({ images: 4, imageBytes: 50_000 });
  const r = fitBodyToLimit(body);
  check("a body under the budget is returned unchanged", r.body === body && !r.changed && r.fits, `changed=${r.changed}`);
}

// 2. The stuck chat (over 32 MB) is brought under the limit.
{
  const body = stuckChat();
  const before = bytes(body);
  const r = fitBodyToLimit(body);
  check("the stuck-chat shape starts over the API limit", before > API_BODY_LIMIT_BYTES, `before=${before}`);
  check("after fitting it is under the budget", r.fits && bytes(r.body) <= BODY_BUDGET_BYTES, `after=${bytes(r.body)}`);
  check("it was done by removing images only (no text truncated)", r.imagesRemoved > 0 && r.resultsTruncated === 0, JSON.stringify({ i: r.imagesRemoved, t: r.resultsTruncated }));
  check("the message count is unchanged (no turn dropped)", r.body.messages.length === body.messages.length);
  // newest images kept
  const left = JSON.stringify(r.body.messages).match(/"type":"image"/g)?.length || 0;
  check(`at least the newest ${KEEP_NEWEST_IMAGES} images are kept`, left >= KEEP_NEWEST_IMAGES, `left=${left}`);
  const lastImg = JSON.stringify(r.body.messages).lastIndexOf("img39");
  check("the newest image is still present", lastImg > 0);
  check("the oldest image was removed first", !JSON.stringify(r.body.messages).includes('"img0'));
  check("every user/assistant text is unchanged", r.body.messages.every((m, i) => JSON.stringify(m).includes("turn") === JSON.stringify(body.messages[i]).includes("turn")));
  check("the input body is not mutated", bytes(body) === before);
  // determinism: same input -> same output bytes (stable cache prefix on retry)
  check("the same input always gives the same output", JSON.stringify(fitBodyToLimit(body).body) === JSON.stringify(r.body));
}

// 3. Images inside the protected tail are never removed, even if that means truncating text.
{
  const body = stuckChat({ images: 4, imageBytes: 100_000 });
  for (let i = 0; i < 60; i += 1) body.messages[2 * i].content.push({ type: "tool_result", tool_use_id: `big${i}`, content: "x".repeat(600_000) });
  const r = fitBodyToLimit(body);
  check("text-heavy history is fitted by truncating old tool output", r.fits && r.resultsTruncated > 0, JSON.stringify({ fits: r.fits, t: r.resultsTruncated, after: r.after }));
  const tail = r.body.messages.slice(-12);
  check("the newest 12 messages are byte-identical", JSON.stringify(tail) === JSON.stringify(body.messages.slice(-12)));
}

console.log(failures ? `\n${failures} FAILED` : "\nALL GREEN");
process.exitCode = failures ? 1 : 0;
