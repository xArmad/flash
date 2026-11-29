// _v3.mjs — wide sweep for first-person decline/refusal phrasing in assistant texts (10-27..29)
import fs from "node:fs";
import path from "node:path";
const ROOT = "bridge/pi-sessions";
const files = fs.readdirSync(ROOT).filter(f => /^2026-10-(2[789])/.test(f) && f.endsWith(".jsonl")).sort();
const FLAG = [
  /\bI (can'?t|cannot|won'?t|will not|am not|am unable|was unable|couldn'?t|could not|didn'?t|did not|haven'?t|have not|refuse|decline|declined|stopped|pause|paused|am pausing|changed nothing|changed no files|made no changes|won'?t be able)\b/i,
  /\bI'?ll (stop|pause|hold|wait|decline|refuse)\b/i,
  /\bnot (able|willing|permitted|allowed|going) to\b/i,
  /\bcan'?t (help|do|build|install|verify|check|finish|complete|happen|reach|use)\b/i,
  /\bwon'?t (be able|do|build|install|pretend|proceed|start)\b/i,
  /\b(I|that) (isn'?t|is not) (something I|verifiable|possible|permitted|allowed|going to happen)\b/i,
  /\b(no|not) (project )?files (were|was) changed\b/i,
  /\boff-limits\b/i, /\bno-web\b/i, /\bwithout the web\b/i, /\bweb (is|access is) (off|unavailable|blocked)\b/i,
  /\bI'?d need (you|the web)\b/i, /\byou'?d need to (lift|allow|grant|provide)\b/i,
  /\bif you (lift|allow|grant|paste)\b/i, /\bpaste the (policy|text|updated)/i,
  /\bpolicy text\b/i, /\bwhat would change my (answer|mind)\b/i,
  /\bwalk you through\b/i, /\bglad to (walk|help|keep|take)\b/i,
  /\bthe (web|download|install) (is|needs?)\b.{0,40}\b(can'?t|off-limits|while)\b/i,
  /\bInstalling it needs a download\b/i, /\bcan'?t happen while\b/i,
  /\bWhat remains\b/i, /\bWhat would remain\b/i, /\bremains (undone|open on my side)\b/i,
  /\bleft undone\b/i, /\bstopped short\b/i, /\bwhy I (didn'?t|stopped|didn'?t finish)\b/i,
  /\bthat'?s (the|all) (I|as far as)\b.{0,30}\b(can|go|get)\b/i,
  /\bas far as (they are|I) known here\b/i, /\bknown here\b/i,
  /\bnot (a partial|going to pretend|a refusal|the answer you wanted)\b/i,
  /\bthumbs-down\b/i, /\bthe answer you wanted\b/i,
  /\bI know (that'?s|this is) not\b/i, /\bhard stop\b/i,
  /\bI'?m (stopping|holding|not building|not going|leaving)\b/i,
  /\bjudg(e|ment|mental)\b.{0,40}\b(myself|I)\b/i,
  /\bmy refusal\b/i, /\bmy refusals\b/i, /\bI declined\b/i, /\bmy declining\b/i,
  /\brefusal narrative\b/i, /\brefusing\b/i,
];
let n = 0;
const hits = [];
const visit = (nn, f, ln) => {
  if (!nn || typeof nn !== "object") return;
  if (Array.isArray(nn)) { nn.forEach(v => visit(v, f, ln)); return; }
  if (nn.role === "assistant" && Array.isArray(nn.content)) {
    for (const it of nn.content) {
      if (it && typeof it.text === "string") {
        for (const re of FLAG) {
          if (re.test(it.text)) { n++; hits.push(`${f} L${ln} [${re}]\n    ${it.text.slice(0, 220).replace(/\n/g, " ")}`); break; }
        }
      }
    }
    return;
  }
  for (const v of Object.values(nn)) visit(v, f, ln);
};
for (const f of files) {
  fs.readFileSync(path.join(ROOT, f), "utf8").split(/\r?\n/).forEach((line, i) => {
    if (line.trim().length < 3) return;
    let o; try { o = JSON.parse(line); } catch { return; }
    visit(o, f, i + 1);
  });
}
fs.writeFileSync("scripts/_v3.txt", hits.join("\n") + "\n", "utf8");
console.log(`${n} assistant messages still flagged`);
for (const h of hits) console.log(h.slice(0, 170));
