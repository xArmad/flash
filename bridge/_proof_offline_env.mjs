/**
 * @proof-kind offline
 *
 * What an offline proof inherits from the shell that started it. On 2026-12-23 a
 * judge file left set by a hand test failed two goal proofs on working code, and
 * proofs run from a copy looked in the owner's real Flash through FLASH_ROOT.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { offlineEnv } from "./proof-sandbox.mjs";

const box = fs.mkdtempSync(path.join(os.tmpdir(), "flash-env-"));
const env = offlineEnv(box, {
  PATH: "kept",
  FLASH_GOAL_JUDGE_STATE: "C:/left/over.json",
  flash_goal_dir: "C:/left/goals",
  FLASH_ROOT: "C:/another/flash",
  CURSOR_CONVERSATION_ID: "the-owner-s-chat",
  FLASH_TYPESCRIPT: "ts",
  FLASH_GUARD_PORTS: "1,2",
});
fs.rmSync(box, { recursive: true, force: true });

assert.equal(env.PATH, "kept");
assert.equal(env.FLASH_GOAL_JUDGE_STATE, undefined, "a leftover setting reached the proof");
assert.equal(env.flash_goal_dir, undefined, "Windows reads this name in any case");
assert.equal(env.CURSOR_CONVERSATION_ID, undefined, "the proof ran as the owner's chat");
assert.equal(path.resolve(env.FLASH_ROOT), path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "the proof looked in another Flash");
assert.equal(env.FLASH_TYPESCRIPT, "ts", "the release hands this one in");
assert.equal(env.FLASH_GUARD_PORTS, "1,2");
console.log("ALL GREEN");