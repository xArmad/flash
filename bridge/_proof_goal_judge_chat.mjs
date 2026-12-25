#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 120000
 *
 * A global judge plus per-chat judge overrides, same schema and same behaviour.
 * Every chat with an override uses its own judge; every chat without one uses
 * the global judge; any number of chats can have overrides at once.
 *
 *   C1  global and chat scopes are separate; setting a chat judge leaves the
 *       global file absent/unchanged, and another chat still uses global
 *   C2  chat model/effort use the same rules as global (model keeps judge,
 *       effort is validated against that judge's own scale)
 *   C3  multiple chats coexist; `chats` lists all overrides
 *   C4  removing a chat judge falls back to global, leaves other chats and the
 *       global judge alone, and is idempotent
 *   C5  the hook actually routes each chat to its own judge end to end: chat A
 *       reaches the Claude transport with its model/output limit, chat B and
 *       chat C reach the engine with their own/global model+effort
 *   C6  `--chat <id>` names a chat outside a chat shell; a missing chat id is
 *       refused with exit 64 and writes nothing
 *   C7  `chat test` probes the chat's judge, `--probe` still probes the global one
 *   C8  the `/judge` command documents chat scope (installs idempotently into a
 *       temp home/root), and the release ships the shared store module
 *   C9  a model is chosen by the picker's name or its id, and the judge that
 *       serves it comes with it, for a chat and globally alike
 *   C10 a chat judge that cannot be deleted is never reported as removed
 *   C11 a Claude judge takes the levels its model publishes, also said in one go
 *       ("Opus 5.6 xhigh"), and refuses the others without changing anything
 *   C12 that level reaches Anthropic, and only when the model publishes it
 *   C13 the last transport gets all the time that is left, so a slow check answers
 *
 * Usage: node bridge/_proof_goal_judge_chat.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PICKER_LEVELS, answered, fakeClaudeModels, fakeEngine } from "./_fake_engine.mjs";
import { installJudgeCommand } from "./_install_judge_command.mjs";
import { releaseFiles } from "./release-files.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JUDGE = path.join(HERE, "goal-judge.mjs");
const HOOK_ENTRY = path.join(HERE, "goal-hook-entry.mjs");
const box = fs.mkdtempSync(path.join(os.tmpdir(), "judge-chat-"));
const goalsDir = path.join(box, "goals");
const cfgFile = path.join(box, "goal-judge.json");
const chatDir = path.join(box, "goal-judge-chats");
const WS = "C:\\proj\\judge-chat";
const LEVELS = Object.assign({}, PICKER_LEVELS, ...["global-model", "chat-b-model", "chat-probe-model"].map((id) => ({ [id]: PICKER_LEVELS.m })));
const MODEL_LIST = fakeClaudeModels(undefined, LEVELS);

for (const [key, value] of Object.entries({
  FLASH_GOAL_DIR: goalsDir,
  FLASH_GOAL_CHECKS_DIR: path.join(box, "checks"),
  FLASH_GOAL_ROOT: box,
  FLASH_GOAL_JUDGE_STATE: cfgFile,
  FLASH_GOAL_JUDGE: "",
  FLASH_GOAL_DS_PORT: "1",
  FLASH_GO_ROOT: path.join(box, "no-go-accounts"),
  FLASH_CLAUDE_ACCOUNTS: path.join(box, "no-claude-accounts"),
  FLASH_CLAUDE_MODELS_SNAPSHOT: MODEL_LIST,
  CURSOR_CONVERSATION_ID: "",
  USERPROFILE: box,
  HOME: box,
})) process.env[key] = value;

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); }
  catch (error) { fail += 1; console.log(`FAIL ${name}: ${error?.message || error}`); }
};

function baseEnv(extra = {}) {
  return {
    ...process.env,
    FLASH_GOAL_DIR: goalsDir,
    FLASH_GOAL_CHECKS_DIR: path.join(box, "checks"),
    FLASH_GOAL_ROOT: box,
    FLASH_GOAL_JUDGE_STATE: cfgFile,
    FLASH_GOAL_JUDGE: "",
    FLASH_GOAL_DS_PORT: "1",
    FLASH_GO_ROOT: path.join(box, "no-go-accounts"),
    FLASH_CLAUDE_ACCOUNTS: path.join(box, "no-claude-accounts"),
    FLASH_CLAUDE_MODELS_SNAPSHOT: MODEL_LIST,
    CURSOR_CONVERSATION_ID: "",
    USERPROFILE: box,
    HOME: box,
    ...extra,
  };
}

function run(script, args, { env = {}, input = "", timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
}

const cli = (args, env = {}) => run(JUDGE, args, { env: baseEnv(env) });
const showGlobal = async (env = {}) => {
  const r = await cli(["show"], env);
  assert.equal(r.status, 0, `show failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
const showChat = async (chat, env = {}) => {
  const r = await cli(["chat", "show"], { CURSOR_CONVERSATION_ID: chat, ...env });
  assert.equal(r.status, 0, `chat show failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
const chatFile = (chat) => path.join(chatDir, `${chat.toLowerCase()}.json`);
const chatList = async () => JSON.parse((await cli(["chats"])).stdout);

await check("C1 global and chat scopes are separate", async () => {
  const g0 = await showGlobal();
  assert.equal(g0.judge, "claude");
  assert.equal(g0.effort, "");
  const s0 = await showChat("chat-one");
  assert.equal(s0.chat, "chat-one");
  assert.equal(s0.scope, "global");
  assert.equal(s0.judge, "claude");
  assert.equal(s0.chatJudge, null, "a fresh chat claims a chat judge");

  const set = await cli(["chat", "claude"], { CURSOR_CONVERSATION_ID: "chat-one" });
  assert.equal(set.status, 0, set.stderr);
  assert.match(set.stdout, /chat judge -> claude/, set.stdout);
  assert.equal(fs.existsSync(cfgFile), false, "setting a chat judge wrote the global config");
  const raw = JSON.parse(fs.readFileSync(chatFile("chat-one"), "utf8"));
  assert.equal(raw.conversationId, "chat-one");
  assert.equal(raw.judge, "claude");
  assert.equal(raw.model, "claude-haiku-5-5");
  assert.equal(raw.effort, "");

  const model = await cli(["chat", "model", "claude-opus-5-5"], { CURSOR_CONVERSATION_ID: "chat-one" });
  assert.equal(model.status, 0, model.stderr);
  assert.equal(JSON.parse(fs.readFileSync(chatFile("chat-one"), "utf8")).model, "claude-opus-5-5");
  const s1 = await showChat("chat-one");
  assert.equal(s1.scope, "chat");
  assert.equal(s1.judge, "claude");
  assert.equal(s1.model, "claude-opus-5-5");
  assert.equal(s1.chatJudge.model, "claude-opus-5-5");
  assert.doesNotMatch(s1.label + s1.because, /Haiku/, "an Opus judge is described as Haiku");

  const other = await showChat("chat-two");
  assert.equal(other.scope, "global", "another chat inherited chat-one's judge");
  assert.equal(other.judge, "claude");
  assert.equal(other.chatJudge, null);

  const q = await cli(["chat", "qwen"], { CURSOR_CONVERSATION_ID: "chat-two" });
  assert.equal(q.status, 0, q.stderr);
  assert.equal(fs.existsSync(cfgFile), false, "setting a second chat judge wrote the global config");

  const globalSet = await cli(["deepseek"]);
  assert.equal(globalSet.status, 0, globalSet.stderr);
  assert.equal((await cli(["model", "global-model"])).status, 0);
  assert.equal((await cli(["effort", "low"])).status, 0);
  const g1 = await showGlobal();
  assert.deepEqual({ judge: g1.judge, model: g1.model, effort: g1.effort }, { judge: "deepseek", model: "global-model", effort: "low" });

  const a = await showChat("chat-one");
  const b = await showChat("chat-two");
  assert.deepEqual({ judge: a.judge, model: a.model, effort: a.effort, scope: a.scope }, { judge: "claude", model: "claude-opus-5-5", effort: "", scope: "chat" });
  assert.deepEqual({ judge: b.judge, model: b.model, effort: b.effort, scope: b.scope }, { judge: "qwen", model: "qwen4-35b-a3b-uncensored", effort: "xhigh", scope: "chat" });
  const g2 = await showGlobal({ CURSOR_CONVERSATION_ID: "chat-one" });
  assert.deepEqual({ judge: g2.judge, model: g2.model, effort: g2.effort }, { judge: "deepseek", model: "global-model", effort: "low" }, "chat overrides changed the global show");
});

await check("C2 chat effort validation matches the chosen judge's scale", async () => {
  const before = fs.readFileSync(chatFile("chat-two"), "utf8");
  let r = await cli(["chat", "effort", "max"], { CURSOR_CONVERSATION_ID: "chat-two" });
  assert.equal(r.status, 64, `qwen accepted 'max': ${r.stdout}`);
  assert.match(r.stdout, /effort must be one of: none, low, high, xhigh/);
  assert.equal(fs.readFileSync(chatFile("chat-two"), "utf8"), before, "a refused effort changed the file");
  r = await cli(["chat", "effort", "high"], { CURSOR_CONVERSATION_ID: "chat-two" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(chatFile("chat-two"), "utf8")).effort, "high");
  assert.equal((await showChat("chat-two")).effort, "high");

  const claudeBefore = fs.readFileSync(chatFile("chat-one"), "utf8");
  r = await cli(["chat", "effort", "low"], { CURSOR_CONVERSATION_ID: "chat-one" });
  assert.equal(r.status, 64, "a level was accepted for a model with no published levels");
  assert.match(r.stdout, /publishes no effort levels/);
  assert.equal(fs.readFileSync(chatFile("chat-one"), "utf8"), claudeBefore);

  // A new chat override from `chat model` keeps the global judge and effort.
  r = await cli(["chat", "model", "chat-model-from-global"], { CURSOR_CONVERSATION_ID: "chat-copy" });
  assert.equal(r.status, 0, r.stderr);
  const copied = JSON.parse(fs.readFileSync(chatFile("chat-copy"), "utf8"));
  assert.equal(copied.judge, "deepseek");
  assert.equal(copied.model, "chat-model-from-global");
  assert.equal(copied.effort, "low", "a new chat override lost the global effort");
  await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "chat-copy" });
});

await check("C3 multiple chats coexist and chats lists them all", async () => {
  for (const chat of ["chat-three", "chat-four"]) {
    const r = await cli(["chat", "claude"], { CURSOR_CONVERSATION_ID: chat });
    assert.equal(r.status, 0, r.stderr);
  }
  await cli(["chat", "deepseek"], { CURSOR_CONVERSATION_ID: "chat-five" });
  const rows = await chatList();
  const ids = rows.map((row) => row.chat);
  for (const chat of ["chat-one", "chat-two", "chat-three", "chat-four", "chat-five"]) {
    assert.ok(ids.includes(chat), `chats omitted ${chat}: ${ids.join(", ")}`);
  }
  const byChat = Object.fromEntries(rows.map((row) => [row.chat, row]));
  assert.equal(byChat["chat-one"].judge, "claude");
  assert.equal(byChat["chat-two"].judge, "qwen");
  assert.equal(byChat["chat-five"].judge, "deepseek");
  // Global set with a chat exported never creates or changes that chat's override.
  const before = fs.readFileSync(chatFile("chat-two"), "utf8");
  let r = await cli(["claude"], { CURSOR_CONVERSATION_ID: "chat-two" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(chatFile("chat-two"), "utf8"), before, "a global change rewrote chat-two's judge");
  assert.equal((await showChat("chat-two")).judge, "qwen");
  r = await cli(["deepseek"]);
  assert.equal(r.status, 0, r.stderr);
  await cli(["model", "global-model"]);
  await cli(["effort", "low"]);
  assert.equal((await showGlobal()).judge, "deepseek");
  await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "chat-three" });
  await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "chat-four" });
  await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "chat-five" });
});

await check("C4 removing a chat judge falls back to global and is idempotent", async () => {
  let r = await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "chat-one" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /chat judge removed for chat chat-one/);
  assert.equal(fs.existsSync(chatFile("chat-one")), false, "chat-one's override survived removal");
  assert.ok(fs.existsSync(chatFile("chat-two")), "removal deleted another chat's override");
  const fallback = await showChat("chat-one");
  assert.equal(fallback.scope, "global", "a removed chat override did not fall back");
  assert.deepEqual({ judge: fallback.judge, model: fallback.model, effort: fallback.effort }, { judge: "deepseek", model: "global-model", effort: "low" });
  assert.equal(fallback.chatJudge, null);
  const g = await showGlobal();
  assert.deepEqual({ judge: g.judge, model: g.model, effort: g.effort }, { judge: "deepseek", model: "global-model", effort: "low" });
  r = await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "chat-one" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no chat judge set/);
  // The clear/remove aliases work too.
  r = await cli(["chat", "clear"], { CURSOR_CONVERSATION_ID: "chat-two" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(chatFile("chat-two")), false, "chat clear did not remove chat-two");
});

await check("C5 the hook routes each chat to its own judge end to end", async () => {
  // Global: DeepSeek global-model at effort low.
  for (const args of [["deepseek"], ["model", "global-model"], ["effort", "low"]]) {
    const r = await cli(args);
    assert.equal(r.status, 0, r.stderr);
  }
  // Chat A: Claude Opus 5.5 via CURSOR_CONVERSATION_ID.
  let r = await cli(["chat", "claude"], { CURSOR_CONVERSATION_ID: "hook-a" });
  assert.equal(r.status, 0, r.stderr);
  r = await cli(["chat", "model", "claude-opus-5-5"], { CURSOR_CONVERSATION_ID: "hook-a" });
  assert.equal(r.status, 0, r.stderr);
  // Chat B: DeepSeek chat-b-model at effort max via explicit --chat (case folded).
  r = await cli(["chat", "deepseek", "--chat", "Hook-B"]);
  assert.equal(r.status, 0, r.stderr);
  r = await cli(["chat", "model", "chat-b-model", "--chat", "Hook-B"]);
  assert.equal(r.status, 0, r.stderr);
  r = await cli(["chat", "effort", "max", "--chat", "Hook-B"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(chatFile("hook-b"), "utf8")).conversationId, "hook-b");

  const goal = await import("./goal.mjs");
  for (const chat of ["hook-a", "hook-b", "hook-c"]) {
    goal.startGoal(chat, `objective for ${chat}`, { global: true, bound: chat, workspace: WS });
    goal.bindGoal(chat);
  }

  const claudeHits = [];
  const claudeServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* recorded as null */ }
      claudeHits.push({ url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ met: false, impossible: false, reason: "claude says not yet" }) }] }));
    });
  });
  await new Promise((resolve) => claudeServer.listen(0, "127.0.0.1", resolve));
  const claudeBase = `http://127.0.0.1:${claudeServer.address().port}`;
  const modelsFile = fakeClaudeModels([
    { id: "claude-opus-5-5", maxTokens: 32000 },
    { id: "claude-haiku-5-5", maxTokens: 64000 },
  ], LEVELS);
  const engine = await fakeEngine(({ res }) => answered(res, JSON.stringify({ met: false, impossible: false, reason: "engine says not yet" })));
  const hookEnv = baseEnv({
    ...engine.env,
    FLASH_GOAL_API_URL: `${claudeBase}/v1/messages`,
    FLASH_CLAUDE_MODELS_SNAPSHOT: modelsFile,
    USERPROFILE: box,
    HOME: box,
  });
  const hook = (chat, gen) => run(HOOK_ENTRY, [], {
    env: hookEnv,
    input: JSON.stringify({
      hook_event_name: "Stop",
      conversation_id: chat,
      generation_id: gen,
      status: "success",
      transcript: "work done",
      workspace_roots: [WS],
    }),
  });
  try {
    const a = await hook("hook-a", "gen-hook-a");
    assert.equal(a.status, 0, a.stderr);
    const outA = JSON.parse(a.stdout.trim());
    assert.match(String(outA.followup_message), /Continue working/, `chat A was not judged: ${a.stdout}`);
    assert.equal(claudeHits.length, 1, "chat A did not use its Claude judge");
    assert.equal(claudeHits[0].body?.model, "claude-opus-5-5");
    assert.equal(claudeHits[0].body?.max_tokens, 32000, "the Claude judge did not use the model's published output limit");
    assert.equal(engine.asks.length, 0, "chat A's Claude override also asked the DeepSeek engine");

    const b = await hook("hook-b", "gen-hook-b");
    assert.equal(b.status, 0, b.stderr);
    const outB = JSON.parse(b.stdout.trim());
    assert.match(String(outB.followup_message), /Continue working/, `chat B was not judged: ${b.stdout}`);
    assert.equal(engine.asks.length, 1, "chat B did not ask the engine");
    assert.equal(engine.asks[0].body.model, "chat-b-model");
    assert.equal(engine.asks[0].body.effort, "max");
    assert.equal(claudeHits.length, 1, "chat B also used the Claude transport");

    const c = await hook("hook-c", "gen-hook-c");
    assert.equal(c.status, 0, c.stderr);
    const outC = JSON.parse(c.stdout.trim());
    assert.match(String(outC.followup_message), /Continue working/, `chat C was not judged: ${c.stdout}`);
    assert.equal(engine.asks.length, 2, "chat C did not ask the engine");
    assert.equal(engine.asks[1].body.model, "global-model", "a chat without an override did not use the global model");
    assert.equal(engine.asks[1].body.effort, "low", "a chat without an override did not use the global effort");
    assert.equal(claudeHits.length, 1);

    for (const chat of ["hook-a", "hook-b", "hook-c"]) {
      assert.equal(goal.readGoal(chat).turnsEvaluated, 1, `${chat} was not judged`);
    }
  } finally {
    try { claudeServer.closeAllConnections?.(); } catch { /* gone */ }
    await new Promise((resolve) => claudeServer.close(resolve));
    await engine.close();
  }
});

await check("C6 explicit --chat targets a chat; a missing chat id writes nothing", async () => {
  const before = fs.existsSync(chatDir) ? fs.readdirSync(chatDir).sort() : [];
  let r = await cli(["chat", "claude"], { CURSOR_CONVERSATION_ID: "" });
  assert.equal(r.status, 64, "a chat command with no chat id must be refused");
  assert.match(r.stderr, /no chat id/);
  r = await cli(["chat", "off"], { CURSOR_CONVERSATION_ID: "" });
  assert.equal(r.status, 64);
  const after = fs.existsSync(chatDir) ? fs.readdirSync(chatDir).sort() : [];
  assert.deepEqual(after, before, "a refused chat command wrote or removed a file");

  r = await cli(["chat", "claude", "--chat", "Chat-Z"]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(chatFile("chat-z")), "explicit --chat did not create the chat's judge");
  const shown = await cli(["chat", "show", "--chat", "chat-z"]);
  assert.equal(shown.status, 0, shown.stderr);
  const parsed = JSON.parse(shown.stdout);
  assert.equal(parsed.chat, "chat-z");
  assert.equal(parsed.scope, "chat");
  assert.equal(parsed.judge, "claude");
  await cli(["chat", "off", "--chat", "chat-z"]);
});

await check("C7 chat test probes the chat's judge; global --probe still probes global", async () => {
  for (const args of [["deepseek"], ["model", "global-model"], ["effort", "low"]]) await cli(args);
  let r = await cli(["chat", "deepseek", "--chat", "chat-probe"]);
  assert.equal(r.status, 0, r.stderr);
  r = await cli(["chat", "model", "chat-probe-model", "--chat", "chat-probe"]);
  assert.equal(r.status, 0, r.stderr);
  r = await cli(["chat", "effort", "max", "--chat", "chat-probe"]);
  assert.equal(r.status, 0, r.stderr);
  const verdict = JSON.stringify({ met: true, impossible: false, reason: "probe" });
  const engine = await fakeEngine(({ res }) => answered(res, verdict));
  try {
    const chatProbe = await cli(["chat", "test", "--chat", "chat-probe"], engine.env);
    assert.equal(chatProbe.status, 0, `chat test failed: ${chatProbe.stdout}${chatProbe.stderr}`);
    const parsed = JSON.parse(chatProbe.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.chat, "chat-probe");
    assert.equal(parsed.scope, "chat");
    assert.equal(parsed.model, "chat-probe-model");
    assert.equal(engine.asks.length, 1, "chat test did not ask the engine");
    assert.equal(engine.asks[0].body.model, "chat-probe-model");
    assert.equal(engine.asks[0].body.effort, "max");

    const globalProbe = await cli(["--probe"], { ...engine.env, CURSOR_CONVERSATION_ID: "chat-probe" });
    assert.equal(globalProbe.status, 0, `global --probe failed: ${globalProbe.stdout}${globalProbe.stderr}`);
    const globalParsed = JSON.parse(globalProbe.stdout);
    assert.equal(globalParsed.ok, true);
    assert.equal(engine.asks.length, 2, "global --probe did not ask the engine");
    assert.equal(engine.asks[1].body.model, "global-model", "global --probe used the chat override");
    assert.equal(engine.asks[1].body.effort, "low");
  } finally {
    await engine.close();
  }
});

await check("C8 /judge documents chat scope and the release ships the store", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "judge-chat-root-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "judge-chat-home-"));
  try {
    const out = installJudgeCommand({ root, home });
    const installed = path.join(root, ".cursor", "commands", "judge.md");
    const text = fs.readFileSync(installed, "utf8");
    const workspace = fs.readFileSync(path.join(HERE, "..", ".cursor", "commands", "judge.md"), "utf8");
    assert.equal(text, workspace, "the installed /judge command and the workspace copy differ");
    for (const needle of ["chat off", "chat show", "chat <provider>", "CURSOR_CONVERSATION_ID", "goal-judge-chats", "any number of chats"]) {
      assert.ok(text.includes(needle), `/judge does not document ${JSON.stringify(needle)}`);
    }
    const again = installJudgeCommand({ root, home });
    assert.deepEqual(again.written, [], "a second install rewrote /judge");
    assert.ok(out.written.length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.ok(releaseFiles().includes("bridge/goal-judge-store.mjs"), "the release does not ship bridge/goal-judge-store.mjs");
});

await check("C9 a model is chosen by name or id, and its judge comes with it", async () => {
  const snapshot = path.join(box, "names.json");
  fs.writeFileSync(snapshot, JSON.stringify({ labels: {
    "claude-opus-5-5": "Opus 5.5",
    "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1214",
    "qwen4-35b-a3b-uncensored": "Qwen4 35B A3B Uncensored",
  }, levels: LEVELS }));
  const names = { FLASH_CLAUDE_MODELS_SNAPSHOT: snapshot };
  const scopes = [
    { prefix: ["chat"], env: { ...names, CURSOR_CONVERSATION_ID: "chat-names" }, file: chatFile("chat-names") },
    { prefix: [], env: names, file: cfgFile },
  ];
  for (const { prefix, env, file } of scopes) {
    const say = async (...args) => {
      const r = await cli([...prefix, ...args], env);
      assert.equal(r.status, 0, r.stderr);
      const { judge, model, effort } = JSON.parse(fs.readFileSync(file, "utf8"));
      return { got: [judge, model, effort], out: r.stdout };
    };
    const opus = ["claude", "claude-opus-5-5", ""];
    for (const words of [["Opus", "5.5"], ["claude opus 5.5"], ["claude-opus-5-5"]]) {
      await say("deepseek");
      assert.deepEqual((await say("model", ...words)).got, opus, words.join(" "));
    }
    assert.deepEqual((await say("model", "Deepseek v4.1 flash")).got, ["deepseek", "deepseek-v4.1-flash", "high"]);
    await say("effort", "max");
    assert.deepEqual((await say("model", "DeepSeek V4.1 Flash 1214")).got, ["deepseek", "deepseek-v4.1-flash", "max"], "the same judge keeps its effort");
    assert.deepEqual((await say("model", "qwen4 35b a3b uncensored")).got, ["qwen", "qwen4-35b-a3b-uncensored", "xhigh"]);
    const unlisted = await say("model", "Opus 9");
    assert.deepEqual(unlisted.got, ["qwen", "Opus 9", "xhigh"], "an unlisted id stays with the current judge");
    assert.match(unlisted.out, /"Opus 9" is not in the model list/);
  }
});

await check("C10 a chat judge that cannot be deleted is never reported as removed", async () => {
  const file = chatFile("chat-stuck");
  fs.mkdirSync(path.join(file, "x"), { recursive: true });
  const r = await cli(["chat", "off", "--chat", "chat-stuck"]);
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /was not removed/);
  assert.doesNotMatch(r.stdout, /removed/);
});

const CLAUDE_LEVELS = path.join(box, "levels.json");
fs.writeFileSync(CLAUDE_LEVELS, JSON.stringify({
  labels: { "claude-opus-5-6": "Opus 5.6", "claude-opus-4-5": "Opus 4.5", "claude-haiku-4-5": "Haiku 4.5", "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1214" },
  models: [
    { id: "claude-opus-5-6", maxTokens: 32000, levels: ["low", "medium", "high", "xhigh", "max"] },
    { id: "claude-opus-4-5", maxTokens: 32000, levels: ["low", "medium", "high"] },
    { id: "claude-haiku-4-5", maxTokens: 32000 },
  ],
  levels: LEVELS,
}));

await check("C11 a Claude judge takes the levels its model publishes, in one go or two", async () => {
  const names = { FLASH_CLAUDE_MODELS_SNAPSHOT: CLAUDE_LEVELS };
  for (const { prefix, env, file } of [
    { prefix: ["chat"], env: { ...names, CURSOR_CONVERSATION_ID: "chat-levels" }, file: chatFile("chat-levels") },
    { prefix: [], env: names, file: cfgFile },
  ]) {
    const say = (...args) => cli([...prefix, ...args], env);
    const stored = () => { const { judge, model, effort } = JSON.parse(fs.readFileSync(file, "utf8")); return [judge, model, effort]; };
    const ok = async (...args) => { const r = await say(...args); assert.equal(r.status, 0, r.stdout + r.stderr); return r.stdout; };
    await ok("deepseek");
    assert.match(await ok("model", "Opus", "5.6", "xhigh"), /xhigh/);
    assert.deepEqual(stored(), ["claude", "claude-opus-5-6", "xhigh"]);
    await ok("effort", "max");
    assert.deepEqual(stored(), ["claude", "claude-opus-5-6", "max"]);
    const shown = JSON.parse(await ok("show"));
    assert.equal(shown.effort, "max");
    assert.deepEqual(shown.effortChoices.slice(0, 5), ["low", "medium", "high", "xhigh", "max"]);
    await ok("model", "opus 4.5");
    assert.deepEqual(stored(), ["claude", "claude-opus-4-5", ""], "a level the new model lacks was kept");
    await ok("effort", "high");
    await ok("model", "opus 5.6");
    assert.deepEqual(stored(), ["claude", "claude-opus-5-6", "high"], "a level both models have was lost");
    await ok("model", "opus 4.5 high");
    const before = fs.readFileSync(file, "utf8");
    for (const args of [["effort", "xhigh"], ["model", "opus 4.5 xhigh"]]) {
      const r = await say(...args);
      assert.equal(r.status, 64, args.join(" "));
      assert.match(r.stdout, /low, medium, high/);
    }
    assert.equal((await say("model", "haiku 4.5 high")).status, 64);
    assert.equal(fs.readFileSync(file, "utf8"), before, "a refused level changed the file");
    await ok("model", "deepseek v4.1 flash 1214 max");
    assert.deepEqual(stored(), ["deepseek", "deepseek-v4.1-flash", "max"]);
  }
});

/** A Claude transport on loopback that answers "not met" after `delay` ms. */
async function claudeStub(delay = 0) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ met: false, impossible: false, reason: "not yet" }) }] }));
      }, delay);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { bodies, url: `http://127.0.0.1:${server.address().port}/v1/messages`, close: () => { server.closeAllConnections(); server.close(); } };
}

await check("C12 the level reaches Anthropic, and only when the model publishes it", async () => {
  const goal = await import("./goal.mjs");
  const stub = await claudeStub();
  try {
    for (const [chat, model, effort, sent] of [
      ["wire-xhigh", "claude-opus-5-6", "xhigh", { effort: "xhigh" }],
      ["wire-none", "claude-opus-5-6", "", undefined],
      ["wire-lacks", "claude-opus-4-5", "xhigh", undefined],
    ]) {
      fs.mkdirSync(chatDir, { recursive: true });
      fs.writeFileSync(chatFile(chat), JSON.stringify({ conversationId: chat, judge: "claude", model, effort }));
      goal.startGoal(chat, `objective for ${chat}`, { global: true, bound: chat, workspace: WS });
      goal.bindGoal(chat);
      const r = await run(HOOK_ENTRY, [], {
        env: baseEnv({ FLASH_GOAL_API_URL: stub.url, FLASH_CLAUDE_MODELS_SNAPSHOT: CLAUDE_LEVELS }),
        input: JSON.stringify({ hook_event_name: "Stop", conversation_id: chat, generation_id: `gen-${chat}`, status: "success", transcript: "work done", workspace_roots: [WS] }),
      });
      assert.match(r.stdout, /Continue working/, r.stdout + r.stderr);
      assert.equal(stub.bodies.at(-1).model, model);
      assert.deepEqual(stub.bodies.at(-1).output_config, sent, chat);
    }
    assert.equal(stub.bodies.length, 3);
    const probe = await cli(["chat", "test", "--chat", "wire-xhigh"], { FLASH_GOAL_API_URL: stub.url, FLASH_CLAUDE_MODELS_SNAPSHOT: CLAUDE_LEVELS });
    assert.equal(probe.status, 0, probe.stdout);
    assert.deepEqual(stub.bodies.at(-1).output_config, { effort: "xhigh" }, "the test asked at another level than the checks");
  } finally { stub.close(); }
});

await check("C13 a slow answer from the last transport is waited for", async () => {
  const stub = await claudeStub(1500);
  try {
    const r = await run(path.join(HERE, "goal-ask.mjs"), ["--model", "claude-opus-5-6", "--url", stub.url], {
      env: baseEnv({ FLASH_CLAUDE_MODELS_SNAPSHOT: CLAUDE_LEVELS, FLASH_GOAL_ROW_TIMEOUT_MS: "500" }), input: "judge this",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /not yet/);
  } finally { stub.close(); }
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`goal judge chat: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
