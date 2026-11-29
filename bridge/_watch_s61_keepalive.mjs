#!/usr/bin/env node
// §61 live verification: watch claude-wire.log for keepalive rows written
// after a given time. Exits 0 on the first keepalive row (prints it), or 1
// after the deadline.
// Usage: node _watch_s61_keepalive.mjs <sinceISO> [timeoutSec=420]
import { readFileSync } from "node:fs";
import { join } from "node:path";

const since = Date.parse(process.argv[2] || new Date().toISOString());
const deadline = Date.now() + Number(process.argv[3] || 420) * 1000;
const file = join(import.meta.dirname, "claude-wire.log");
function scan() {
  const hits = [];
  for (const line of readFileSync(file, "utf8").split("\n").slice(-400)) {
    if (!line.includes('"keepalive"')) continue;
    try { const r = JSON.parse(line); if (Date.parse(r.at) >= since) hits.push(r); } catch {}
  }
  return hits;
}
const timer = setInterval(() => {
  const hits = scan();
  if (hits.length) {
    for (const h of hits) console.log(JSON.stringify(h));
    clearInterval(timer);
    process.exit(0);
  }
  if (Date.now() > deadline) { console.log("no keepalive row before deadline"); clearInterval(timer); process.exit(1); }
}, 5000);
