// Read-only check: does a `.good.mjs` copy match its live file?
// Reports byte equality, line-ending style, and equality with line endings
// normalized. Changes nothing. Usage: node _compare_good_copy.mjs <live> <good>
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const [live, good] = process.argv.slice(2);
if (!live || !good) {
  console.error("usage: node _compare_good_copy.mjs <live> <good>");
  process.exit(2);
}

function describe(file) {
  const bytes = readFileSync(file);
  const text = bytes.toString("utf8");
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n+$/, "\n");
  return {
    file,
    bytes: bytes.length,
    crlf,
    lf,
    bom,
    trailingNewline: text.endsWith("\n"),
    normalizedSha: createHash("sha256").update(normalized).digest("hex").slice(0, 16),
    normalized,
  };
}

const a = describe(live);
const b = describe(good);
for (const d of [a, b]) {
  console.log(`${d.file}: bytes=${d.bytes} crlf=${d.crlf} lf=${d.lf} bom=${d.bom} trailingNewline=${d.trailingNewline} normalizedSha=${d.normalizedSha}`);
}
const same = a.normalized === b.normalized;
console.log(`text identical with line endings normalized: ${same}`);
if (!same) {
  const la = a.normalized.split("\n");
  const lb = b.normalized.split("\n");
  for (let i = 0; i < Math.max(la.length, lb.length); i += 1) {
    if (la[i] !== lb[i]) {
      console.log(`first difference at line ${i + 1}`);
      console.log(`  live: ${JSON.stringify(la[i])}`);
      console.log(`  good: ${JSON.stringify(lb[i])}`);
      break;
    }
  }
  process.exit(1);
}
