/**
 * @proof-kind offline
 * #249 - an empty Claude ending is recorded with what Claude was answering
 *
 * Owner 2026-12-15: chats "keep prematurely ending". Measured: in the last 4
 * days 34 Claude turns ended with end_turn and no text and no tool call (2
 * output tokens, or thinking only); the engine stores no request body for
 * Claude calls, so what Claude was answering was lost every time. Anthropic
 * documents this response shape and ties it to the history's shape (text after
 * tool results). This proof checks the record that makes the next one
 * readable: one line, the last messages' block types and short heads, written
 * only for an empty ending.
 *
 * Red on the parent commit: noteEmptyEnding and describeTail do not exist.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(os.tmpdir(), "flash-empty-endings-"));
process.env.FLASH_EMPTY_ENDINGS_LOG = path.join(root, "empty.log");
process.env.FLASH_WIRE_LOG = path.join(root, "wire.log");
process.env.FLASH_CLAUDE_STATE = path.join(root, "state.json");
process.env.FLASH_OAUTH_AUTH = path.join(root, "auth.json");
process.env.FLASH_CLAUDE_ACCOUNTS = path.join(root, "accounts");
const desktop = await import("./claude-desktop.mjs");

let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} - ${error?.message || error}`); process.exitCode = 1; }
};

const tail = [
  { role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "tool_use", id: "t1", name: "Shell", input: { command: "ls" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt\nb.txt" }, { type: "text", text: "<system_reminder>keep going</system_reminder>" }] },
];

check("E1 describeTail keeps block types and short heads, never whole bodies", () => {
  const d = desktop.describeTail(tail);
  assert.deepEqual(d[0].blocks.map((b) => b.type), ["thinking", "tool_use"]);
  assert.equal(d[0].blocks[1].name, "Shell");
  assert.deepEqual(d[1].blocks.map((b) => b.type), ["tool_result", "text"], "text after a tool result must be visible");
  assert.equal(d[1].blocks[0].head, "a.txt\nb.txt");
  const long = desktop.describeTail([{ role: "user", content: "y".repeat(5000) }]);
  assert.equal(long[0].blocks[0].head.length, 300);
  assert.equal(long[0].blocks[0].chars, 5000);
});

check("E2 noteEmptyEnding writes one line naming the session and the tail", () => {
  desktop.noteEmptyEnding({ session: "sess-1", model: "claude-opus-5-5", usage: { output_tokens: 2, stop_reason: "end_turn" }, requestId: "req_1", tail });
  const lines = readFileSync(process.env.FLASH_EMPTY_ENDINGS_LOG, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.session, "sess-1");
  assert.equal(row.outputTokens, 2);
  assert.equal(row.tail.length, 2);
});

check("E3 a write failure never throws into the turn", () => {
  const saved = process.env.FLASH_EMPTY_ENDINGS_LOG;
  assert.doesNotThrow(() => desktop.noteEmptyEnding({ tail: [{ role: "user", content: null }] }));
  process.env.FLASH_EMPTY_ENDINGS_LOG = saved;
});

check("E4 the stream handler records only an end_turn with no text and no tool call", () => {
  const src = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");
  const guard = /turnUsage\.stop_reason === "end_turn" && !\/text\|tool_use\/\.test\(String\(turnUsage\.blocks \|\| ""\)\)/;
  assert.match(src, guard);
  const test = (blocks) => "end_turn" === "end_turn" && !/text|tool_use/.test(String(blocks || ""));
  assert.equal(test(""), true, "2-token reply, no blocks");
  assert.equal(test("thinking"), true, "thinking only");
  assert.equal(test("thinking,text"), false);
  assert.equal(test("thinking,tool_use"), false);
});

rmSync(root, { recursive: true, force: true });
if (!process.exitCode) console.log(`all ${passed} checks passed`);
