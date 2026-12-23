#!/usr/bin/env node
/**
 * Choose the goal judge: provider, model, and reasoning effort.
 *
 *   node bridge/goal-judge.mjs                       show
 *   node bridge/goal-judge.mjs deepseek              judge on DeepSeek (engine route)
 *   node bridge/goal-judge.mjs qwen                  judge on the local Qwen4 row (engine route)
 *   node bridge/goal-judge.mjs claude                judge on Claude Haiku
 *   node bridge/goal-judge.mjs model <id>            any model id on the chosen provider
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
import { usableEffort } from "./goal.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// FLASH_GOAL_JUDGE_STATE lets a proof drive the real CLI without rewriting the
// owner's settings file. Production always uses <bridge>/state/goal-judge.json.
const CONFIG = process.env.FLASH_GOAL_JUDGE_STATE || path.join(HERE, "state", "goal-judge.json");
const VALID_EFFORT = ["low", "high", "max"];
const VALID_EFFORT_QWEN = ["low", "high", "xhigh"];
const ENGINE_JUDGES = ["deepseek", "qwen"];

const JUDGES = {
  claude: { label: "Claude Haiku 5.5 (Flash transport :8771)", env: {} },
  deepseek: { label: "DeepSeek (the chat's own OpenCode routing)", env: { FLASH_GOAL_DS: "1", FLASH_GOAL_DS_MODEL: "deepseek-v4.1-flash" } },
  qwen: { label: "Qwen4 35B A3B Uncensored (local Basalt server, engine route)", env: { FLASH_GOAL_DS: "1", FLASH_GOAL_DS_MODEL: "qwen4-35b-a3b-uncensored" } },
};

/**
 * The picker's own name for the judge's model, read from the provider host's
 * snapshot (written by the model sync from the visible rows). A label typed
 * here went stale the day OpenCode moved Flash from 1017 to 1214.
 */
function pickerName(modelId) {
  const accounts = process.env.FLASH_CLAUDE_ACCOUNTS || path.join(HERE, "claude-accounts");
  const snapshot = readJson(process.env.FLASH_CLAUDE_MODELS_SNAPSHOT || path.join(accounts, "claude-models.json"));
  const name = snapshot?.labels?.[modelId];
  return typeof name === "string" && name.trim() ? name.trim() : "";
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

function current() {
  const cfg = readJson(CONFIG);
  const corrupted = fs.existsSync(CONFIG) && cfg === null;
  const value = cfg || {};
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
function save(next) {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  // Fields this script does not know (written by a newer version, or by hand)
  // must survive a change to one of the three it owns: read the file back and
  // merge, so `effort low` never quietly deletes someone else's setting.
  const onDisk = readJson(CONFIG) || {};
  const value = { ...onDisk, ...next, at: new Date().toISOString() };
  // View fields, never data: `rejectedEffort` is derived on read, and `corrupted`
  // was being copied from `current()` into the file on every change, so a config
  // that was once unparseable claimed to be corrupt forever after it was fixed.
  if (value.rejectedEffort !== undefined) delete value.rejectedEffort;
  if (value.corrupted !== undefined) delete value.corrupted;
  // Atomic write: the hook reads this file on every judged turn, and a plain
  // writeFileSync truncates it first, so a read in that window saw a half file
  // (or an empty one) and silently fell back to Claude. rename is atomic.
  const tmp = `${CONFIG}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  // The rename is atomic, but on Windows it can fail with EPERM/EBUSY while
  // another process has the target open for a moment (a hook reading it, an
  // antivirus scanner). That used to throw with the change lost and the temp
  // file left behind; retry briefly, and never leave the temp behind.
  try {
    // 8 s: a virus scanner once held the file for 3 s, and 5 s lost one change
    // in four. 20 s kept callers waiting on a lock that never cleared.
    renameWithRetry(tmp, CONFIG, 8000);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* already gone */ }
    // A read-only or policy-locked config must read as a refusal, not as an
    // uncaught stack trace with a .tmp path the user cannot act on.
    const why = error?.code === "EPERM" || error?.code === "EACCES" || error?.code === "EROFS"
      ? `cannot write ${CONFIG} (${error.code}); the file is read-only or locked by another program`
      : `cannot save ${CONFIG}: ${error?.code || error?.message || error}`;
    const refused = new Error(why);
    refused.code = "FLASH_JUDGE_CONFIG_READONLY";
    throw refused;
  }
  return value;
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

const arg = process.argv[2] || "";
const value = process.argv[3] || "";

/**
 * save(), with a config we cannot write reported as a one-line refusal.
 *
 * A read-only or policy-locked file used to escape as an uncaught EPERM stack
 * trace naming a .tmp path. Nothing a caller can act on; this prints the file
 * and the reason, fails with exit 2, and returns null so the caller stops.
 */
function commit(next) {
  try {
    return save(next);
  } catch (error) {
    if (error?.code !== "FLASH_JUDGE_CONFIG_READONLY") throw error;
    console.error(`goal-judge: ${error.message}`);
    process.exitCode = 2;
    return null;
  }
}

if (!arg || arg === "show") {
  const cfg = current();
  const ext = await engineExternalApi();
  const because = cfg.judge === "claude"
    ? "Claude Haiku through Flash's transport; counts against your Claude usage"
    : cfg.judge === "qwen"
      ? "The local Qwen4 35B A3B Uncensored row (Basalt on 127.0.0.1:8081) through the engine's routed-ask: no account, no cooldown, no usage; the model must be loaded or loadable"
      : "DeepSeek through the engine's own route policy: the same account chain, cooldowns and hand-over a chat uses";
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
    console.log("usage: node bridge/goal-judge.mjs model <id>");
    process.exitCode = 64;
  } else {
    // Only the fields this command owns are written. Spreading `cfg` (the
    // sanitised VIEW) used to replace a hand-written, invalid `effort` with ""
    // on a model change, so the owner's value vanished silently and the
    // "ignored effort" warning lost its subject.
    const next = commit({ judge: cfg.judge, model: id });
    if (next) {
      console.log(`judge model -> ${next.model} (judge ${next.judge}${next.effort ? `, effort ${next.effort}` : ""})`);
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
  console.log("usage: node bridge/goal-judge.mjs [show|claude|deepseek|qwen|model <id>|effort <level>|--probe]");
  process.exitCode = 64;
}
