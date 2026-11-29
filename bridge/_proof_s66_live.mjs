/**
 * @proof-kind live  (defaults to the running slot on 8766)
 * §66 live proof against the running slot (DeepSeek Flash, playground folder).
 * Uses its own test conversation id and a SYNTHETIC Cursor transcript in a
 * throwaway project folder (deleted at the end). Reads only files this test
 * created.
 *
 *   1. prompt one, prompt two                 -> normal turns
 *   2. override: prompt two replaced by TWO-B -> edited-order wipe
 *      expect: Pi original file has no "two" turn, Cursor transcript lost the
 *      reverted "two" turn and its reply
 *   3. same TWO-B text sent again after it finished -> resend-finished wipe
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR = process.env.S66_SESSION_DIR || path.join(here, "pi-sessions");
const PORT = Number(process.env.S66_PORT || 8766);
const id = `s66live${Date.now()}`;
const cwd = "C:\\Users\\armad\\Documents\\reversecursor-playground";
const projectDir = path.join(os.homedir(), ".cursor", "projects", "s66-proof-tmp");
const tdir = path.join(projectDir, "agent-transcripts", id);
const tfile = path.join(tdir, `${id}.jsonl`);

let pass = 0;
let fail = 0;
function check(name, ok, detail = "") {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}
const q = (text) => `<user_query>\n${text}\n</user_query>`;
const ctx = { role: "user", content: `<user_info>\nWorkspace Path: ${cwd}\n</user_info>` };

async function ask(messages) {
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": id,
    },
    body: JSON.stringify({ model: "deepseek-v4.1-flash", reasoning_effort: "off", stream: true, messages }),
  });
  const raw = await res.text();
  let text = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
    try { text += JSON.parse(line.slice(6)).choices?.[0]?.delta?.content || ""; } catch { /* keepalive */ }
  }
  return text.trim();
}

const tline = (role, text) => JSON.stringify({ role, message: { content: [{ type: "text", text }] } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ownPiFiles = () => fs.readdirSync(SESSION_DIR).filter((n) => n.includes(id) && n.endsWith(".jsonl")).map((n) => path.join(SESSION_DIR, n));

try {
  const q1 = q("Reply with exactly: one");
  const memRel = `s66/${id}.md`;
  const q2 = process.env.S66_SESSION_DIR
    ? q(`Call the memory tool once: command create, path /memories/${memRel}, file_text REVERTED-MEM. Then reply with exactly: two`)
    : q("Reply with exactly: two");
  const memAbs = path.join(SESSION_DIR, "memory", "s66", `${id}.md`);
  const q2b = q("Reply with exactly: TWOB");
  const a1 = await ask([ctx, { role: "user", content: q1 }]);
  console.log(`turn1 -> ${JSON.stringify(a1.slice(0, 60))}`);
  // §66c: a subagent that ran in the KEPT prompt (created before prompt two).
  const isolated = Boolean(process.env.S66_SESSION_DIR);
  const keptChild = `11111111-kept-${Date.now()}`;
  const revChild = `22222222-rev-${Date.now()}`;
  const subDir = path.join(tdir, "subagents");
  if (isolated) {
    // Cursor's own transcript exists from the chat's first prompt (§66d
    // assigns each subagent to the prompt that was running when it appeared,
    // reading this chat's subagents folder at every prompt).
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(tfile, [tline("user", q1), tline("assistant", a1)].join("\n") + "\n");
    fs.writeFileSync(path.join(subDir, `${keptChild}.jsonl`), "");
    fs.writeFileSync(path.join(SESSION_DIR, `${keptChild}-1a2b3c4d.todos.json`), "[]");
    await sleep(50);
  }
  const a2 = await ask([ctx, { role: "user", content: q1 }, { role: "assistant", content: a1 }, { role: "user", content: q2 }]);
  console.log(`turn2 -> ${JSON.stringify(a2.slice(0, 60))}`);
  const original = ownPiFiles();
  check("L0 Pi wrote this chat's file", original.length === 1, original.map((f) => path.basename(f)).join(","));
  const beforeText = original[0] ? fs.readFileSync(original[0], "utf8") : "";
  check("L1 file holds prompt two before the override", beforeText.includes("with exactly: two"));
  if (process.env.S66_SESSION_DIR) check("M0 the reverted prompt wrote a memory file", fs.existsSync(memAbs));
  let own = "";
  if (isolated) {
    const ledgerName = fs.readdirSync(SESSION_DIR).find((n) => n.startsWith(`${id}-`) && n.endsWith(".prompts.json"));
    own = ledgerName ? ledgerName.slice(0, -".prompts.json".length) : "";
    const ledger = ledgerName ? JSON.parse(fs.readFileSync(path.join(SESSION_DIR, ledgerName), "utf8")) : null;
    check("S1 ledger numbered both prompts (hashes only)", ledger?.entries?.length === 2 && !JSON.stringify(ledger).includes("exactly"), JSON.stringify(ledger?.entries?.map((e) => e.q)));
    // What the reverted prompt changed outside Pi: its to-dos and read list,
    // and a Task subagent it started (Cursor transcript + bridge files).
    fs.writeFileSync(path.join(SESSION_DIR, `${own}.todos.json`), JSON.stringify([{ id: "r", content: "REVERTED-TODO", status: "pending" }]));
    fs.writeFileSync(path.join(SESSION_DIR, `${own}.reads.json`), JSON.stringify(["c:/reverted/only-read.ts"]));
    fs.writeFileSync(path.join(subDir, `${revChild}.jsonl`), "");
    fs.writeFileSync(path.join(SESSION_DIR, `${revChild}-1a2b3c4d.todos.json`), "[]");
    fs.writeFileSync(path.join(SESSION_DIR, `2026-11-01T00-00-00-000Z_${revChild}-1a2b3c4d.jsonl`), "{}\n");
  }

  // Cursor's transcript as Cursor leaves it after a revert + override:
  // append-only, the reverted turn still there, then the new prompt.
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(tfile, [tline("user", q1), tline("assistant", a1), tline("user", q2), tline("assistant", `${a2} REVERTED-MARK`), tline("user", q2b)].join("\n") + "\n");

  const a3 = await ask([ctx, { role: "user", content: q1 }, { role: "assistant", content: a1 }, { role: "user", content: q2b }]);
  console.log(`override -> ${JSON.stringify(a3.slice(0, 60))}`);
  const afterText = original[0] && fs.existsSync(original[0]) ? fs.readFileSync(original[0], "utf8") : "";
  check("L2 original Pi file no longer holds the reverted prompt", afterText && !afterText.includes("with exactly: two"));
  check("L3 original Pi file still holds prompt one", afterText.includes("Reply with exactly: one"));
  if (process.env.S66_SESSION_DIR) check("M1 the override undid that memory write", !fs.existsSync(memAbs));
  if (isolated) {
    const todos = path.join(SESSION_DIR, `${own}.todos.json`);
    check("S2 override put the to-do list back (no REVERTED-TODO)", !fs.existsSync(todos) || !fs.readFileSync(todos, "utf8").includes("REVERTED-TODO"));
    check("S3 override put the read list back", !fs.existsSync(path.join(SESSION_DIR, `${own}.reads.json`)) || !fs.readFileSync(path.join(SESSION_DIR, `${own}.reads.json`), "utf8").includes("only-read"));
    check("S4 reverted subagent: Cursor transcript and bridge files gone", !fs.existsSync(path.join(subDir, `${revChild}.jsonl`)) && !fs.readdirSync(SESSION_DIR).some((n) => n.includes(revChild)));
    check("S5 kept subagent untouched", fs.existsSync(path.join(subDir, `${keptChild}.jsonl`)) && fs.existsSync(path.join(SESSION_DIR, `${keptChild}-1a2b3c4d.todos.json`)));
    const ledger = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, `${own}.prompts.json`), "utf8"));
    check("S6 ledger: reverted prompt replaced by the override at number 1", ledger.entries.length === 2 && ledger.base === 0);
  }
  fs.appendFileSync(tfile, tline("assistant", a3) + "\n");
  let tText = "";
  for (let i = 0; i < 12; i += 1) {
    await sleep(2_000);
    tText = fs.readFileSync(tfile, "utf8");
    if (!tText.includes("REVERTED-MARK")) break;
  }
  check("L4 Cursor transcript lost the reverted turn and its reply", !tText.includes("REVERTED-MARK") && !tText.includes("with exactly: two\n"));
  check("L5 Cursor transcript kept one, TWOB and its answer", tText.includes("Reply with exactly: one") && tText.includes("TWOB") && tText.split("\n").filter(Boolean).length === 4, `${tText.split("\n").filter(Boolean).length} lines`);

  // Same text again after its answer finished (revert + resend same text).
  fs.appendFileSync(tfile, tline("user", q2b) + "\n");
  const a4 = await ask([ctx, { role: "user", content: q1 }, { role: "assistant", content: a1 }, { role: "user", content: q2b }]);
  console.log(`resend -> ${JSON.stringify(a4.slice(0, 60))}`);
  let t2 = "";
  for (let i = 0; i < 12; i += 1) {
    await sleep(2_000);
    t2 = fs.readFileSync(tfile, "utf8");
    if ((t2.match(/TWOB/g) || []).length === 1) break;
  }
  check("L6 resend: Cursor transcript keeps a single TWOB prompt", (t2.match(/Reply with exactly: TWOB/g) || []).length === 1, `${(t2.match(/Reply with exactly: TWOB/g) || []).length}`);
  if (process.env.S66_SESSION_DIR) {
    // Isolated folder: every file in it belongs to this test.
    const holders = fs.readdirSync(SESSION_DIR)
      .filter((n) => n.endsWith(".jsonl"))
      .filter((n) => fs.readFileSync(path.join(SESSION_DIR, n), "utf8").includes("Reply with exactly: TWOB"));
    check("L7 resend: only the live Pi file still holds TWOB (the reverted copy is gone)", holders.length === 1, holders.join(","));
  }
} finally {
  fs.rmSync(projectDir, { recursive: true, force: true });
}
console.log(`\n${pass}/${pass + fail} passed (conversation id ${id})`);
process.exit(fail ? 1 : 0);
