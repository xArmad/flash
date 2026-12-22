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

const DEFAULTS = {
  claude: { model: "claude-haiku-5-5", effort: "" },
  // high, not max: it maps to the same level as medium/xhigh, max is the only
  // level above it, and max on a small budget can spend the whole completion on
  // reasoning and return empty content (documented DeepSeek behaviour).
  deepseek: { model: "deepseek-v4.1-flash", effort: "high" },
  // The local Qwen4 row publishes low/high/xhigh with xhigh as its default
  // (reasoning_levels_json), so xhigh is the honest default for this judge.
  qwen: { model: "qwen4-35b-a3b-uncensored", effort: "xhigh" },
};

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
  const judge = value.judge === "deepseek" ? "deepseek" : value.judge === "qwen" ? "qwen" : "claude";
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
    renameWithRetry(tmp, CONFIG);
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

/**
 * renameSync, retried over a short window for Windows sharing violations.
 *
 * On Windows a rename must take DELETE access on the target, so a reader that
 * opened the file without FILE_SHARE_DELETE (Node's own readFileSync does this)
 * blocks it with EPERM/EBUSY. The hook reads this file on every judged turn and
 * an antivirus scanner may hold it, so the wait is a TIME budget, not a fixed
 * attempt count: attempts of 40 ms x n exhausted after 3.1 s and lost a change
 * while a slow scanner still held the file (measured 1 failure in 3 runs with a
 * reader looping at 1 ms). The deadline is longer than any scanner hold we have
 * seen and still short enough that a genuinely read-only file is refused fast.
 */
function renameWithRetry(from, to, budgetMs = 8000) {
  const deadline = Date.now() + budgetMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const transient = ["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code);
      if (!transient || Date.now() >= deadline) throw error;
      // A jittered backoff so two writers retrying at once do not collide in
      // lockstep forever, capped so the last tries still land inside the budget.
      //
      // 8 s, not 5 s and emphatically not 20 s. Measured on this machine: a save is
      // normally ~65 ms, but an antivirus scanner holding the target open pushed one
      // attempt to 3,043 ms, and a 5 s budget was exhausted about 1 run in 4 - a real
      // lost config change. Defender real-time protection is on and the owner's
      // config sits on a scanned path, so this is not a test-only hazard. 20 s was
      // tried and rejected: a genuinely stuck lock then blocked a caller for 20 s,
      // which is worse than a fast, clearly-worded refusal.
      const wait = Math.min(20 + attempt * 20 + Math.floor(Math.random() * 20), Math.max(1, deadline - Date.now()));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

async function probe(cfg) {
  // A probe proves the judge can produce a VERDICT, not merely that a model
  // answered. `ok` used to be res.ok, so any sentence counted as a pass even
  // though the hook then fails on "answer is not a verdict". The same parser the
  // hook uses decides here, so a green probe cannot lie.
  const { parseVerdict } = await import("./goal.mjs");
  if (ENGINE_JUDGES.includes(cfg.judge)) {
    const ext = await engineExternalApi();
    if (!ext.enabled || !ext.hasKey) {
      return { ...cfg, ok: false, why: `engine external API is off (enabled=${ext.enabled}, key=${ext.hasKey}); turn it on in Flash's settings, then re-run --probe` };
    }
    const { probeJudge } = await import("./goal-ask.mjs");
    const res = await probeJudge({ judge: cfg.judge, model: cfg.model, effort: cfg.effort });
    const verdict = res.ok ? parseVerdict(res.answer) : null;
    return {
      ...cfg,
      ok: Boolean(verdict),
      answer: res.answer?.slice(0, 80),
      url: res.url,
      row: res.row,
      usedEffort: res.effort,
      why: res.ok ? (verdict ? "" : `the judge answered but not with a verdict: ${JSON.stringify(String(res.answer || "").slice(0, 120))}`) : res.error,
    };
  }
  const { probeJudge } = await import("./goal-ask.mjs");
  const res = await probeJudge({ judge: "claude", model: cfg.model });
  const verdict = res.ok ? parseVerdict(res.answer) : null;
  return {
    ...cfg,
    ok: Boolean(verdict),
    answer: res.answer?.slice(0, 80),
    url: res.url,
    why: res.ok ? (verdict ? "" : `the judge answered but not with a verdict: ${JSON.stringify(String(res.answer || "").slice(0, 120))}`) : res.error,
  };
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
  const cfg = commit({ judge: arg, ...DEFAULTS[arg] });
  if (cfg) {
    console.log(`judge -> ${arg} (${cfg.model}${cfg.effort ? `, effort ${cfg.effort}` : ""})`);
    const ext = await engineExternalApi();
    if (ENGINE_JUDGES.includes(arg) && (!ext.enabled || !ext.hasKey)) {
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
