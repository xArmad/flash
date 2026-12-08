#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The failure the owner caught: the agent handed back a turn with "what's still
 * open". A goal must make that impossible or visibly not-met.
 *
 *   O1  the judge's contract explicitly treats admitted open work / hand-backs
 *       ("still open", "remaining", "tell me to continue") as not-met
 *   O2  the stop hook logs EVERY invocation before any work, so delivery can be
 *       verified even with no goal and even when the judge fails
 *   O3  `goal.mjs verify` answers configured / ever-ran / last runs, and says
 *       precisely what to check when it has never run
 *   O4  AGENTS.md forbids ending a turn on a list of open items
 *
 * Usage: node bridge/_proof_goal_open_items.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const box = fs.mkdtempSync(path.join(os.tmpdir(), "goal-open-proof-"));
process.env.FLASH_GOAL_DIR = path.join(box, "goals");
const g = await import("./goal.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("O1 the judge contract names open work as not-met", () => {
  const prompt = g.evaluatorPrompt({ condition: "ship it" }, "What's still open: three things remain.");
  for (const must of ["still open", "remaining", "not done yet", "what is left", "tell me to continue", "met=false"]) {
    assert.ok(prompt.includes(must), `missing ${must}`);
  }
});

check("O2 every invocation is logged before any work", () => {
  g.recordHookInvocation("conv-x", { keys: ["conversation_id", "status"] });
  const rows = g.hookDeliveries();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].conversationId, "conv-x");
  assert.deepEqual(rows[0].keys, ["conversation_id", "status"]);
  // And the entry logs even when there is no goal at all.
  const entry = path.join(HERE, "goal-hook-entry.mjs");
  const res = spawnSync(process.execPath, [entry], {
    input: JSON.stringify({ hook_event_name: "Stop", conversation_id: "conv-nogoal", status: "success" }),
    encoding: "utf8",
    env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR },
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { followup_message: "" });
  const after = g.hookDeliveries();
  assert.ok(after.some((r) => r.conversationId === "conv-nogoal"), `no invocation for conv-nogoal: ${JSON.stringify(after)}`);
  const real = after.find((r) => r.conversationId === "conv-nogoal");
  assert.ok(real.keys.includes("status"), `payload keys not recorded: ${JSON.stringify(real)}`);
});

check("O3 verify answers configured / ran / last runs and names the next step", () => {
  const cli = path.join(HERE, "goal.mjs");
  const res = spawnSync(process.execPath, [cli, "verify", "--json"], {
    encoding: "utf8",
    env: { ...process.env, FLASH_GOAL_DIR: process.env.FLASH_GOAL_DIR },
    timeout: 30000,
  });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(typeof out.hookConfigured, "boolean");
  assert.equal(out.hookEverRan, true, "the invocations logged above should count");
  assert.ok(Array.isArray(out.lastRuns) && out.lastRuns.length >= 1);
  // Delivery means invoked AND followed by a judgement; this fixture only logs an
  // invocation, so "proven" is false and the sentence must say exactly that.
  assert.equal(typeof out.deliveryProven, "boolean");
  if (out.deliveryProven) assert.match(String(out.says), /delivery proven/i);
  else assert.match(String(out.says), /no judgement followed|has run/i);
  // A fresh folder has never run, and the sentence says what to check.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "goal-verify-empty-"));
  const res2 = spawnSync(process.execPath, [cli, "verify", "--json"], {
    encoding: "utf8",
    env: { ...process.env, FLASH_GOAL_DIR: path.join(empty, "goals") },
    timeout: 30000,
  });
  const out2 = JSON.parse(res2.stdout.trim());
  assert.equal(out2.hookEverRan, false);
  assert.match(String(out2.says), /never run|not in|reload/i);
});

check("O4 AGENTS.md forbids ending on open items", () => {
  const text = fs.readFileSync(path.join(HERE, "..", "AGENTS.md"), "utf8");
  assert.ok(text.includes("Never end a turn by listing work that is still open"), "the rule is missing");
  assert.ok(text.includes("What's still open"), "the named failure is missing");
});

// O4 above pinned only the words, not the contradiction: the Goals bullet list
// told the agent to "say what is left" at the end of a turn, which is exactly
// what the rule below it forbids.
check("O5 AGENTS.md does not tell the agent to end a turn saying what is left", () => {
  const text = fs.readFileSync(path.join(HERE, "..", "AGENTS.md"), "utf8");
  const goals = text.slice(text.indexOf("## Goals (`/goal`)"), text.indexOf("### While a goal is active"));
  assert.ok(!/say what is\s+left/i.test(goals), "the Goals list still says to report what is left each turn");
  assert.match(goals, /`\/goal status` is the place for the full picture/);
});

console.log(`goal open-items: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
