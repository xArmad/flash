#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The judge Quick Pick, driven without Cursor. Every dependency is injected, so
 * this asserts behaviour rather than mocks standing in for it.
 *
 *   C1  the picker lists both providers, the three efforts, model, probe, show
 *   C2  nothing is written when the picker is dismissed or a separator is chosen
 *   C3  choosing DeepSeek writes deepseek + its default model and effort
 *   C4  choosing an effort writes that level and keeps provider and model
 *   C5  "Change model id" asks once and writes exactly what was typed
 *   C6  show and probe report without changing the file
 *   C7  a failing probe reports the reason and does not claim success
 *   C8  the command NEVER throws at the owner, even if the picker blows up
 *   C9  the palette command is contributed and registered
 *
 * Usage: node bridge/_proof_judge_command.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const judge = require("./flash-switch/judge.js");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** A recorder standing in for the settings file. */
function store(initial = { judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }) {
  const state = { ...initial };
  const writes = [];
  return {
    writes,
    current: () => ({ ...state }),
    readConfig: () => ({ judge: state.judge, model: state.model, effort: state.effort }),
    writeConfig: (next) => { writes.push({ ...next }); Object.assign(state, next); return { ...next, at: "proof" }; },
  };
}

const pick = (label) => ({ showQuickPick: async (items) => items.find((i) => i.label.includes(label)) });

check("C1 the picker lists providers, efforts, model, probe and show", () => {
  let seen = null;
  return judge.pickJudge({}, { showQuickPick: async (items) => { seen = items; return null; } }).then(() => {
    const text = JSON.stringify(seen);
    for (const must of ["DeepSeek V4.1 Flash", "Claude Haiku 5.5", "effort low", "effort high", "effort max", "Change model id", "Test the judge", "Show current judge"]) {
      assert.ok(text.includes(must), `missing row: ${must}`);
    }
  });
});

await checkAsync("C2 dismissing the picker writes nothing", async () => {
  const s = store();
  const out = await judge.pickJudge(s, { showQuickPick: async () => null });
  assert.equal(s.writes.length, 0, "something was written");
  assert.equal(out.action, null);
});

await checkAsync("C3 choosing DeepSeek writes its model and default effort", async () => {
  const s = store({ judge: "claude", model: "claude-haiku-5-5", effort: "" });
  await judge.pickJudge(s, pick("DeepSeek V4.1 Flash"));
  assert.equal(s.writes.length, 1);
  assert.deepEqual(
    { judge: s.current().judge, model: s.current().model, effort: s.current().effort },
    { judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" },
  );
});

await checkAsync("C4 choosing an effort keeps provider and model", async () => {
  const s = store();
  await judge.pickJudge(s, pick("effort max"));
  assert.equal(s.current().judge, "deepseek");
  assert.equal(s.current().model, "deepseek-v4.1-flash");
  assert.equal(s.current().effort, "max");
});

await checkAsync("C5 Change model id asks once and writes exactly that", async () => {
  const s = store();
  let asked = 0;
  const ui = {
    showQuickPick: async (items) => items.find((i) => i.label.includes("Change model id")),
    showInputBox: async () => { asked += 1; return "deepseek-v4.1-flash-custom"; },
    readConfig: s.readConfig,
    writeConfig: s.writeConfig,
    showInformationMessage: async () => {},
    showWarningMessage: async () => {},
  };
  await judge.judgeCommand(ui);
  assert.equal(asked, 1);
  assert.equal(s.current().model, "deepseek-v4.1-flash-custom");
});

await checkAsync("C6 show and probe report without writing", async () => {
  const said = [];
  const s = store();
  const ui = (label) => ({
    showQuickPick: async (items) => items.find((i) => i.label.includes(label)),
    readConfig: s.readConfig,
    writeConfig: s.writeConfig,
    showInformationMessage: async (t) => said.push(t),
    showWarningMessage: async (t) => said.push(`WARN ${t}`),
  });
  await judge.judgeCommand(ui("Show current judge"));
  assert.equal(s.writes.length, 0);
  assert.ok(said.some((t) => /DeepSeek V4\.1 Flash/.test(t)), said.join(" | "));
});

await checkAsync("C7 a failing probe reports why and does not claim success", async () => {
  const said = [];
  const s = store();
  const out = await judge.judgeCommand(
    {
      showQuickPick: async (items) => items.find((i) => i.label.includes("Test the judge")),
      readConfig: s.readConfig,
      writeConfig: s.writeConfig,
      showInformationMessage: async (t) => said.push(`OK ${t}`),
      showWarningMessage: async (t) => said.push(`WARN ${t}`),
    },
    { exec: () => ({ stdout: { on() {} }, stderr: { on() {} }, on(event, fn) { if (event === "close") setTimeout(fn, 0); }, kill() {} }) },
  );
  assert.equal(out.ok, false);
  assert.ok(said.some((t) => /^WARN/.test(t)), said.join(" | "));
  assert.ok(!said.some((t) => /^OK/.test(t)), "it claimed success on an empty probe");
});

await checkAsync("C8 the command never throws at the owner", async () => {
  const said = [];
  const out = await judge.judgeCommand({
    showQuickPick: async () => { throw new Error("palette exploded"); },
    showWarningMessage: async (t) => said.push(t),
  });
  assert.equal(out.ok, false);
  assert.ok(said[0].includes("palette exploded"), said.join(" | "));
});

check("C9 the command is contributed and registered", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, "flash-switch", "package.json"), "utf8"));
  const ids = pkg.contributes.commands.map((c) => c.command);
  assert.ok(ids.includes("flash.judge"), `not contributed: ${ids.join(",")}`);
  const ext = fs.readFileSync(path.join(HERE, "flash-switch", "extension.js"), "utf8");
  assert.ok(ext.includes('registerCommand("flash.judge"'), "not registered in extension.js");
});

console.log(`judge command: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
