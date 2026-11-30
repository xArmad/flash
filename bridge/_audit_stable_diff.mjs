// s74 audit: for consecutive re-sends of the stable context on a the engine session's
// active branch, report which stable tag changed (user_info / rules /
// agent_skills / mcp_meta_tool_servers / always_apply_skills) — i.e. whether
// a re-send was caused by a content change or by a reset of slot.lastStable.
// Usage: node bridge/_audit_stable_diff.mjs <file.jsonl>
import { readFileSync } from "node:fs";

const file = process.argv[2];
const byId = new Map();
let last = null;
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  if (row.id) { byId.set(row.id, row); last = row; }
}
const path = [];
for (let cur = last; cur; cur = cur.parentId ? byId.get(cur.parentId) : null) path.push(cur);
path.reverse();
const TAGS = ["user_info", "rules", "agent_skills", "mcp_meta_tool_servers", "always_apply_skills"];
const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((p) => p?.type === "text").map((p) => p.text).join("\n") : "";
let prev = null;
for (const row of path) {
  const msg = row.message;
  if (msg?.role !== "user") continue;
  const t = textOf(msg.content);
  const cur = {};
  for (const tag of TAGS) {
    const m = t.match(new RegExp(`<${tag}[\\s>][\\s\\S]*?</${tag}>`));
    if (m) cur[tag] = m[0];
  }
  if (!Object.keys(cur).length) continue;
  if (prev) {
    const changed = TAGS.filter((tag) => cur[tag] !== undefined && prev[tag] !== undefined && cur[tag] !== prev[tag]);
    let detail = "";
    if (changed.includes("user_info")) {
      const a = prev.user_info, b = cur.user_info;
      let i = 0; while (i < a.length && a[i] === b[i]) i += 1;
      detail = ` user_info diff @${i}: "${a.slice(Math.max(0, i - 30), i + 40).replace(/\s+/g, " ")}" -> "${b.slice(Math.max(0, i - 30), i + 40).replace(/\s+/g, " ")}"`;
    }
    console.log(`${row.timestamp?.slice(0, 19)} resend; changed=[${changed.join(",") || "NONE (lastStable reset)"}]${detail}`);
  } else {
    console.log(`${row.timestamp?.slice(0, 19)} first stable send`);
  }
  prev = cur;
}
