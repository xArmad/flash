// s74: are consecutive <rules> re-sends in a the engine session real content changes,
// or the same rule bodies in a different order? Usage: node _audit_rules_order.mjs <file.jsonl>
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const h = (s) => createHash("sha256").update(s).digest("hex").slice(0, 8);
let prev = null;
for (const line of readFileSync(process.argv[2], "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const m = row.message;
  if (m?.role !== "user") continue;
  const text = typeof m.content === "string" ? m.content : (m.content || []).map((p) => p?.text || "").join("\n");
  const block = /<rules>[\s\S]*?<\/rules>/.exec(text)?.[0];
  if (!block) continue;
  const bodies = [...block.matchAll(/<user_rule>\s*([\s\S]*?)\s*<\/user_rule>/g)].map((x) => x[1]);
  const now = { raw: h(block), sorted: h([...bodies].sort().join("\0")), order: bodies.map(h).join(",") };
  if (prev && now.raw !== prev.raw) {
    console.log(`${row.timestamp?.slice(0, 19)} rules changed: ${now.sorted === prev.sorted ? "SAME rules, DIFFERENT ORDER" : "different content"} (${bodies.length} rules)`);
  }
  prev = now;
}
