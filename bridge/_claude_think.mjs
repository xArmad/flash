import { readFileSync } from "node:fs";

const full = "C:/Users/armad/Documents/reversecursor/bridge/pi-sessions/2026-10-25T15-14-44-388Z_2f7e19e8-dc6e-48bb-9d28-10b7e17f7ca3--anthropic-f3ba172f.jsonl";
const lines = readFileSync(full, "utf8").split(/\n/).filter(Boolean);
let n = 0;
for (const line of lines) {
  const row = JSON.parse(line);
  const msg = row.message || {};
  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const kinds = blocks.map((block) => block?.type).filter(Boolean);
  if (!kinds.length && row.type !== "message") continue;
  if (row.type !== "message") continue;
  n += 1;
  const think = blocks.filter((block) => block?.type === "thinking" || block?.type === "reasoning");
  const keys = think.length ? Object.keys(think[0]).join(",") : "";
  const sig = think.length ? Boolean(think[0].signature || think[0].thinkingSignature) : false;
  console.log(n, msg.role, kinds.join("+") || "(text)", think.length ? "thinkKeys=" + keys + " hasSig=" + sig : "");
}
