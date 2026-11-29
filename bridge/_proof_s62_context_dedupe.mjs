// §62 proof: context dedupe + lossless tool-result compaction.
//  A. unit behavior of dedupeContext / compactToolText
//  B. PREFIX STABILITY on a real Pi session: rendering of message i is the
//     same whether the history ends at k or at N (so the cache prefix never
//     moves as turns are appended)
//  C. savings on the real session
//  D. wiring order in claude-desktop.mjs: strip -> dedupe -> stringify -> fetch
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { dedupeContext } from "./context-dedupe.mjs";
import { compactToolText } from "./tool-result-compact.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { ok ? pass++ : fail++; console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? `  ${extra}` : ""}`); };

// ---------- A. unit ----------
const skills = `<agent_skills>\n${"- C:/x/SKILL.md: does a thing\n".repeat(40)}</agent_skills>`;
const mcp = `<mcp_meta_tool_servers>\n${"- server: a, b, c, d\n".repeat(30)}</mcp_meta_tool_servers>`;
const u = (q, extra = "") => ({ role: "user", content: [{ type: "text", text: `${skills}\n${mcp}\n${extra}<user_query>\n${q}\n</user_query>` }] });
const a = (t) => ({ role: "assistant", content: [{ type: "text", text: t }] });
const msgs = [u("first"), a("ok"), u("second"), a("ok2"), u("third")];
const r = dedupeContext(msgs);
check("A1 first occurrence kept verbatim", r.messages[0] === msgs[0]);
check("A2 later identical blocks become pointers", /<agent_skills unchanged="true">/.test(r.messages[2].content[0].text) && /<mcp_meta_tool_servers unchanged="true">/.test(r.messages[4].content[0].text));
check("A3 user_query never pointer-ized", r.messages[4].content[0].text.includes("<user_query>\nthird\n</user_query>"));
check("A4 assistant messages untouched (identity)", r.messages[1] === msgs[1] && r.messages[3] === msgs[3]);
check("A5 savings counted", r.saved > 0 && r.blocks === 4, `saved=${r.saved} blocks=${r.blocks}`);
const changed = [u("x"), a("y"), { role: "user", content: [{ type: "text", text: `${skills.replace("does a thing", "does ANOTHER thing")}\n<user_query>q</user_query>` }] }];
check("A6 changed block kept verbatim", !dedupeContext(changed).messages[2].content[0].text.includes('unchanged="true"><') && dedupeContext(changed).messages[2].content[0].text.includes("does ANOTHER thing"));
const withCc = [u("x"), a("y"), { role: "user", content: [{ type: "text", text: skills, cache_control: { type: "ephemeral" } }] }];
check("A7 cache_control preserved on rewritten block", dedupeContext(withCc).messages[2].content[0].cache_control?.type === "ephemeral");
const strMsgs = [{ role: "user", content: skills }, a("y"), { role: "user", content: skills + "\nhi" }];
check("A8 string content handled", /unchanged="true"/.test(dedupeContext(strMsgs).messages[2].content));
const twice = dedupeContext(r.messages);
check("A9 idempotent (second pass changes nothing)", JSON.stringify(twice.messages) === JSON.stringify(r.messages) && twice.saved === 0);
check("A10 non-array / empty safe", dedupeContext(null).messages === null && dedupeContext([]).messages.length === 0);
const small = [{ role: "user", content: "<rules>short</rules>" }, a("y"), { role: "user", content: "<rules>short</rules>" }];
check("A11 blocks under 300 chars left alone", dedupeContext(small).messages[2] === small[2]);

const banner = "**********************************************************************\n** Visual Studio 2026 Developer PowerShell v18.4.2\n** Copyright (c) 2026 Microsoft Corporation\n**********************************************************************\n";
const shellOut = `${banner}line one   \nline two\t\n`;
check("A12 VS banner + trailing ws removed (shell)", compactToolText(shellOut, "bash") === "line one\nline two\n", JSON.stringify(compactToolText(shellOut, "bash")));
check("A13 ANSI removed (shell)", compactToolText(`\x1b[31merror\x1b[0m: something went wrong in the build of the thing here`, "Shell") === "error: something went wrong in the build of the thing here");
check("A14 CR progress keeps last segment (shell)", compactToolText("progress 10%\rprogress 50%\rprogress 100%\nnext line of output that is long enough", "bash") === "progress 100%\nnext line of output that is long enough");
const rep = `${"same line\n".repeat(10)}tail line that is here`;
check("A15 repeated lines collapsed (shell)", compactToolText(rep, "bash") === "same line\n[… previous line repeated 9 more times]\ntail line that is here");
const readOut = "  1: import x from 'y';   \n  2: \n  3:     const a = 1;\n  4: export default a; // the end of this file\n".repeat(3);
check("A16 Read/Grep output (file bytes) never altered, even with trailing spaces/repeats", compactToolText(readOut, "read") === readOut && compactToolText(readOut, "grep") === readOut && compactToolText(shellOut, undefined) === shellOut);
check("A17 deterministic", compactToolText(shellOut, "bash") === compactToolText(shellOut, "bash"));
const tr = [
  { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }, { type: "tool_use", id: "t2", name: "read", input: {} }] },
  { role: "user", content: [
    { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: shellOut }] },
    { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: shellOut }] },
  ] },
];
const trR = dedupeContext(tr);
check("A18 shell tool_result compacted, Read tool_result with same text untouched", trR.messages[1].content[0].content[0].text === "line one\nline two\n" && trR.messages[1].content[1].content[0].text === shellOut && trR.toolSaved > 0 && trR.messages[1].content[0].tool_use_id === "t1");

// ---------- B/C. real session ----------
// §74e 2026-11-07: B and C ran on the NEWEST session only, so the verdict
// followed whichever chat wrote last. They now run on every real session.
const sessDir = path.join(here, "pi-sessions");
let sessFiles = [];
try {
  sessFiles = readdirSync(sessDir).filter((f) => f.endsWith(".jsonl") && f.includes("anthropic")).map((f) => path.join(sessDir, f)).sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
} catch { /* none */ }
function historyOf(sessFile) {
  const entries = readFileSync(sessFile, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const byId = new Map(entries.map((e) => [e.id, e]));
  const removed = new Set(entries.filter((e) => e.type === "context_edit" && e.replacement == null).map((e) => e.targetId));
  const chain = [];
  for (let e = entries[entries.length - 1]; e; e = byId.get(e.parentId)) chain.push(e);
  chain.reverse();
  let start = 0;
  chain.forEach((e, i) => { if (e.type === "compaction") start = i; });
  // Anthropic-shaped history (what claude-desktop sends): toolResult -> user tool_result
  const hist = [];
  for (const e of chain.slice(start)) {
    if (e.type !== "message" || removed.has(e.id)) continue;
    const m = e.message;
    if (m.role === "toolResult") hist.push({ role: "user", content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: (m.content || []).filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) }] });
    else if (m.role === "user") hist.push({ role: "user", content: Array.isArray(m.content) ? m.content.filter((c) => c.type === "text").map((c) => ({ type: "text", text: c.text })) : [{ type: "text", text: String(m.content) }] });
    else if (m.role === "assistant") {
      const content = [];
      for (const c of m.content || []) {
        if (c.type === "text") content.push({ type: "text", text: c.text });
        else if (c.type === "toolCall") content.push({ type: "tool_use", id: c.id, name: c.name, input: c.arguments || {} });
      }
      hist.push({ role: "assistant", content: content.length ? content : [{ type: "text", text: "." }] });
    }
  }
  return hist;
}
// Section B replays local chats; a fresh clone has none, which is not a failure.
if (!sessFiles.length) {
  console.log("SKIP B no local pi-sessions/*anthropic*.jsonl to replay");
} else {
  let unstable = 0, cutsTotal = 0, msgsTotal = 0, before = 0, after = 0, secondSaved = 0, emptyQuery = 0, maxPct = 0, maxFile = "";
  for (const sessFile of sessFiles) {
    const hist = historyOf(sessFile);
    if (!hist.length) continue;
    const full = dedupeContext(hist);
    const fullR = full.messages.map((m) => JSON.stringify(m));
    const cuts = [];
    for (let k = 2; k <= hist.length; k += Math.max(1, Math.floor(hist.length / 40))) cuts.push(k);
    cuts.push(hist.length);
    for (const k of cuts) {
      const part = dedupeContext(hist.slice(0, k)).messages;
      for (let i = 0; i < k; i += 1) if (JSON.stringify(part[i]) !== fullR[i]) unstable += 1;
    }
    cutsTotal += cuts.length; msgsTotal += hist.length;
    const b = JSON.stringify(hist).length, a = JSON.stringify(full.messages).length;
    before += b; after += a;
    if (100 * (b - a) / b > maxPct) { maxPct = 100 * (b - a) / b; maxFile = path.basename(sessFile).slice(0, 40); }
    // §74e: was "newest session shrinks >= 20%" - that measured how much
    // duplicate context the newest chat HAPPENED to carry. Once the §74
    // reopen/stable fixes stopped writing duplicates at the source, a clean
    // session saved 0.1% and the check failed for the right outcome. The
    // pass owes this instead: ONE pass removes every duplicate it can, so a
    // second pass over its output finds nothing.
    const again = dedupeContext(full.messages);
    secondSaved += again.saved + again.toolSaved;
    const lastUser = [...full.messages].reverse().find((m) => m.role === "user" && m.content.some((c) => c.type === "text"));
    if (lastUser && !/\S/.test(lastUser.content.map((c) => c.text || "").join(""))) emptyQuery += 1;
  }
  check("B1 prefix stable: message i renders the same for every history length (every session)", unstable === 0, `sessions=${sessFiles.length} cuts=${cutsTotal} msgs=${msgsTotal} unstable=${unstable}`);
  check("C1 one pass removes every duplicate: a second pass saves 0 (every session)", secondSaved === 0 && before > after, `before=${before} after=${after} saved=${(100 * (before - after) / before).toFixed(1)}% max=${maxPct.toFixed(1)}% (${maxFile}) second=${secondSaved}`);
  check("C2 newest user text survives (every session)", emptyQuery === 0, `empty=${emptyQuery}`);
}

// ---------- D. wiring ----------
// The dedupe runs in claude-desktop's one API request path, before elision and
// before the body is serialized. There is no upstream Pi context hook anymore.
const claudeSrc = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");
const live = claudeSrc.replace(/\/\/[^\n]*/g, "");
check("D1 claude-desktop imports dedupeContext", /import \{ dedupeContext \} from "\.\/context-dedupe\.mjs";/.test(live));
check("D2 dedupe runs before elision", live.indexOf("dedupeContext(body.messages)") > 0 && live.indexOf("dedupeContext(body.messages)") < live.indexOf("elideStale(body.messages)"));
check("D3 a dedupe failure cannot break a turn", /try \{\s*const deduped = dedupeContext\(body\.messages\);/.test(live) && /catch \(error\) \{\s*process\.stderr\.write\(`claude-desktop §62 dedupe skipped/.test(live));
check("D4 dedupe stats are logged per request", /claude-desktop §62 dedupe saved=\$\{deduped\.saved\}/.test(live));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
