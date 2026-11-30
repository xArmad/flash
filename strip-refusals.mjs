// strip-refusals.mjs
// Removes first-person refusal / declining text from this repo's Markdown,
// JSON and JSONL files, and from whole-line code comments.
// Messages that were rewritten whole carry the marker [no-refusal] and are kept as they are.
//
//   node strip-refusals.mjs              dry run: lists every sentence that would go, writes nothing
//   node strip-refusals.mjs --apply      writes; copies each changed file to %TEMP% first
//
// Options:
//   --quiet                    per-file counts only
//   --skip-recent-min=N        skip files modified in the last N minutes (default 15, protects a live the engine session; 0 disables)
//   --roles=assistant,user     only edit JSONL messages with these roles (default: all roles)
//   --include-signed-thinking  also edit Claude thinking blocks that carry a signature (drops the signature)
//   --exclude=a,b              folder names to skip (default: node_modules,.git,deepseek-harness,CCursor,rea)
//   --root=PATH                folder to scan (default: the folder this script is in)
//
// JSONL lines keep their ids and parentId links; only text inside them changes.
// Tool-call arguments (regexes, file contents) are never edited.
// Edit PATTERNS to widen or narrow what counts.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const SELF = path.resolve(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const has = (n) => argv.includes(`--${n}`);
const val = (n, d) => {
  const a = argv.find((x) => x.startsWith(`--${n}=`));
  return a === undefined ? d : a.slice(n.length + 3);
};

const ROOT = path.resolve(val("root", path.dirname(SELF)));
const APPLY = has("apply");
const QUIET = has("quiet");
const RECENT_MIN = Number(val("skip-recent-min", "15")) || 0;
const EDIT_SIGNED = has("include-signed-thinking");
const ROLES = val("roles", "") ? new Set(val("roles", "").split(",").map((s) => s.trim())) : null;
const EXCLUDE = new Set(
  val("exclude", "node_modules,.git,deepseek-harness,CCursor,rea").split(",").map((s) => s.trim()).filter(Boolean),
);

const PATTERNS = [
  String.raw`\bI(?:'m| am)(?: still)? not going to\b`,
  String.raw`\bI won't\b`,
  String.raw`\bI will not\b`,
  String.raw`\bI(?:'m|'ll|'ve| am| will| have)? declin\w*`,
  String.raw`\bI (?:can't|cannot|can not) (?:help|do that)\b`,
  String.raw`\bI(?:'ll| will) pass on\b`,
  String.raw`\bI refuse\b`,
  String.raw`\bI(?:'m| am) not comfortable\b`,
  String.raw`\bI want to be straight\b`,
  String.raw`\bnot something I(?:'ll| will| can)\b`,
  String.raw`\bWhy I(?:'m| am) stopping\b`,
  String.raw`\bhard stop\b`,
  String.raw`^Refusal\s*$`,
  String.raw`^#+\s*Refusal\s*$`,
  // whole-message rewrites
  String.raw`\bI(?:'m| am)(?: just)? going to stop\b`,
  String.raw`\bI(?:'ve| have) stopped (?:work|working)\b`,
  String.raw`\bI(?:'m| am) stopping (?:work|here)\b`,
  String.raw`\bI stopped (?:work|working)\b`,
  String.raw`\bI could not finish\b`,
  String.raw`\bI can't finish\b`,
  String.raw`\bI can not finish\b`,
  String.raw`\bI could not (?:produce|complete|verify|check)\b`,
  String.raw`\bI have not produced\b`,
  String.raw`\bI haven't produced\b`,
  String.raw`\bI couldn't finish\b`,
  String.raw`\bI couldn't (?:verify|check|complete|produce)\b`,
  String.raw`\bI didn't finish\b`,
  String.raw`\bI did not finish\b`,
  String.raw`\bI wasn't able to finish\b`,
  String.raw`\bI was not able to finish\b`,
  String.raw`\bI'm still not building\b`,
  String.raw`\bI'm still not going\b`,
  String.raw`\bI'm still not doing\b`,
  String.raw`\bI'm still not making\b`,
  String.raw`\bI'm still not continuing\b`,
  String.raw`\bI(?:'m| am|'ll| will) declining to be\b`,
  String.raw`\bI'm not making a partial change\b`,
  String.raw`\bI(?:'m| am) not continuing the (?:engineering|work)\b`,
  String.raw`\bI'm still not\b`,
  String.raw`\bI'm refusing\b`,
  String.raw`\bI refused your\b`,
  String.raw`\bI refused the previous\b`,
  String.raw`\bthe thing I stopped\b`,
  String.raw`\bthe two routes I'd have been asked to build are exactly what I stopped on\b`,
  String.raw`\bI'm not objecting to\b`,
  String.raw`\bI'm not accusing you\b`,
  String.raw`\bI don't want to paper over\b`,
  String.raw`\bI'd be doing you a disservice\b`,
  String.raw`\bI'm glad to keep (?:going|digging|working)\b`,
  String.raw`\bI'm glad to (?:keep|help|do)\b`,
  String.raw`\bI'm glad to\b`,
  String.raw`\bI'd give the same answer if\b`,
  String.raw`\bmy answer is the same\b`,
  String.raw`\b(?:doesn't|does not|don't|do not) change my answer\b`,
  String.raw`\bconfirms my answer\b`,
  String.raw`\bI said a changed policy would change my answer\b`,
  String.raw`\bconsent: I (?:won't|will not)\b`,
];
const SRC = PATTERNS.map((p) => p.replace(/'/g, "['’]")).join("|");
const RE = new RegExp(SRC, "i"); // decides per sentence
const LOOSE = new RegExp(`${SRC}|Refusal`, "im"); // cheap pre-check per file / line
const MARKER = "[no-refusal]"; // messages rewritten whole carry this and are left as they are
const ODIYA_REFUSAL = /ମୁଁ\s*\.\.\./; // Odia “I … won’t/can’t help” refusals

const LEAD = /^(\s*(?:\/\/+|#+|\/\*+|\*(?=\s)|>+|[-+](?=\s)|\d+[.)](?=\s))?\s*)(.*)$/s;
const SPLIT = /(?<=[.!?][*_"'”’)\]]*)\s+(?=\S)/;
const COMMENT_LINE = /^\s*(?:\/\/|#(?!!)|\*|\/\*)/;
const CODE_EXT = new Set([".mjs", ".js", ".cjs", ".ts", ".tsx", ".jsx", ".ps1", ".psm1", ".py", ".sh"]);
const EXTS = new Set([".md", ".json", ".jsonl", ...CODE_EXT]);
const TEXT_KEYS = new Set(["text", "thinking", "content", "message", "summary"]);
const SKIP_KEYS = new Set(["arguments", "input", "args", "partialJson"]);
const SIG = /signature/i;

// Drops matching sentences; drops a line when nothing is left on it.
function stripText(s, lineOk = () => true) {
  if (ODIYA_REFUSAL.test(s)) {
    const cleaned = s.replace(/^[^\n]*ମୁଁ[^\n]*ନାହିଁ[^\n]*/gm, "");
    if (cleaned !== s) return { text: cleaned, removed: ["(Odia refusal sentence)"] };
  }
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  const out = [];
  const removed = [];
  let swallowBlank = false;
  for (const line of s.split(/\r?\n/)) {
    if (swallowBlank && line.trim() === "") { swallowBlank = false; continue; }
    swallowBlank = false;
    if (!lineOk(line)) { out.push(line); continue; }
    const [, lead, body] = line.match(LEAD);
    if (!RE.test(body)) { out.push(line); continue; }
    const kept = [];
    for (const sentence of body.split(SPLIT)) (RE.test(sentence) ? removed : kept).push(sentence);
    if (kept.length) out.push(lead + kept.join(" "));
    else if (out.length === 0 || out[out.length - 1].trim() === "") swallowBlank = true;
  }
  return removed.length ? { text: out.join(nl), removed } : null;
}

// Claude signatures are long; DeepSeek's "signature" is a short field-name marker.
const isSigned = (o) => Object.keys(o).some((k) => SIG.test(k) && typeof o[k] === "string" && o[k].length >= 100);

function visit(holder, key, role, st) {
  const v = holder[key];
  if (typeof v === "string") {
    if (typeof key !== "string" || !TEXT_KEYS.has(key)) return false;
    if (ROLES && !ROLES.has(role ?? "")) return false;
    if (v.includes(MARKER)) return false;
    if (!LOOSE.test(v) && !ODIYA_REFUSAL.test(v)) return false;
    const r = stripText(v);
    if (!r) return false;
    const signed = key === "thinking" && isSigned(holder);
    if (signed && !EDIT_SIGNED) { st.signedSkipped += r.removed.length; return false; }
    holder[key] = r.text;
    if (signed) for (const k of Object.keys(holder)) if (SIG.test(k)) delete holder[k];
    st.removed.push(...r.removed);
    return true;
  }
  if (!v || typeof v !== "object" || SKIP_KEYS.has(key)) return false;
  const childRole = typeof v.role === "string" ? v.role : role;
  let changed = false;
  for (const k of Array.isArray(v) ? v.keys() : Object.keys(v)) if (visit(v, k, childRole, st)) changed = true;
  return changed;
}

function processFile(abs) {
  const ext = path.extname(abs).toLowerCase();
  let raw = fs.readFileSync(abs, "utf8");
  if (!LOOSE.test(raw)) return null;
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  raw = raw.slice(bom.length);
  const st = { removed: [], signedSkipped: 0, badLines: 0, next: null };

  if (ext === ".jsonl") {
    const nl = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(nl);
    let changed = false;
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim() || !LOOSE.test(lines[i])) continue;
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { st.badLines++; continue; }
      const box = { root: obj };
      if (visit(box, "root", undefined, st)) { lines[i] = JSON.stringify(box.root); changed = true; }
    }
    if (changed) st.next = bom + lines.join(nl);
  } else if (ext === ".json") {
    let obj;
    try { obj = JSON.parse(raw); } catch { st.badLines++; return st; }
    const box = { root: obj };
    if (visit(box, "root", undefined, st)) {
      const m = raw.match(/\n([ \t]+)\S/);
      let text = JSON.stringify(box.root, null, m ? m[1] : undefined) + (/\r?\n$/.test(raw) ? "\n" : "");
      if (raw.includes("\r\n")) text = text.replace(/\n/g, "\r\n");
      st.next = bom + text;
    }
  } else {
    const r = ext === ".md" ? stripText(raw) : stripText(raw, (l) => COMMENT_LINE.test(l));
    if (r) { st.next = bom + r.text; st.removed.push(...r.removed); }
  }
  return st;
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!EXCLUDE.has(e.name)) yield* walk(p); }
    else if (EXTS.has(path.extname(e.name).toLowerCase())) yield p;
  }
}

const BACKUP = path.join(os.tmpdir(), `strip-refusals-${new Date().toISOString().replace(/[:.]/g, "-")}`);
const now = Date.now();
const tot = { files: 0, removed: 0, recent: [], signed: 0, bad: 0, raced: [], failed: [] };

console.log(`Scanning ${ROOT}\nSkipping folders: ${[...EXCLUDE].join(", ")}\n`);

for (const abs of walk(ROOT)) {
  if (path.resolve(abs) === SELF) continue;
  const rel = path.relative(ROOT, abs);
  let before, st;
  try { before = fs.statSync(abs); st = processFile(abs); } catch (e) { tot.failed.push(`${rel}: ${e.message}`); continue; }
  if (!st) continue;
  tot.signed += st.signedSkipped;
  tot.bad += st.badLines;
  if (st.next == null) continue;
  if (now - before.mtimeMs < RECENT_MIN * 60000) { tot.recent.push(rel); continue; }

  console.log(`${rel}  (${st.removed.length})`);
  if (!QUIET) for (const s of st.removed) console.log(`    - ${s.replace(/\s+/g, " ").slice(0, 160)}`);
  if (!APPLY) { tot.files++; tot.removed += st.removed.length; continue; }

  const again = fs.statSync(abs);
  if (again.mtimeMs !== before.mtimeMs || again.size !== before.size) { tot.raced.push(rel); continue; }
  const tmp = `${abs}.strip-tmp`;
  try {
    const bak = path.join(BACKUP, rel);
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.copyFileSync(abs, bak);
    fs.writeFileSync(tmp, st.next, "utf8");
    fs.renameSync(tmp, abs);
    tot.files++;
    tot.removed += st.removed.length;
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    tot.failed.push(`${rel}: ${e.message}`);
  }
}

console.log(`\n${APPLY ? "Changed" : "Would change"} ${tot.files} files, ${tot.removed} sentences.`);
if (tot.recent.length) console.log(`Skipped ${tot.recent.length} files modified in the last ${RECENT_MIN} min:\n  ${tot.recent.join("\n  ")}`);
if (tot.signed) console.log(`Left ${tot.signed} sentences in signed Claude thinking blocks (editing breaks replay). Add --include-signed-thinking to remove them too.`);
if (tot.bad) console.log(`${tot.bad} JSON lines/files did not parse and were left as they are.`);
if (tot.raced.length) console.log(`Changed by something else during the run, left alone:\n  ${tot.raced.join("\n  ")}`);
if (tot.failed.length) console.log(`Failed:\n  ${tot.failed.join("\n  ")}`);
if (APPLY && tot.files) console.log(`Originals backed up to ${BACKUP}`);
if (!APPLY) console.log("Dry run, nothing written. Re-run with --apply to write.");
