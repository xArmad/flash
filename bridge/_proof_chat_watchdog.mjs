/**
 * @proof-kind offline
 * Proof for chat-watchdog.mjs: a healthy chat is left alone, a broken one is
 * recognised, and a summarization-only silence is never called broken.
 */
import assert from "node:assert/strict";
import { diagnose } from "./chat-watchdog.mjs";

let failures = 0;
const check = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${name}: ${error.message}`);
  }
};

const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
const line = (secondsAgo, text) => `${ago(secondsAgo)}  INFO cursor_server::api::cursor::inference: ${text}`;

check("a healthy chat with recent activity is not broken", () => {
  const verdict = diagnose([
    line(20, 'Cursor RunInference invocation finished request_id="r1" text_chars=120 tool_calls=1 summarization=false'),
  ]);
  assert.equal(verdict.broken, false);
});

check("a turn that ended with a provider error and then went silent is broken", () => {
  const verdict = diagnose([
    line(400, 'Cursor RunInference invocation ended with error request_id="r1" error="provider error: boom"'),
  ]);
  assert.equal(verdict.broken, true);
  assert.match(verdict.reason, /providerError/);
});

check("a turn that produced neither text nor a tool call, then went silent, is broken", () => {
  const verdict = diagnose([
    line(300, 'Cursor RunInference invocation finished request_id="r1" text_chars=0 thinking_chars=900 tool_calls=0 summarization=false'),
  ]);
  assert.equal(verdict.broken, true);
  assert.match(verdict.reason, /emptyTurn/);
});

check("a summarization call with no text is not a broken chat turn", () => {
  const verdict = diagnose([
    line(300, 'Cursor RunInference invocation finished request_id="r1" text_chars=0 thinking_chars=900 tool_calls=0 summarization=true'),
  ]);
  assert.equal(verdict.broken, false, verdict.reason);
});

check("a recent error is not acted on immediately", () => {
  const verdict = diagnose([
    line(5, 'Cursor RunInference invocation ended with error request_id="r1" error="provider error: boom"'),
  ]);
  assert.equal(verdict.broken, false, "a turn still in flight must not be repaired");
});

console.log(failures ? `\n${failures} FAILED` : "\nALL GREEN");
process.exitCode = failures ? 1 : 0;
