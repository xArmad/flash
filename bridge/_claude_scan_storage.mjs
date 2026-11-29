import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = "C:\\Users\\armad\\AppData\\Local\\Packages\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\Claude";
const needles = ["sessionKey", "sk-ant-oat", "sk-ant-", "refresh_token", "oauth:token"];
const hits = [];

function walk(dir, depth) {
  if (depth > 4) return;
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    let st;
    try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) { walk(path, depth + 1); continue; }
    if (st.size > 80_000_000 || st.size === 0) continue;
    const ext = name.toLowerCase();
    if (!/\.(log|ldb|json|txt|localstorage)$/.test(ext) && !ext.includes("level")) continue;
    let buf;
    try { buf = readFileSync(path); } catch { continue; }
    const text = buf.toString("latin1");
    for (const needle of needles) {
      const at = text.indexOf(needle);
      if (at >= 0) hits.push({ file: path.slice(root.length), needle, at, size: st.size });
    }
  }
}
walk(root, 0);
console.log(JSON.stringify(hits, null, 2));
