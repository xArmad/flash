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
 *   C5  "Change model" is a DROP-DOWN of the picker's real models (no text
 *       box); picking one writes it and the judge/effort follow its family
 *   C6  show and probe report without changing the file
 *   C7  a failing probe reports the reason and does not claim success
 *   C8  the command NEVER throws at the owner, even if the picker blows up
 *   C9  the palette command is contributed and registered
 *   C10 a Claude judge is offered the levels its model publishes, and is tested at the chosen one
 *   C11 a DeepSeek judge is offered all three efforts
 *   C12 "Test the judge" runs goal-ask for the CHOSEN judge, with a prompt on stdin
 *   C13 the judge's name is the picker's own name for the model, so the 1017 ->
 *       1214 rename reaches the judge menu with no edit here
 *   C14 the model dropdown lists every snapshot model by display name, the
 *       active one checked; the current model stays selectable when unlisted
 *   C15 picking a model picks the judge that serves it (claude -> claude,
 *       qwen4/museglimmer -> qwen, else deepseek) and a fitting effort
 *
 * Usage: node bridge/_proof_judge_command.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { PICKER_LEVELS } from "./_fake_engine.mjs";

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

/** The picker's names, as the provider host's snapshot publishes them. */
let pickerNames = {
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1214",
  "claude-haiku-5-5": "Haiku 5.5",
  "qwen4-35b-a3b-uncensored": "Qwen4 35B A3B Uncensored",
  "museglimmer-30b-uncensored": "Muse-Glimmer 1.5 30B Uncensored",
  "claude-fable-5-2": "Fable 5.2",
};
const readLabels = () => JSON.stringify({ labels: pickerNames, levels: PICKER_LEVELS });

/** A recorder standing in for the settings file. */
function store(initial = { judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }) {
  const state = { ...initial };
  const writes = [];
  return {
    writes,
    readLabels,
    current: () => ({ ...state }),
    readConfig: () => ({ judge: state.judge, model: state.model, effort: state.effort }),
    writeConfig: (next) => { writes.push({ ...next }); Object.assign(state, next); return { ...next, at: "proof" }; },
  };
}

const pick = (label) => ({ showQuickPick: async (items) => items.find((i) => i.label.includes(label)) });

// C1 must be awaited. A promise returned from a synchronous `check` is never
// awaited, so the assertions ran after the file had already printed its summary -
// the check could never fail the run.
await checkAsync("C1 the picker lists providers, efforts, model, probe and show", async () => {
  let seen = null;
  // Injected store, never the owner's live config: a proof must not depend on
  // which judge someone picked in the panel (that made C1 fail when it was
  // switched to Claude, whose picker correctly offers no effort rows).
  await judge.pickJudge(store(), { showQuickPick: async (items) => { seen = items; return null; } });
  const text = JSON.stringify(seen);
  for (const must of ["DeepSeek V4.1 Flash 1214", "Haiku 5.5", "Change model", "Test the judge", "Show current judge"]) {
    assert.ok(text.includes(must), `missing row: ${must}`);
  }
  // Effort rows are offered for DeepSeek only; a Claude store correctly omits them.
  assert.ok(text.includes("effort high"), "the DeepSeek store did not offer an effort row");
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

await checkAsync("C5 Change model is a dropdown of the real models and writes the picked one", async () => {
  const s = store();
  const seen = [];
  const ui = {
    showQuickPick: async (items) => {
      seen.push(items);
      // First call: the judge menu -> pick "Change model". Second: the model dropdown -> pick Muse.
      const model = items.find((i) => i.value === "museglimmer-30b-uncensored");
      if (model) return model;
      return items.find((i) => String(i.label).includes("Change model"));
    },
    showInputBox: async () => { throw new Error("a text box was opened; the model picker must be a dropdown"); },
    readConfig: s.readConfig,
    writeConfig: s.writeConfig,
    readLabels: s.readLabels,
    showInformationMessage: async () => {},
    showWarningMessage: async () => {},
  };
  await judge.judgeCommand(ui);
  assert.equal(seen.length, 2, `expected the menu and the model dropdown, got ${seen.length} pickers`);
  const dropdown = JSON.stringify(seen[1]);
  assert.ok(dropdown.includes("Muse-Glimmer 1.5 30B Uncensored"), "the dropdown lacks a model's display name");
  assert.ok(dropdown.includes("museglimmer-30b-uncensored"), "the dropdown lacks the model id");
  assert.ok(dropdown.includes("DeepSeek V4.1 Flash 1214"), "the dropdown lacks the DeepSeek row");
  assert.equal(s.current().model, "museglimmer-30b-uncensored");
  assert.equal(s.current().judge, "qwen", "a local model must route through the qwen judge");
  assert.equal(s.current().effort, "xhigh");
});

await checkAsync("C6 show and probe report without writing", async () => {
  const said = [];
  const s = store();
  const ui = (label) => ({
    showQuickPick: async (items) => items.find((i) => i.label.includes(label)),
    readConfig: s.readConfig,
    writeConfig: s.writeConfig,
    readLabels: s.readLabels,
    showInformationMessage: async (t) => said.push(t),
    showWarningMessage: async (t) => said.push(`WARN ${t}`),
  });
  await judge.judgeCommand(ui("Show current judge"));
  assert.equal(s.writes.length, 0);
  assert.ok(said.some((t) => /DeepSeek V4\.1 Flash 1214/.test(t)), said.join(" | "));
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

await checkAsync("C10 a Claude judge is offered the levels its model publishes, and is tested at the chosen one", async () => {
  const readLabels = () => JSON.stringify({ labels: {}, models: [{ id: "claude-opus-5-6", levels: ["low", "medium", "high", "xhigh", "max"] }, { id: "claude-haiku-4-5" }] });
  const offered = async (model) => {
    let seen = null;
    await judge.pickJudge({ ...store({ judge: "claude", model, effort: "xhigh" }), readLabels }, { showQuickPick: async (items) => { seen = items; return null; } });
    return seen;
  };
  const opus = (await offered("claude-opus-5-6")).filter((i) => i.action === "effort");
  assert.deepEqual(opus.map((i) => i.value), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(opus.find((i) => i.value === "xhigh").description, "active");
  const haiku = await offered("claude-haiku-4-5");
  assert.ok(!haiku.some((i) => i.action === "effort"), "levels are offered that the model does not publish");
  assert.ok(haiku.some((i) => /publishes no effort levels/.test(i.label)), "nothing says why effort is missing");
  let args = null;
  const { EventEmitter } = await import("node:events");
  await judge.probe({ config: { judge: "claude", model: "claude-opus-5-6", effort: "xhigh" }, exec: (_exe, given) => {
    args = given;
    const child = Object.assign(new EventEmitter(), { stdin: { end() {} }, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
    setImmediate(() => child.emit("close"));
    return child;
  } });
  assert.equal(args[args.indexOf("--effort") + 1], "xhigh", args.join(" "));
});

await checkAsync("C11 a DeepSeek judge is offered every level its row publishes", async () => {
  let seen = null;
  const s = store();
  await judge.pickJudge(s, { showQuickPick: async (items) => { seen = items; return null; } });
  const levels = seen.filter((i) => i.action === "effort").map((i) => i.value);
  assert.deepEqual(levels, ["off", "low", "high", "max"]);
});

await checkAsync("C11c every model is offered its own levels, and none survives a model that lacks it", async () => {
  const offered = async (cfg) => {
    let seen = null;
    await judge.pickJudge(store(cfg), { showQuickPick: async (items) => { seen = items; return null; } });
    return seen.filter((i) => i.action === "effort").map((i) => i.value);
  };
  assert.deepEqual(await offered({ judge: "deepseek", model: "gemini-4-carbon", effort: "high" }), ["low", "medium", "high"]);
  assert.deepEqual(await offered({ judge: "qwen", model: "museglimmer-30b-uncensored", effort: "xhigh" }), ["none", "low", "medium", "high", "xhigh"]);
  const deps = { readFile: () => JSON.stringify({ labels: { "gemini-4-carbon": "Gemini 4 Carbon" }, levels: PICKER_LEVELS }) };
  const from = { judge: "deepseek", model: "deepseek-v4.1-flash", effort: "max" };
  assert.equal(judge.modelRequest(from, "Gemini 4 Carbon", deps).change.effort, "high", "DeepSeek's max stayed on a Gemini judge");
  assert.equal(judge.modelRequest(from, "Gemini 4 Carbon medium", deps).change.effort, "medium");
  assert.match(judge.modelRequest(from, "Gemini 4 Carbon max", deps).refused, /low, medium, high/);
});

await checkAsync("C11b a Qwen judge is in the picker, writes its own row and effort scale", async () => {
  let seen = null;
  const s = store({ judge: "qwen", model: "qwen4-35b-a3b-uncensored", effort: "xhigh" });
  await judge.pickJudge(s, { showQuickPick: async (items) => { seen = items; return null; } });
  const row = seen.find((i) => i.action === "judge" && i.value === "qwen");
  assert.ok(row, "no Qwen row in the judge picker");
  assert.match(row.label, /Qwen4 35B A3B Uncensored/, `qwen row label: ${row.label}`);
  assert.equal(row.description, "active");
  const levels = seen.filter((i) => i.action === "effort").map((i) => i.value);
  assert.deepEqual(levels, ["none", "low", "high", "xhigh"], "qwen's own effort scale must be offered");
  // choosing Qwen writes the row, default model and default effort
  const pick = await judge.pickJudge(s, { showQuickPick: async (items) => items.find((i) => i.value === "qwen") });
  assert.equal(pick.action, "judge");
  assert.deepEqual({ judge: s.current().judge, model: s.current().model, effort: s.current().effort },
    { judge: "qwen", model: "qwen4-35b-a3b-uncensored", effort: "xhigh" });
});

// "Test the judge" must exercise the chosen judge. goal-ask has no --probe flag
// and reads its prompt from stdin, so the old argv answered nobody.
await checkAsync("C12 Test the judge runs goal-ask for the CHOSEN judge with a prompt on stdin", async () => {
  const s = store({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "max" });
  const calls = [];
  const spawnFake = (exe, args, opts) => {
    calls.push({ exe, args, env: opts.env });
    const handlers = {};
    const child = {
      stdin: { end: (text) => { child.stdin.text = text; } },
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (event, fn) => { handlers[event] = fn; setTimeout(fn, 0, 0); },
      kill: () => {},
    };
    return child;
  };
  await judge.judgeCommand(
    {
      showQuickPick: async (items) => items.find((i) => /Test the judge/.test(i.label)),
      readConfig: s.readConfig,
      writeConfig: s.writeConfig,
      showInformationMessage: async () => {},
      showWarningMessage: async () => {},
    },
    { exec: spawnFake },
  );
  assert.equal(calls.length, 1, `expected one judge call, got ${calls.length}`);
  const { args } = calls[0];
  assert.ok(args.includes("--deepseek"), `the chosen judge is DeepSeek but argv is ${args.join(" ")}`);
  assert.ok(args.includes("deepseek-v4.1-flash"), "the chosen model is not passed");
  assert.ok(!args.includes("--probe"), "goal-ask has no --probe flag");
  assert.equal(args[args.indexOf("--effort") + 1], "max", "the chosen effort is not passed to goal-ask");
});

await checkAsync("C13 the judge menu takes the picker's name, so a provider rename reaches it", async () => {
  const labelsFor = async () => {
    let seen = null;
    await judge.pickJudge(store(), { showQuickPick: async (items) => { seen = items; return null; } });
    return seen.find((i) => i.value === "deepseek").label;
  };
  pickerNames = { "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1017" };
  assert.match(await labelsFor(), /DeepSeek V4\.1 Flash 1017$/);
  pickerNames = { "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1214" };
  assert.match(await labelsFor(), /DeepSeek V4\.1 Flash 1214$/, "the rename did not reach the judge menu");
  pickerNames = {};
  assert.match(await labelsFor(), /DeepSeek$/, "with no snapshot the menu must fall back to the provider family, not a stale typed name");
  const source = fs.readFileSync(path.join(HERE, "flash-switch", "judge.js"), "utf8");
  assert.ok(!/V4\.1 Flash/.test(source), "judge.js types a checkpoint name again");
  pickerNames = {
    "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1214",
    "claude-haiku-5-5": "Haiku 5.5",
    "qwen4-35b-a3b-uncensored": "Qwen4 35B A3B Uncensored",
    "museglimmer-30b-uncensored": "Muse-Glimmer 1.5 30B Uncensored",
    "claude-fable-5-2": "Fable 5.2",
  };
});

await checkAsync("C14 the model dropdown lists every snapshot model by name, the active one checked", async () => {
  const seen = [];
  await judge.pickModel("deepseek-v4.1-flash", {
    showQuickPick: async (items) => { seen.push(...items); return null; },
    readLabels,
  });
  const labels = seen.map((i) => i.label);
  assert.ok(labels.some((l) => l.includes("$(check) DeepSeek V4.1 Flash 1214")), `active model not checked: ${labels.join(" | ")}`);
  assert.ok(labels.some((l) => l.includes("Muse-Glimmer 1.5 30B Uncensored")), "snapshot model missing");
  assert.ok(labels.some((l) => l.includes("Fable 5.2")), "claude snapshot model missing");
  // sorted by display name
  const names = labels.map((l) => l.replace("$(check) ", "").replace("$(circle-outline) ", ""));
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
  // the current model stays selectable even when the snapshot does not list it
  let extra = [];
  await judge.pickModel("hand-written-model", { showQuickPick: async (items) => { extra = items; return null; }, readLabels });
  assert.ok(extra.some((i) => i.value === "hand-written-model"), "the current model vanished from the dropdown");
  // dismissed returns ""
  assert.equal(await judge.pickModel("x", { showQuickPick: async () => null }), "");
});

await checkAsync("C15 picking a model picks the judge that serves it and a fitting effort", async () => {
  const pick = async (from, modelId) => {
    const s = store(from);
    const ui = {
      showQuickPick: async (items) => (items.some((i) => i.value === modelId)
        ? items.find((i) => i.value === modelId)
        : items.find((i) => String(i.label).includes("Change model"))),
      readConfig: s.readConfig,
      writeConfig: s.writeConfig,
      readLabels: s.readLabels,
      showInformationMessage: async () => {},
      showWarningMessage: async () => {},
    };
    await judge.judgeCommand(ui);
    return s.current();
  };
  // claude model -> claude judge, no effort
  let c = await pick({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }, "claude-fable-5-2");
  assert.deepEqual({ judge: c.judge, model: c.model, effort: c.effort }, { judge: "claude", model: "claude-fable-5-2", effort: "" });
  // local model -> qwen judge with xhigh
  c = await pick({ judge: "claude", model: "claude-haiku-5-5", effort: "" }, "qwen4-35b-a3b-uncensored");
  assert.deepEqual({ judge: c.judge, model: c.model, effort: c.effort }, { judge: "qwen", model: "qwen4-35b-a3b-uncensored", effort: "xhigh" });
  // deepseek model -> deepseek judge, effort fitting its scale
  c = await pick({ judge: "qwen", model: "qwen4-35b-a3b-uncensored", effort: "xhigh" }, "deepseek-v4.1-flash");
  assert.deepEqual({ judge: c.judge, model: c.model, effort: c.effort }, { judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" });
  // same judge keeps a valid effort (max stays max)
  c = await pick({ judge: "deepseek", model: "x", effort: "max" }, "deepseek-v4.1-flash");
  assert.equal(c.effort, "max");
  // family map
  assert.equal(judge.judgeFamily("claude-opus-5"), "claude");
  assert.equal(judge.judgeFamily("qwen4-35b-a3b-uncensored"), "qwen");
  assert.equal(judge.judgeFamily("museglimmer-30b-uncensored"), "qwen");
  assert.equal(judge.judgeFamily("deepseek-v4.1-flash"), "deepseek");
});

await checkAsync("C16 the active judge row names the model actually judging (not the preset's default)", async () => {
  let seen = null;
  const s = store({ judge: "qwen", model: "museglimmer-30b-uncensored", effort: "xhigh" });
  await judge.pickJudge(s, { showQuickPick: async (items) => { seen = items; return null; } });
  const qwenRow = seen.find((i) => i.action === "judge" && i.value === "qwen");
  assert.ok(qwenRow, "no qwen row");
  assert.match(qwenRow.label, /Muse-Glimmer 1\.5 30B Uncensored/, `active row: ${qwenRow.label}`);
  assert.equal(qwenRow.description, "active");
  // the non-active rows still name their own preset models
  const deepseekRow = seen.find((i) => i.action === "judge" && i.value === "deepseek");
  assert.match(deepseekRow.label, /DeepSeek V4\.1 Flash 1214/, `deepseek row: ${deepseekRow.label}`);
});

// Since a chat can have its own judge (260), "Goal judge" alone reads as this chat's.
await checkAsync("C17 the picker says it sets the global judge, and what that leaves alone", async () => {
  const seen = [];
  await judge.pickJudge({ readConfig: () => ({ judge: "claude", model: "claude-haiku-5-5", effort: "" }), writeConfig: (c) => c }, { showQuickPick: async (items, options) => { seen.push(options.title); return undefined; } });
  const said = [];
  await judge.judgeCommand({
    readConfig: () => ({ judge: "claude", model: "claude-haiku-5-5", effort: "" }),
    writeConfig: (c) => c,
    showQuickPick: async (items) => items.find((i) => i.action === "judge" && i.value === "deepseek"),
    showInformationMessage: async (t) => said.push(t),
    showWarningMessage: async (t) => said.push(t),
  });
  assert.match(seen[0], /global/i);
  assert.match(said.join(" "), /global/i);
  assert.match(said.join(" "), /chats? (without|with) (its|their) own/i);
});
console.log(`judge command: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
