// How many tool calls does each assistant response carry? Every response =
// one API request that re-reads the whole history, so 1-call responses are
// the expensive pattern.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "pi-sessions");
const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic")).map((f) => path.join(dir, f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs).slice(0, 3);
for (const f of files) {
  const hist = {};
  let resp = 0, calls = 0;
  for (const l of readFileSync(f, "utf8").split(/\r?\n/)) {
    if (!l.includes('"role":"assistant"')) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    const n = (e.message?.content || []).filter((c) => c.type === "toolCall").length;
    resp += 1; calls += n;
    hist[n] = (hist[n] || 0) + 1;
  }
  console.log(path.basename(f).slice(0, 60), `responses=${resp} toolCalls=${calls} perResponse=${(calls / resp).toFixed(2)} hist=${JSON.stringify(hist)}`);
}
