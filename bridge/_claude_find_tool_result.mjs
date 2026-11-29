import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const root = "C:\\Users\\armad\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude";
const needle = "parent_message_uuid";
const hits = [];
function walk(dir, depth) {
  if (depth > 5 || hits.length > 8) return;
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) { walk(path, depth + 1); continue; }
    if (st.size > 15_000_000 || st.size < 1000) continue;
    let text;
    try { text = readFileSync(path).toString("latin1"); } catch { continue; }
    const at = text.indexOf(needle);
    if (at >= 0) hits.push(path.slice(root.length) + "@" + at + " size " + st.size);
  }
}
walk(root, 0);
console.log(hits.join("\n") || "none");
