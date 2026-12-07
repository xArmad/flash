#!/usr/bin/env node
/**
 * Choose the goal judge: provider, model, and reasoning effort.
 *
 *   node bridge/goal-judge.mjs                       show
 *   node bridge/goal-judge.mjs deepseek              judge on DeepSeek (engine route)
 *   node bridge/goal-judge.mjs claude                judge on Claude Haiku
 *   node bridge/goal-judge.mjs model <id>            any model id on the chosen provider
 *   node bridge/goal-judge.mjs effort <low|high|max> DeepSeek reasoning effort
 *   node bridge/goal-judge.mjs --probe               one live call, printed
 *
 * Why DeepSeek goes through the engine: the engine owns the 4-account OpenCode
 * rotation (model_fallbacks 2d8a->3850->b921->DeepSeek Direct, plus a rescue
 * route), so the judge inherits the same failover the chat uses. A direct
 * upstream call would land on one account and ignore that.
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = path.join(HERE, "state", "goal-judge.json");

const JUDGES = {
  claude: { label: "Claude Haiku 5.5 (Flash transport :8771)", env: {} },
  deepseek: { label: "DeepSeek V4.1 Flash (engine external API)", env: { FLASH_GOAL_DS: "1", FLASH_GOAL_DS_MODEL: "deepseek-v4.1-flash" } },
};

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

async function engineExternalApi() {
  const db = path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
  const tmp = path.join(os.tmpdir(), `flash-goal-judge-${process.pid}-${Date.now()}.db`);
  try {
    fs.copyFileSync(db, tmp);
    const { DatabaseSync } = await import("node:sqlite");
    const s = new DatabaseSync(tmp, { readOnly: true });
    try {
      const row = s.prepare("select value_json from service_settings where setting_key='external_api'").get();
      const cfg = row ? JSON.parse(row.value_json) : { enabled: false, api_key: "" };
      return { enabled: Boolean(cfg.enabled), hasKey: Boolean(cfg.api_key) };
    } finally {
      s.close();
    }
  } catch {
    return { enabled: false, hasKey: false };
  } finally {
    // Delete the copy only after every read above has finished.
    try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ }
  }
}

const DEFAULTS = {
  claude: { model: "claude-haiku-5-5", effort: "" },
  // high, not max: it maps to the same level as medium/xhigh, max is the only
  // level above it, and max on a small budget can spend the whole completion on
  // reasoning and return empty content (documented DeepSeek behaviour).
  deepseek: { model: "deepseek-v4.1-flash", effort: "high" },
};

function current() {
  const cfg = readJson(CONFIG) || {};
  const judge = cfg.judge === "deepseek" ? "deepseek" : "claude";
  const d = DEFAULTS[judge];
  return { judge, model: String(cfg.model || d.model), effort: cfg.effort === undefined ? d.effort : String(cfg.effort || "") };
}

function save(next) {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  const value = { ...next, at: new Date().toISOString() };
  fs.writeFileSync(CONFIG, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return value;
}

async function probe(cfg) {
  if (cfg.judge === "deepseek") {
    const ext = await engineExternalApi();
    if (!ext.enabled || !ext.hasKey) {
      return { ...cfg, ok: false, why: `engine external API is off (enabled=${ext.enabled}, key=${ext.hasKey}); turn it on in Flash's settings, then re-run --probe` };
    }
    const { askDeepSeek } = await import("./goal-ask.mjs");
    const res = await askDeepSeek({ prompt: "Reply with exactly: JUDGE-OK", model: cfg.model, effort: cfg.effort });
    return { ...cfg, ok: res.ok, answer: res.answer?.slice(0, 80), url: res.url, usedEffort: res.effort, why: res.ok ? "" : res.error };
  }
  const { ask } = await import("./goal-ask.mjs");
  const res = await ask({ prompt: "Reply with exactly: JUDGE-OK", model: cfg.model });
  return { ...cfg, ok: res.ok, answer: res.answer?.slice(0, 80), url: res.url, why: res.ok ? "" : res.error };
}

const arg = process.argv[2] || "";
const value = process.argv[3] || "";

if (!arg || arg === "show") {
  const cfg = current();
  const ext = await engineExternalApi();
  console.log(JSON.stringify({
    ...cfg,
    label: JUDGES[cfg.judge].label,
    because: cfg.judge === "claude"
      ? "Claude Haiku through Flash's transport; counts against your Claude usage"
      : "DeepSeek through the engine's external API, so the 4-account OpenCode rotation applies; counts against the OpenCode row",
    engineExternalApi: ext,
    effortChoices: cfg.judge === "deepseek" ? ["low", "high", "max", "(empty = provider default)"] : [],
    commands: {
      provider: cfg.judge === "claude" ? "node bridge/goal-judge.mjs deepseek" : "node bridge/goal-judge.mjs claude",
      model: "node bridge/goal-judge.mjs model <id>",
      effort: "node bridge/goal-judge.mjs effort <low|high|max>",
      probe: "node bridge/goal-judge.mjs --probe",
    },
  }, null, 2));
} else if (arg === "--probe") {
  console.log(JSON.stringify(await probe(current()), null, 2));
} else if (JUDGES[arg]) {
  const cfg = save({ judge: arg, ...DEFAULTS[arg] });
  console.log(`judge -> ${arg} (${cfg.model}${cfg.effort ? `, effort ${cfg.effort}` : ""})`);
  const ext = await engineExternalApi();
  if (arg === "deepseek" && (!ext.enabled || !ext.hasKey)) {
    console.log(`engine external API: enabled=${ext.enabled}, key=${ext.hasKey} — DeepSeek cannot answer until that is on (Flash settings).`);
  }
  console.log("Restart Cursor (or log out and back in) for new chats to use it.");
} else if (arg === "model" && value) {
  const cfg = current();
  const next = save({ ...cfg, model: value });
  console.log(`judge model -> ${next.model} (judge ${next.judge}${next.effort ? `, effort ${next.effort}` : ""})`);
} else if (arg === "effort") {
  const cfg = current();
  const level = value.trim().toLowerCase();
  const allowed = cfg.judge === "deepseek" ? ["low", "high", "max", ""] : [""];
  if (!allowed.includes(level)) {
    console.log(`effort for ${cfg.judge} must be one of: ${allowed.filter(Boolean).join(", ")}${allowed.includes("") ? " (or empty)" : ""}`);
    process.exitCode = 64;
  } else {
    const next = save({ ...cfg, effort: level });
    console.log(`judge effort -> ${next.effort || "(provider default)"}`);
  }
} else {
  console.log("usage: node bridge/goal-judge.mjs [show|claude|deepseek|model <id>|effort <level>|--probe]");
  process.exitCode = 64;
}
