// §66c 2026-11-01 — one-time redaction of prompt text already in the logs.
//
// Owner: "Do not leave those gaps, fix those too, the logs, everything."
// From §66c on, the slot writes no prompt text to its logs (subagent-start
// keeps only descChars, the wire row's revertRefusal keeps no preview). Rows
// written before that still carry it:
//   flash-slot.log & co:  pi-slot subagent-start ... desc="<first 80 chars>"
//   claude-wire.log:      "revertRefusal":{"pairs":[{"preview":"<reply text>"}]}
// This rewrites only those fields. It never prints what it removes.
//
// Usage: node bridge\_s66c_redact_logs.mjs          (dry run: counts only)
//        node bridge\_s66c_redact_logs.mjs --apply  (rewrite)
// A file that grows while it is read is retried a few times, then skipped,
// so a line the live slot appends is never lost.
import fs from "node:fs";
import path from "node:path";

const here = import.meta.dirname;
const apply = process.argv.includes("--apply");
const TEXT_LOGS = ["flash-slot.log", "pi-slot.stderr.log", "slot-err.log", "pi-slot.restart.log", "pi-slot-crash.log"];
const WIRE_LOG = "claude-wire.log";

// desc was the last field on its line and could itself hold a quote, so the
// whole rest of the line goes.
const DESC_RE = /(pi-slot subagent-start [^\n]*?)desc="[^\n]*/g;

function redactText(text) {
  let n = 0;
  const out = text.replace(DESC_RE, (_m, head) => {
    n += 1;
    return `${head}desc=[redacted §66c]`;
  });
  return { out, n };
}

function redactWire(text) {
  let n = 0;
  const lines = text.split("\n").map((line) => {
    if (!line.includes("\"preview\"")) return line;
    let row;
    try { row = JSON.parse(line); } catch { return line; }
    if (!row?.revertRefusal || typeof row.revertRefusal !== "object") return line;
    // Older rows (§57) used other shapes; drop a preview at any depth.
    let touched = false;
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Object.prototype.hasOwnProperty.call(node, "preview")) { delete node.preview; touched = true; n += 1; }
      for (const value of Object.values(node)) walk(value);
    };
    walk(row.revertRefusal);
    return touched ? JSON.stringify(row) : line;
  });
  return { out: lines.join("\n"), n };
}

function rewrite(file, redact) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let before;
    let text;
    try {
      before = fs.statSync(file);
      text = fs.readFileSync(file, "utf8");
    } catch {
      return { file, outcome: "missing" };
    }
    const { out, n } = redact(text);
    if (!n) return { file, outcome: "clean", n: 0 };
    if (Buffer.byteLength(text, "utf8") !== before.size) continue;
    if (!apply) return { file, outcome: "would-redact", n };
    const now = fs.statSync(file);
    if (now.size !== before.size || now.mtimeMs !== before.mtimeMs) continue;
    const tmp = `${file}.redact-${process.pid}`;
    fs.writeFileSync(tmp, out, "utf8");
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
      const again = fs.statSync(file);
      if (again.size !== before.size) continue;
      fs.writeFileSync(file, out, "utf8");
    }
    return { file, outcome: "redacted", n };
  }
  return { file, outcome: "busy-skipped" };
}

const results = [];
for (const name of TEXT_LOGS) results.push(rewrite(path.join(here, name), redactText));
results.push(rewrite(path.join(here, WIRE_LOG), redactWire));
for (const r of results) console.log(`${r.outcome.padEnd(13)} ${String(r.n ?? "").padStart(4)}  ${path.basename(r.file)}`);
const left = results.filter((r) => r.outcome === "would-redact" || r.outcome === "busy-skipped").length;
process.exit(apply && left ? 1 : 0);
