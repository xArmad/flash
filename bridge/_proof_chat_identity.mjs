#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * "Which chat am I?" must have exactly one answer, and every verb must read it the
 * same way. Four places parsed Cursor's exported id independently, so a value one
 * verb rejected could be a chat another verb silently saw - the kind of divergence
 * that sends a change to the wrong goal.
 *
 *   C1  an ordinary id, an upper-case id, a quoted id, an object and an id with
 *       trailing path noise all resolve to the same lower-case id
 *   C2  absent, empty, "null", "undefined" and "[object Object]" resolve to ""
 *       rather than to a bogus id
 *   C3  no verb reads the environment directly any more: every read goes through
 *       currentChatId(), so they cannot disagree
 *
 * Usage: node bridge/_proof_chat_identity.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentChatId } from "./goal.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ID = "0275b966-c56b-4b8a-8be8-00d9ae5f92b0";

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("C1 every readable shape resolves to the same id", () => {
  const shapes = [
    { label: "plain", env: { CURSOR_CONVERSATION_ID: ID } },
    { label: "upper-case", env: { CURSOR_CONVERSATION_ID: ID.toUpperCase() } },
    { label: "quoted", env: { CURSOR_CONVERSATION_ID: `"${ID}"` } },
    { label: "single-quoted", env: { CURSOR_CONVERSATION_ID: `'${ID}'` } },
    { label: "object", env: { CURSOR_CONVERSATION_ID: { id: ID } } },
    { label: "object camel", env: { CURSOR_CONVERSATION_ID: { conversationId: ID } } },
    { label: "trailing noise", env: { CURSOR_CONVERSATION_ID: `${ID}/home/user` } },
  ];
  for (const { label, env } of shapes) {
    assert.equal(currentChatId(env), ID, `${label} did not resolve to the chat id`);
  }
});

check("C2 an unreadable value resolves to nothing, never to a fake id", () => {
  // Values that carry no id at all must not become one. A plain label like
  // "not-an-id" is deliberately NOT in this list: ids are not always UUIDs, and a
  // normaliser that demands a UUID drops legitimate chats.
  for (const value of [undefined, null, "", "null", "undefined", "[object Object]"]) {
    assert.equal(currentChatId({ CURSOR_CONVERSATION_ID: value }), "", `${JSON.stringify(value)} produced an id`);
  }
  assert.equal(currentChatId({}), "", "a missing variable produced an id");
});

check("C3 no verb reads the environment directly, so they cannot disagree", () => {
  // Strip comments first: the identifier legitimately appears in prose, and an
  // assertion that cannot tell code from a comment is a bad assertion.
  const source = fs.readFileSync(path.join(HERE, "goal.mjs"), "utf8");
  const src = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const reads = src.split("CURSOR_CONVERSATION_ID").length - 1;
  assert.equal(reads, 1, `${reads} read(s) of the chat id in code; only currentChatId may read it`);
  const at = src.indexOf("export function currentChatId");
  assert.ok(at > 0, "currentChatId is missing");
  const end = src.indexOf("\n}", at);
  assert.ok(src.slice(at, end).includes("CURSOR_CONVERSATION_ID"), "the one read is not inside currentChatId");
  assert.ok(!/currentChatId\(process\.env\)/.test(src), "a caller passes the env instead of reading it");
});

console.log(`chat identity: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
