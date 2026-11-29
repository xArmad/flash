// Print the shape (keys / block types / sizes) of the first few lines of a
// Cursor agent transcript, without dumping content.
import { readFileSync } from "node:fs";
const file = process.argv[2];
const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
console.log(`lines=${lines.length}`);
const shape = (v, d = 0) => {
  if (d > 3) return "…";
  if (Array.isArray(v)) return `[${v.length}:${v.length ? shape(v[0], d + 1) : ""}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).map((k) => `${k}:${shape(v[k], d + 1)}`).join(",")}}`;
  if (typeof v === "string") return `s${v.length}`;
  return typeof v;
};
const seen = new Set();
for (const l of lines) {
  let o;
  try { o = JSON.parse(l); } catch { continue; }
  const s = shape(o).slice(0, 400);
  const key = s.replace(/\d+/g, "");
  if (seen.has(key)) continue;
  seen.add(key);
  console.log(s);
  if (seen.size >= 8) break;
}
