/**
 * Measure whether pi-slot SSE emits deltas over time or dumps at the end.
 * Instant dump = all chunks arrive within ~50ms of each other after a long wait.
 */
const session = `stream-timing-${Date.now()}`;
const t0 = Date.now();
const marks = [];

const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
  method: "POST",
  headers: {
    authorization: "Bearer pi-slot-local",
    "content-type": "application/json",
    "x-reversecursor-session": session,
  },
  body: JSON.stringify({
    model: "deepseek-v4.1-flash[context=1m,reasoning=high]",
    reasoning_effort: "high",
    stream: true,
    messages: [
      {
        role: "user",
        content:
          "Workspace Path: C:\\Users\\armad\\Documents\\reversecursor-playground\n\n" +
          "Think step by step about 23*27, then write a 4-sentence explanation of the product. " +
          "No tools.",
      },
    ],
  }),
});

let reasoning = 0;
let text = 0;
let firstReasoning = null;
let firstText = null;
let lastAt = t0;

for await (const chunk of res.body) {
  const now = Date.now();
  const s = Buffer.from(chunk).toString("utf8");
  let gotR = 0;
  let gotT = 0;
  for (const line of s.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      const j = JSON.parse(data);
      const d = j.choices?.[0]?.delta || {};
      if (d.reasoning_content) {
        gotR += d.reasoning_content.length;
        if (firstReasoning == null) firstReasoning = now - t0;
      }
      if (d.content) {
        gotT += d.content.length;
        if (firstText == null) firstText = now - t0;
      }
    } catch {}
  }
  if (gotR || gotT) {
    marks.push({
      atMs: now - t0,
      gapMs: now - lastAt,
      r: gotR,
      t: gotT,
      bytes: chunk.length,
    });
    lastAt = now;
    reasoning += gotR;
    text += gotT;
  }
}

const gaps = marks.map((m) => m.gapMs).slice(1);
const maxGap = gaps.length ? Math.max(...gaps) : 0;
const medianGap = gaps.length
  ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]
  : 0;
// Instant dump heuristic: almost all payload in one or two network reads after long silence
// Honest stream: many chunk events over wall time (not one dump). Gaps may be
// small when Flash is fast — that is real generation speed, not a drip buffer.
const live = marks.length >= 5 && reasoning + text > 50;
const dumpy = marks.length <= 2 && reasoning + text > 100;

console.log(
  JSON.stringify(
    {
      totalMs: Date.now() - t0,
      firstReasoningMs: firstReasoning,
      firstTextMs: firstText,
      reasoningChars: reasoning,
      textChars: text,
      chunkEvents: marks.length,
      maxGapMs: maxGap,
      medianGapMs: medianGap,
      live,
      dumpy,
      first5: marks.slice(0, 5),
      last5: marks.slice(-5),
    },
    null,
    2,
  ),
);
process.exit(live && !dumpy ? 0 : 2);
