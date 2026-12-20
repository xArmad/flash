// Point every visible Claude row at the native provider base through the
// existing Claude transport on 8771. The transport remains the Claude child:
// it owns OAuth, account rotation and cache shaping (API-only since §151).
// The native engine owns the request loop and the shared quality layer.
//
// Only the route is changed. The row's window, output limit and effort levels
// are what the Claude model sync stored from Anthropic's own /v1/models
// (owner 2026-12-15: every model gets its real context and efforts), so this
// script never writes them.
//
// No credential is printed. The transport ignores api_key; the row still needs
// a non-empty value, so a local marker is used instead of a subscription token.

import { CLAUDE_NATIVE } from "./claude-models.mjs";

const service = process.env.BYOK_SERVICE_PORT
  ? Number(process.env.BYOK_SERVICE_PORT)
  : await (await import("./engine-port.mjs")).engineServicePort();
const baseUrl = CLAUDE_NATIVE.baseUrl;
const rows = await (await fetch(`http://127.0.0.1:${service}/__byok-api__/api/models`)).json();
const claude = rows.filter((row) => String(row.model_id).startsWith("claude-") && !row.hidden);
let changed = 0;
const updated = [];
for (const row of claude) {
  const desired = {
    ...row,
    type: "anthropic",
    base_url: baseUrl,
    use_full_url: false,
    api_key: CLAUDE_NATIVE.apiKey,
    openai_endpoint: "",
    custom_headers_enabled: true,
    custom_headers: CLAUDE_NATIVE.customHeaders,
    anthropic_extra_params_enabled: false,
    anthropic_extra_params: {},
  };
  if (row.type === desired.type && row.base_url === desired.base_url && row.custom_headers_enabled === true
      && row.custom_headers?.["x-session-affinity"] === "{{SessionId}}") {
    updated.push({ model_id: row.model_id, hash: row.model_hash, changed: false });
    continue;
  }
  const response = await fetch(`http://127.0.0.1:${service}/__byok-api__/api/models/${encodeURIComponent(row.model_hash)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(desired),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Claude row ${row.model_id} failed ${response.status}: ${text.slice(0, 400)}`);
  const result = JSON.parse(text);
  if (result.type !== "anthropic" || result.base_url !== baseUrl || result.custom_headers?.["x-session-affinity"] !== "{{SessionId}}") {
    throw new Error(`Claude row ${row.model_id} did not persist the native route`);
  }
  changed += 1;
  updated.push({ model_id: row.model_id, oldHash: row.model_hash, hash: result.model_hash, changed: true });
}
console.log(JSON.stringify({ changed, rows: updated }, null, 2));
