import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const dir = join(import.meta.dirname, "pi-sessions");
const f = readdirSync(dir).filter(n => n.endsWith(".jsonl") && n.includes("--anthropic")).map(n => ({n, t: statSync(join(dir,n)).mtimeMs})).sort((a,b)=>b.t-a.t)[0];
const lines = readFileSync(join(dir, f.n), "utf8").split(/\r?\n/).filter(Boolean);
let seen = 0;
for (const line of lines) {
  let o; try { o = JSON.parse(line); } catch { continue; }
  const m = o.message || o;
  if (m.role !== "user") continue;
  const text = (Array.isArray(m.content) ? m.content.map(b => b.text || "").join("\n") : String(m.content || ""));
  if (text.length < 20000) continue;
  seen++;
  console.log("user msg chars", text.length);
  const re = /<([a-z_]+)>([\s\S]*?)<\/\1>/g; let x;
  const sizes = [];
  while ((x = re.exec(text))) sizes.push([x[1], x[2].length]);
  sizes.sort((a,b)=>b[1]-a[1]);
  console.log(sizes.slice(0, 12));
  if (seen >= 2) break;
}
