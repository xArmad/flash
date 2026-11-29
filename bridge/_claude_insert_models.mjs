import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("C:\\Users\\armad\\.cursor-byok-v3\\cursor-byok.db");
const flashBefore = db.prepare("select * from model_configs where model_id = ?").get("deepseek-v4.1-flash");
if (!flashBefore) {
  console.log(JSON.stringify({ ok: false, reason: "no-flash-row" }));
  process.exit(1);
}

function modelHash(url, modelId, apiKey, display, endpoint) {
  return createHash("sha256").update([url, modelId, apiKey, display, endpoint].join("\n")).digest().subarray(0, 8).toString("hex");
}

const requestUrl = "http://127.0.0.1:8766/v1/chat/completions";
const flashHash = modelHash(requestUrl, flashBefore.model_id, flashBefore.api_key, flashBefore.display_name, flashBefore.openai_endpoint);
if (flashHash !== flashBefore.model_hash) {
  console.log(JSON.stringify({ ok: false, reason: "hash-formula", flashHash, expected: flashBefore.model_hash }));
  process.exit(2);
}

const models = [
  ["claude-sonnet-5-5", "Sonnet 5.5", 1, "This account can start it."],
  ["claude-opus-5-5", "Opus 5.5", 2, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-haiku-5-5", "Haiku 5.5", 3, "This account can start it."],
  ["claude-fable-5-1", "Fable 5.1", 4, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-sonnet-5", "Sonnet 5", 5, "This account can start it."],
  ["claude-opus-5", "Opus 5", 6, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-fable-5", "Fable 5", 7, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-opus-4-8", "Opus 4.8", 8, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-opus-4-7", "Opus 4.7", 9, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-opus-4-6", "Opus 4.6", 10, "Account lists it. Create returned unsupported on this Free plan."],
  ["claude-sonnet-4-6", "Sonnet 4.6", 11, "This account can start it."],
  ["claude-haiku-4-5-20251001", "Haiku 4.5", 12, "This account can start it."],
];

const now = Date.now();
const insert = db.prepare(`insert into model_configs (
  model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
  model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
  custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
  context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
  thinking_budget_tokens, created_at_ms, updated_at_ms, group_name
) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const updateSonnet = db.prepare("update model_configs set display_name = ?, tooltip_data = ?, sort_order = ?, updated_at_ms = ? where model_id = ?");

for (const [modelId, display, sort, note] of models) {
  const tooltip = `Claude subscription via the signed-in Desktop session. ${display}. ${note}`;
  const existing = db.prepare("select model_hash from model_configs where model_id = ?").get(modelId);
  if (existing) {
    if (modelId === "claude-sonnet-5-5") {
      updateSonnet.run(display, tooltip, sort, now, modelId);
    }
    continue;
  }
  const hash = modelHash(requestUrl, modelId, flashBefore.api_key, display, flashBefore.openai_endpoint);
  insert.run(
    hash, sort, display, flashBefore.model_type, flashBefore.base_url, flashBefore.use_full_url,
    flashBefore.api_key, tooltip, modelId, null, flashBefore.openai_endpoint,
    flashBefore.openai_extra_params_enabled, flashBefore.openai_extra_params_json,
    flashBefore.custom_headers_enabled, flashBefore.custom_headers_json,
    flashBefore.anthropic_extra_params_enabled, flashBefore.anthropic_extra_params_json,
    null, null, null, null, null, now, now, "Claude",
  );
}

const flashAfter = db.prepare("select * from model_configs where model_id = ?").get("deepseek-v4.1-flash");
const sonnet = db.prepare("select model_hash, display_name, model_id from model_configs where model_id = ?").get("claude-sonnet-5-5");
const rows = db.prepare("select sort_order, model_hash, display_name, model_id from model_configs order by sort_order").all();
const flashSame = JSON.stringify(flashBefore) === JSON.stringify(flashAfter);
console.log(JSON.stringify({
  ok: flashSame && sonnet.model_hash === "5e05e7d490bb1790" && sonnet.display_name === "Sonnet 5.5",
  flashSame,
  sonnetHash: sonnet.model_hash,
  rows,
}, null, 2));
