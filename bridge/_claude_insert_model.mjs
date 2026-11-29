import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("C:\\Users\\armad\\.cursor-byok-v3\\cursor-byok.db");
const flash = db.prepare("select * from model_configs where model_id = ?").get("deepseek-v4.1-flash");
if (!flash) {
  console.log(JSON.stringify({ ok: false, reason: "no-flash-row" }));
  process.exit(1);
}

function modelHash(url, modelId, apiKey, display, endpoint) {
  return createHash("sha256").update([url, modelId, apiKey, display, endpoint].join("\n")).digest().subarray(0, 8).toString("hex");
}

const requestUrl = "http://127.0.0.1:8766/v1/chat/completions";
const flashHash = modelHash(requestUrl, flash.model_id, flash.api_key, flash.display_name, flash.openai_endpoint);
if (flashHash !== flash.model_hash) {
  console.log(JSON.stringify({ ok: false, reason: "hash-formula", flashHash, expected: flash.model_hash }));
  process.exit(2);
}

const display = "Claude";
const modelId = "claude-sonnet-5-5";
const hash = modelHash(requestUrl, modelId, flash.api_key, display, flash.openai_endpoint);
const existing = db.prepare("select model_id from model_configs where model_id = ?").get(modelId);
if (!existing) {
  const now = Date.now();
  db.prepare(`insert into model_configs (
    model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data,
    model_id, reasoning_effort, openai_endpoint, openai_extra_params_enabled, openai_extra_params_json,
    custom_headers_enabled, custom_headers_json, anthropic_extra_params_enabled, anthropic_extra_params_json,
    context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort,
    thinking_budget_tokens, created_at_ms, updated_at_ms, group_name
  ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    hash,
    1,
    display,
    flash.model_type,
    flash.base_url,
    flash.use_full_url,
    flash.api_key,
    "Claude subscription via the signed-in Desktop session, Sonnet 5.5, effort medium",
    modelId,
    null,
    flash.openai_endpoint,
    flash.openai_extra_params_enabled,
    flash.openai_extra_params_json,
    flash.custom_headers_enabled,
    flash.custom_headers_json,
    flash.anthropic_extra_params_enabled,
    flash.anthropic_extra_params_json,
    null,
    null,
    null,
    null,
    null,
    now,
    now,
    "Claude",
  );
}
const rows = db.prepare("select model_hash, display_name, model_id, group_name, base_url, model_type from model_configs order by sort_order").all();
console.log(JSON.stringify({ ok: true, hashMatchesFlashFormula: true, rows }, null, 2));
