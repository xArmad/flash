#!/usr/bin/env node
/**
 * Choose the goal judge: provider, model, and reasoning effort.
 *
 *   node bridge/goal-judge.mjs                       show
 *   node bridge/goal-judge.mjs deepseek              judge on DeepSeek (engine route)
 *   node bridge/goal-judge.mjs qwen                  judge on the local Qwen4 row (engine route)
 *   node bridge/goal-judge.mjs claude                judge on Claude Haiku
 *   node bridge/goal-judge.mjs model <name or id>    a model by the picker's name or its id
 *   node bridge/goal-judge.mjs effort <level>        reasoning effort (deepseek: low|high|max, qwen: low|high|xhigh)
 *   node bridge/goal-judge.mjs --probe               one live call, printed
 *
 * Why DeepSeek goes through the engine: the engine owns the OpenCode account
 * chain (`InferenceRegistry::ask`, the same route policy a chat turn uses), so
 * the judge inherits every routing change the chat gets, with no copy here.
 *
 * Why effort defaults to "high": DeepSeek enables thinking by default at
 * effort high, and "high" maps to the same level as medium/xhigh, while "max"
 * is the only level ABOVE it. Evidence: DeepSeek's Thinking Mode docs (effort
 * low|high|max, default high) and an LLM-judge study where reasoning helped
 * structured verification but higher effort cost more and, on some models,
 * reduced reliability or produced empty output when the budget ran out.
 * A judge needs the reliability of a strict JSON answer more than the top
 * reasoning budget, so "high" is the default and "max" is opt-in.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renameWithRetry } from "./atomic-json.mjs";
import judges from "./flash-switch/judge.js";
import { currentChatId, usableEffort } from "./goal.mjs";
import { chatJudgeFile, listChatJudges, readChatJudge, removeChatJudge } from "./goal-judge-store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// FLASH_GOAL_JUDGE_STATE lets a proof drive the real CLI without rewriting the
// owner's settings file. Production always uses <bridge>/state/goal-judge.json.
const CONFIG = process.env.FLASH_GOAL_JUDGE_STATE || path.join(HERE, "state", "goal-judge.json");
const STATE_DIR = path.dirname(CONFIG);
const VALID_EFFORT = ["low", "high", "max"];
const VALID_EFFORT_QWEN = ["low", "high", "xhigh"];
const ENGINE_JUDGES = ["deepseek", "qwen"];

const JUDGES = {
  claude: { label: "Claude (Flash transport :8771)", env: {} },
  deepseek: { label: "DeepSeek (the chat's own OpenCode routing)", env: { FLASH_GOAL_DS: "1", FLASH_GOAL_DS_MODEL: "deepseek-v4.1-flash" } },
  qwen: { label: "Qwen4 35B A3B Uncensored (local Basalt server, engine route)", env: { FLASH_GOAL_DS: "1", FLASH_GOAL_DS_MODEL: "qwen4-35b-a3b-uncensored" } },
};

/**
 * The picker's own name for the judge's model, read from the provider host's
 * snapshot (written by the model sync from the visible rows). A label typed
 * here went stale the day OpenCode moved Flash from 1017 to 1214.
 */
function pickerName(modelId) {
  const snapshot = readJson(modelListFile());
  const name = snapshot?.labels?.[modelId];
  return typeof name === "string" && name.trim() ? name.trim() : "";
}

function modelListFile() {
  const accounts = process.env.FLASH_CLAUDE_ACCOUNTS || path.join(HERE, "claude-accounts");
  return process.env.FLASH_CLAUDE_MODELS_SNAPSHOT || path.join(accounts, "claude-models.json");
}

/** `model <text>` against the picker's list, saying so when the text is not on it. */
function modelRequest(cfg, text) {
  const { change, listed } = judges.modelRequest(cfg, text, { readFile: () => fs.readFileSync(modelListFile(), "utf8") });
  return { change, note: listed ? "" : `${JSON.stringify(text)} is not in the model list; saved exactly as typed` };
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

/**
 * The engine's external-API state, read through the engine's OWN control route.
 *
 * This used to copy cursor-byok.db to read it, but that database is ~90 GB (plus
 * a WAL), so a copy cost minutes and, when cleanup did not run, left 173 GB in
 * the temp folder. The control route answers in milliseconds and can never leave
 * a file behind.
 */
async function engineExternalApi() {
  const { engineServicePort } = await import("./engine-port.mjs");
  const port = await engineServicePort();
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/settings/external-api`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return { enabled: false, hasKey: false, why: `control route HTTP ${r.status}` };
    const cfg = await r.json();
    return { enabled: Boolean(cfg.enabled), hasKey: Boolean(cfg.api_key) };
  } catch (error) {
    return { enabled: false, hasKey: false, why: error?.cause?.code || error?.message || "engine not reachable" };
  }
}

/** Each judge's own model and effort, from the picker's table. */
const DEFAULTS = judges.JUDGES;

/** The effort levels a judge accepts: DeepSeek and Qwen4 have different scales. */
function validEfforts(judge) {
  if (judge === "qwen") return VALID_EFFORT_QWEN;
  if (judge === "deepseek") return VALID_EFFORT;
  return [];
}

/** The label for a judge, from the picker's own snapshot where it has one. */
function judgeLabel(judge, model) {
  const name = pickerName(model);
  return name ? `${name} · ${JUDGES[judge].label}` : JUDGES[judge].label;
}

function viewConfig(value, corrupted = false) {
  const judge = Object.hasOwn(JUDGES, String(value.judge)) ? value.judge : judges.defaultConfig().judge;
  const d = DEFAULTS[judge];
  // A value written by hand (or by an older version) has reached the request
  // body before: "medium" is refused by DeepSeek's validator mid-call. Unknown
  // efforts fall back to the provider default and say so; `at` and any other
  // field keep flowing through save().
  const raw = value.effort === undefined ? d.effort : String(value.effort ?? "");
  const effort = usableEffort(raw, judge);
  return {
    judge,
    model: String(value.model || d.model),
    effort,
    ...(corrupted ? { corrupted: true } : {}),
    ...(value.effort !== undefined && effort !== raw ? { rejectedEffort: String(value.effort) } : {}),
  };
}

function current() {
  const cfg = readJson(CONFIG);
  const corrupted = fs.existsSync(CONFIG) && cfg === null;
  return viewConfig(cfg || {}, corrupted);
}
function saveTo(file, next, extra = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Fields this script does not know (written by a newer version, or by hand)
  // must survive a change to one of the three it owns: read the file back and
  // merge, so `effort low` never quietly deletes someone else's setting.
  const onDisk = readJson(file) || {};
  const value = { ...onDisk, ...extra, ...next, at: new Date().toISOString() };
  // View fields, never data: `rejectedEffort` is derived on read, and `corrupted`
  // was being copied from `current()` into the file on every change, so a config
  // that was once unparseable claimed to be corrupt forever after it was fixed.
  if (value.rejectedEffort !== undefined) delete value.rejectedEffort;
  if (value.corrupted !== undefined) delete value.corrupted;
  // Atomic write: the hook reads this file on every judged turn, and a plain
  // writeFileSync truncates it first, so a read in that window saw a half file
  // (or an empty one) and silently fell back to Claude. rename is atomic.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  // The rename is atomic, but on Windows it can fail with EPERM/EBUSY while
  // another process has the target open for a moment (a hook reading it, an
  // antivirus scanner). That used to throw with the change lost and the temp
  // file left behind; retry briefly, and never leave the temp behind.
  try {
    // 8 s: a virus scanner once held the file for 3 s, and 5 s lost one change
    // in four. 20 s kept callers waiting on a lock that never cleared.
    renameWithRetry(tmp, file, 8000);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* already gone */ }
    // A read-only or policy-locked config must read as a refusal, not as an
    // uncaught stack trace with a .tmp path the user cannot act on.
    const why = error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EROFS"
      ? `cannot write ${file} (${error.code}); the file is read-only or locked by another program`
      : `cannot save ${file}: ${error?.code || error?.message || error}`;
    const refused = new Error(why);
    refused.code = "FLASH_JUDGE_CONFIG_READONLY";
    throw refused;
  }
  return value;
}
function save(next) {
  return saveTo(CONFIG, next);
}

/** One real call. It passes only on an answer the hook can use, read by the hook's own parser. */
async function probe(cfg) {
  const { parseVerdict } = await import("./goal.mjs");
  const { probeJudge } = await import("./goal-ask.mjs");
  const res = await probeJudge(cfg);
  const ok = Boolean(res.ok && parseVerdict(res.answer));
  const why = res.ok ? `the judge answered but not with a verdict: ${JSON.stringify(String(res.answer || "").slice(0, 120))}` : res.error;
  return { ...cfg, ok, answer: res.answer?.slice(0, 80), url: res.url, row: res.row, usedEffort: res.effort, why: ok ? "" : why };
}

function becauseOf(judge) {
  return judge === "claude"
    ? "Claude through Flash's transport; counts against your Claude usage"
    : judge === "qwen"
      ? "The local Qwen4 35B A3B Uncensored row (Basalt on 127.0.0.1:8081) through the engine's routed-ask: no account, no cooldown, no usage; the model must be loaded or loadable"
      : "DeepSeek through the engine's own route policy: the same account chain, cooldowns and hand-over a chat uses";
}

/** The chat a `chat ...` command targets: `--chat <id>` if given, else Cursor's exported chat id. */
function parseChatRequest(argv) {
  const rest = [argv[0] || "chat"];
  let explicit = "";
  let hadFlag = false;
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--chat") {
      hadFlag = true;
      explicit = argv[i + 1] || "";
      i += 1;
      continue;
    }
    if (token.startsWith("--chat=")) {
      hadFlag = true;
      explicit = token.slice(7);
      continue;
    }
    rest.push(token);
  }
  if (hadFlag) {
    const chat = explicit ? currentChatId({ CURSOR_CONVERSATION_ID: explicit }) : "";
    return chat ? { chat, rest, error: "" } : { chat: "", rest, error: `invalid --chat value ${JSON.stringify(explicit)}` };
  }
  return { chat: currentChatId(), rest, error: "" };
}

/** One chat's override (when usable) and the global judge it falls back to. */
function chatState(chat) {
  const global = current();
  const file = chatJudgeFile(chat, { baseDir: STATE_DIR });
  let exists = false;
  try { exists = fs.existsSync(file); } catch { /* unknown */ }
  const raw = exists ? readChatJudge(chat, { baseDir: STATE_DIR }) : null;
  const override = raw ? viewConfig({ judge: raw.judge, model: raw.model, effort: raw.effort }) : null;
  return { global, exists, raw, override, active: override || global };
}

async function chatShow(chat) {
  const { global, exists, raw, override, active } = chatState(chat);
  const ext = await engineExternalApi();
  const levels = validEfforts(active.judge);
  console.log(JSON.stringify({
    chat,
    scope: override ? "chat" : "global",
    judge: active.judge,
    model: active.model,
    effort: active.effort,
    ...(active.rejectedEffort !== undefined ? { rejectedEffort: active.rejectedEffort } : {}),
    ...(active.corrupted ? { corrupted: true } : {}),
    label: judgeLabel(active.judge, active.model),
    because: becauseOf(active.judge),
    globalJudge: {
      judge: global.judge,
      model: global.model,
      effort: global.effort,
      ...(global.rejectedEffort !== undefined ? { rejectedEffort: global.rejectedEffort } : {}),
      ...(global.corrupted ? { corrupted: true } : {}),
    },
    chatJudge: override ? { ...override, at: raw?.at || "" } : null,
    ...(exists && !raw ? { chatConfig: "unreadable" } : {}),
    engineExternalApi: ext,
    effortChoices: levels.length ? [...levels, "(empty = provider default)"] : [],
    commands: {
      chatProviders: Object.keys(JUDGES).filter((name) => name !== active.judge).map((name) => `node bridge/goal-judge.mjs chat ${name}`),
      chatModel: "node bridge/goal-judge.mjs chat model <id>",
      chatEffort: `node bridge/goal-judge.mjs chat effort <${levels.join("|") || "low|high|max"}>`,
      chatRemove: "node bridge/goal-judge.mjs chat off",
      chatProbe: "node bridge/goal-judge.mjs chat test",
    },
  }, null, 2));
}

function listChats() {
  const rows = listChatJudges({ baseDir: STATE_DIR }).map(({ chat, judge, model, effort, at }) => {
    const view = viewConfig({ judge, model, effort });
    return { chat, ...view, label: judgeLabel(view.judge, view.model), at };
  });
  console.log(JSON.stringify(rows, null, 2));
}

/** `goal-judge.mjs chat ...` and `chats`: per-chat judge overrides, same schema as the global one. */
async function chatCli(argv) {
  if (argv[0] === "chats" || argv[1] === "list") {
    listChats();
    return;
  }
  const parsed = parseChatRequest(argv);
  if (parsed.error) {
    console.error(`goal-judge: ${parsed.error}`);
    process.exitCode = 64;
    return;
  }
  const { chat, rest } = parsed;
  if (!chat) {
    console.error("goal-judge: no chat id for a chat-level judge; run this inside a Cursor chat (CURSOR_CONVERSATION_ID) or pass --chat <conversation-id>");
    process.exitCode = 64;
    return;
  }
  const verb = rest[1] || "";
  if (!verb || verb === "show" || verb === "status") {
    await chatShow(chat);
    return;
  }
  if (Object.hasOwn(JUDGES, verb)) {
    const d = DEFAULTS[verb];
    const file = chatJudgeFile(chat, { baseDir: STATE_DIR });
    const saved = commitTo(file, { judge: verb, model: d.model, effort: d.effort }, { conversationId: chat });
    if (saved) {
      console.log(`chat judge -> ${verb} (${saved.model}${saved.effort ? `, effort ${saved.effort}` : ""}) for chat ${chat}`);
      const ext = await engineExternalApi();
      if (ENGINE_JUDGES.includes(verb) && !ext.enabled && (ext.hasKey || ext.why)) {
        console.log(`engine external API: enabled=${ext.enabled}, key=${ext.hasKey} — ${verb === "qwen" ? "Qwen4" : "DeepSeek"} cannot answer until that is on (Flash settings).`);
      }
      console.log("This chat's judge takes effect on its next judged turn; other chats keep their own or the global judge.");
    }
    return;
  }
  if (verb === "model") {
    const id = rest.slice(2).join(" ").trim();
    if (!id) {
      console.log("usage: node bridge/goal-judge.mjs chat model <name or id>");
      process.exitCode = 64;
      return;
    }
    const state = chatState(chat);
    const base = state.active;
    const { change, note } = modelRequest(base, id);
    // An existing override merges like the global file; a new one carries the
    // effective effort so only the model changes.
    const patch = state.override ? change : { effort: base.effort, ...change };
    const saved = commitTo(chatJudgeFile(chat, { baseDir: STATE_DIR }), patch, { conversationId: chat });
    if (saved) {
      console.log(`chat judge model -> ${saved.model} (judge ${saved.judge}${saved.effort ? `, effort ${saved.effort}` : ""}) for chat ${chat}`);
      if (note) console.log(note);
      if (base.rejectedEffort !== undefined) console.log(`ignored effort ${JSON.stringify(base.rejectedEffort)}: it is not ${validEfforts(base.judge).join(", ") || "a level this judge accepts"}`);
    }
    return;
  }
  if (verb === "effort") {
    const state = chatState(chat);
    const base = state.active;
    const level = String(rest[2] || "").trim().toLowerCase();
    const levels = validEfforts(base.judge);
    if (!levels.length && level) {
      console.log(`effort applies to engine-routed judges (deepseek, qwen) only; this chat's judge is ${base.judge}. Run "node bridge/goal-judge.mjs chat deepseek" or "node bridge/goal-judge.mjs chat qwen" first.`);
      process.exitCode = 64;
      return;
    }
    if (levels.length && level && !levels.includes(level)) {
      console.log(`effort must be one of: ${levels.join(", ")} (or empty for the provider default)`);
      process.exitCode = 64;
      return;
    }
    const saved = commitTo(chatJudgeFile(chat, { baseDir: STATE_DIR }), { judge: base.judge, model: base.model, effort: level }, { conversationId: chat });
    if (saved) console.log(`chat judge effort -> ${level || "(provider default)"} for chat ${chat}`);
    return;
  }
  if (["off", "clear", "remove", "reset", "none"].includes(verb)) {
    let existed;
    try {
      ({ existed } = removeChatJudge(chat, { baseDir: STATE_DIR }));
    } catch (error) {
      console.error(`goal-judge: this chat's judge was not removed (${error?.code || error?.message || error}); it still judges this chat`);
      process.exitCode = 2;
      return;
    }
    const global = current();
    const summary = `${judgeLabel(global.judge, global.model)} · ${global.model}${global.effort ? ` · ${global.effort}` : ""}`;
    console.log(existed
      ? `chat judge removed for chat ${chat}; this chat now uses the global judge (${summary})`
      : `no chat judge set for chat ${chat}; this chat uses the global judge (${summary})`);
    return;
  }
  if (verb === "test" || verb === "--probe") {
    const state = chatState(chat);
    const result = await probe(state.active);
    console.log(JSON.stringify({ chat, scope: state.override ? "chat" : "global", ...result }, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  console.log("usage: node bridge/goal-judge.mjs chat [show|claude|deepseek|qwen|model <id>|effort <level>|off|test] [--chat <id>]");
  process.exitCode = 64;
}

const arg = process.argv[2] || "";
const value = process.argv[3] || "";

/**
 * save(), with a config we cannot write reported as a one-line refusal.
 *
 * A read-only or policy-locked file used to escape as an uncaught EPERM stack
 * trace naming a .tmp path. Nothing a caller can act on; this prints the file
 * and the reason, fails with exit 2, and returns null so the caller stops.
 */
function commitTo(file, next, extra = {}) {
  try {
    return saveTo(file, next, extra);
  } catch (error) {
    if (error?.code !== "FLASH_JUDGE_CONFIG_READONLY") throw error;
    console.error(`goal-judge: ${error.message}`);
    process.exitCode = 2;
    return null;
  }
}
function commit(next) {
  return commitTo(CONFIG, next);
}

if (arg === "chat" || arg === "chats") {
  await chatCli(process.argv.slice(2));
} else if (!arg || arg === "show") {
  const cfg = current();
  const ext = await engineExternalApi();
  const because = becauseOf(cfg.judge);
  console.log(JSON.stringify({
    ...cfg,
    label: judgeLabel(cfg.judge, cfg.model),
    because,
    engineExternalApi: ext,
    effortChoices: validEfforts(cfg.judge).length ? [...validEfforts(cfg.judge), "(empty = provider default)"] : [],
    commands: {
      providers: Object.keys(JUDGES).filter((name) => name !== cfg.judge).map((name) => `node bridge/goal-judge.mjs ${name}`),
      model: "node bridge/goal-judge.mjs model <id>",
      effort: `node bridge/goal-judge.mjs effort <${validEfforts(cfg.judge).join("|") || "low|high|max"}>`,
      probe: "node bridge/goal-judge.mjs --probe",
    },
  }, null, 2));
} else if (arg === "--probe") {
  // A failed probe must FAIL the process, so a caller reading the exit code
  // cannot report success when the judge did not answer with a verdict.
  const result = await probe(current());
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} else if (JUDGES[arg]) {
  // Switching providers resets the effort: a Claude row admitted "medium" must
  // not carry that invalid level to DeepSeek.
  const cfg = commit({ judge: arg, model: DEFAULTS[arg].model, effort: DEFAULTS[arg].effort });
  if (cfg) {
    console.log(`judge -> ${arg} (${cfg.model}${cfg.effort ? `, effort ${cfg.effort}` : ""})`);
    const ext = await engineExternalApi();
    // An API that was never set up is switched on by the first check.
    if (ENGINE_JUDGES.includes(arg) && !ext.enabled && (ext.hasKey || ext.why)) {
      console.log(`engine external API: enabled=${ext.enabled}, key=${ext.hasKey} — ${arg === "qwen" ? "Qwen4" : "DeepSeek"} cannot answer until that is on (Flash settings).`);
    }
    console.log("Restart Cursor (or log out and back in) for new chats to use it.");
  }
} else if (arg === "model") {
  const cfg = current();
  // The model is everything after "model", so a quoted id with spaces works;
  // a missing value is refused instead of silently landing in the status view.
  const id = process.argv.slice(3).join(" ").trim();
  if (!id) {
    console.log("usage: node bridge/goal-judge.mjs model <name or id>");
    process.exitCode = 64;
  } else {
    // Only the fields this command owns are written. Spreading `cfg` (the
    // sanitised VIEW) used to replace a hand-written, invalid `effort` with ""
    // on a model change, so the owner's value vanished silently and the
    // "ignored effort" warning lost its subject.
    const { change, note } = modelRequest(cfg, id);
    const next = commit(change);
    if (next) {
      console.log(`judge model -> ${next.model} (judge ${next.judge}${next.effort ? `, effort ${next.effort}` : ""})`);
      if (note) console.log(note);
      if (cfg.rejectedEffort !== undefined) console.log(`ignored effort ${JSON.stringify(cfg.rejectedEffort)}: it is not ${validEfforts(cfg.judge).join(", ") || "a level this judge accepts"}`);
    }
  }
} else if (arg === "effort") {
  const cfg = current();
  const level = value.trim().toLowerCase();
  const levels = validEfforts(cfg.judge);
  if (!levels.length && level) {
    console.log(`effort applies to engine-routed judges (deepseek, qwen) only; the judge is ${cfg.judge}. Run "node bridge/goal-judge.mjs deepseek" or "node bridge/goal-judge.mjs qwen" first.`);
    process.exitCode = 64;
  } else if (levels.length && level && !levels.includes(level)) {
    // An explicit value is never silently emptied: the owner wrote a level and
    // must learn it was rejected, not find the judge moved to the default.
    console.log(`effort must be one of: ${levels.join(", ")} (or empty for the provider default)`);
    process.exitCode = 64;
  } else {
    const next = commit({ judge: cfg.judge, effort: level });
    if (next) console.log(`judge effort -> ${next.effort || "(provider default)"}`);
  }
} else {
  console.log("usage: node bridge/goal-judge.mjs [show|claude|deepseek|qwen|model <id>|effort <level>|--probe|chat <verb>|chats]");
  process.exitCode = 64;
}
