// Point the visible DeepSeek row at OpenCode Go directly and clear the Pi
// session header. The native engine then uses the direct Chat provider and its
// tested context/dedupe + tool-result shaping. Claude rows are not touched.
//
// The Go key is read from the same auth file the rest of Flash uses and is
// never printed. Run against the live service port after the engine swap.

import { readFileSync } from "node:fs";
import path from "node:path";

const service = Number(process.env.BYOK_SERVICE_PORT || 55613);
const authFile = process.env.FLASH_OAUTH_AUTH
  || path.join(process.env.USERPROFILE || "", ".pi", "agent", "auth.json");
const goBase = "https://opencode.ai/inference/go/openai/v1";
const modelId = "deepseek-v4.1-flash";

const auth = JSON.parse(readFileSync(authFile, "utf8"));
const key = auth?.["opencode-go"]?.key;
if (!key) throw new Error(`no opencode-go key in ${authFile}`);

const models = await (await fetch(`http://127.0.0.1:${service}/__byok-api__/api/models`)).json();
const row = models.find((model) => model.model_id === modelId && !model.hidden);
if (!row) throw new Error(`no visible ${modelId} row on port ${service}`);
if (row.base_url === goBase && row.custom_headers_enabled === false) {
  console.log(JSON.stringify({ changed: false, hash: row.model_hash, base_url: row.base_url }));
  process.exit(0);
}

const body = {
  sort_order: row.sort_order,
  display_name: row.display_name,
  group_name: "OpenCode",
  hidden: false,
  type: row.type,
  base_url: goBase,
  use_full_url: false,
  api_key: key,
  tooltip_data: row.tooltip_data,
  model_id: modelId,
  reasoning_effort: row.reasoning_effort,
  openai_endpoint: "/v1/chat/completions",
  openai_extra_params_enabled: row.openai_extra_params_enabled,
  openai_extra_params: row.openai_extra_params || {},
  custom_headers_enabled: false,
  custom_headers: {},
  anthropic_extra_params_enabled: false,
  anthropic_extra_params: {},
  context_window_tokens: row.context_window_tokens,
  max_completion_tokens: row.max_completion_tokens,
  anthropic_max_tokens: null,
  anthropic_thinking_effort: null,
  thinking_budget_tokens: null,
};
const response = await fetch(`http://127.0.0.1:${service}/__byok-api__/api/models/${encodeURIComponent(row.model_hash)}`, {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const text = await response.text();
if (!response.ok) throw new Error(`model update failed ${response.status}: ${text.slice(0, 500)}`);
const updated = JSON.parse(text);
if (updated.base_url !== goBase || updated.custom_headers_enabled !== false || updated.api_key !== key) {
  throw new Error("model update did not persist the direct Go route");
}
console.log(JSON.stringify({
  changed: true,
  oldHash: row.model_hash,
  hash: updated.model_hash,
  display_name: updated.display_name,
  base_url: updated.base_url,
  custom_headers_enabled: updated.custom_headers_enabled,
}));