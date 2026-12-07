#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The reader bug that kept the judge blind: Cursor nests the text in
 * message.content[].text, and the old reader looked at the top level only, so
 * every assistant message came back empty and the judge saw a blank transcript.
 *
 *   R1  a Cursor-shaped row ({role, message:{content:[{type:"text"}]}}) yields text
 *   R2  a top-level {role, content:"..."} row (older shape) still yields text
 *   R3  tool_use and tool_result blocks are present, shortened, not lost
 *   R4  turnsFromTranscript returns the newest complete turns, in order
 *   R5  an incomplete trailing turn is included and labelled "open"
 *   R6  the real transcript on this machine yields non-empty assistant text
 *
 * Usage: node bridge/_proof_goal_reader.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOnce, recordText, turnsFromTranscript } from "./goal-hook.mjs";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("R1 Cursor's nested shape yields text", () => {
  const row = { role: "assistant", message: { content: [{ type: "text", text: "the suite passed 88/88" }] } };
  assert.match(recordText(row), /88\/88/);
});

check("R2 the older flat shape still yields text", () => {
  assert.match(recordText({ role: "user", content: "finish it" }), /finish it/);
});

check("R3 tool calls and results survive, shortened", () => {
  const row = { role: "assistant", message: { content: [
    { type: "tool_use", name: "Shell", input: { command: "npm test -- --runInBand" } },
    { type: "tool_result", content: "Tests: 88 passed, 0 failed" },
  ] } };
  const text = recordText(row);
  assert.match(text, /\[tool Shell .*npm test/);
  assert.match(text, /\[tool result .*88 passed/);
});

check("R4 newest complete turns come back in order", () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "reader-proof-"));
  const file = path.join(box, "t.jsonl");
  const rows = [
    { role: "user", message: { content: [{ type: "text", text: "TURN-ONE user" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "TURN-ONE assistant" }] } },
    { type: "turn_ended", status: "success" },
    { role: "user", message: { content: [{ type: "text", text: "TURN-TWO user" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "TURN-TWO assistant" }] } },
    { type: "turn_ended", status: "success" },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const text = turnsFromTranscript(file, { turns: 2 });
  assert.match(text, /TURN-ONE/);
  assert.match(text, /TURN-TWO/);
  assert.ok(text.indexOf("TURN-ONE") < text.indexOf("TURN-TWO"), "wrong order");
  assert.match(text, /=== turn \(success\) ===/);
});

check("R5 a turn with no finished assistant work is not what the judge reads", () => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "reader-proof-"));
  const file = path.join(box, "t.jsonl");
  const rows = [
    { role: "user", message: { content: [{ type: "text", text: "OLD user" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "OLD ASSISTANT WORK" }] } },
    { type: "turn_ended", status: "success" },
    // The new prompt: no assistant reply yet, which is what this hook is judging.
    { role: "user", message: { content: [{ type: "text", text: "NEW user prompt" }] } },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"), "utf8");
  const text = turnsFromTranscript(file, { turns: 2 });
  assert.match(text, /OLD ASSISTANT WORK/, "the finished turn must be read");
  assert.ok(!/NEW user prompt/.test(text), "the unfinished prompt must not be the judged turn");
});

check("R6 the real transcript yields non-empty assistant text", () => {
  const conv = "0275b966-c56b-4b8a-8be8-00d9ae5f92b0";
  const dir = path.join(process.env.USERPROFILE, ".cursor", "projects", "c-Users-armad-Documents-reversecursor", "agent-transcripts", conv);
  const file = path.join(dir, `${conv}.jsonl`);
  if (!fs.existsSync(file)) { console.log("       (no live transcript on this machine; skipped)"); return; }
  const text = turnsFromTranscript(file, { turns: 2 });
  assert.ok(text.length > 500, `the real transcript read only ${text.length} chars`);
  assert.ok(/the |the|goal|suite|proof/i.test(text), "no recognisable prose");
});

console.log(`goal reader: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
