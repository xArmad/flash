/**
 * @proof-kind offline
 * The Claude model list has ONE source (Anthropic /v1/models) and two
 * copies follow it: the byok picker rows and the panel snapshot.
 *
 * Owner: "the new model fable 5.2 isn't in our list, why are u not updating so
 * we dont miss stuff like this".
 *
 * Fake /v1/models on a free port; a temp byok store with the live
 * `model_configs` DDL. Red on the old world: the hand
 * inserter (_claude_insert_models.mjs) has a fixed list, so a new id Anthropic
 * serves never appears (M1 fails without the sync).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CLAUDE_NATIVE, byokModelHash, factsFor, fetchClaudeModels, pickerLabel, sortForPicker, syncByokRows, writeSnapshot, readSnapshot } from "./claude-models.mjs";

const results = [];
// sequential: the async cases share the fake server's "last request" record
const check = async (name, fn) => {
  try { await fn(); results.push(true); console.log(`PASS ${name}`); } catch (error) { results.push(false); console.log(`FAIL ${name}: ${error.message}`); }
};

const DDL = `CREATE TABLE model_configs (
 model_hash TEXT PRIMARY KEY, sort_order INTEGER NOT NULL DEFAULT 0, display_name TEXT NOT NULL,
 model_type TEXT NOT NULL CHECK(model_type IN ('openai', 'anthropic')), base_url TEXT NOT NULL,
 use_full_url INTEGER NOT NULL DEFAULT 0 CHECK(use_full_url IN (0, 1)), api_key TEXT NOT NULL, tooltip_data TEXT NOT NULL,
 model_id TEXT NOT NULL, reasoning_effort TEXT, openai_endpoint TEXT NOT NULL DEFAULT '',
 openai_extra_params_enabled INTEGER NOT NULL DEFAULT 0 CHECK(openai_extra_params_enabled IN (0, 1)), openai_extra_params_json TEXT NOT NULL DEFAULT '{}',
 custom_headers_enabled INTEGER NOT NULL DEFAULT 0 CHECK(custom_headers_enabled IN (0, 1)), custom_headers_json TEXT NOT NULL DEFAULT '{}',
 anthropic_extra_params_enabled INTEGER NOT NULL DEFAULT 0 CHECK(anthropic_extra_params_enabled IN (0, 1)), anthropic_extra_params_json TEXT NOT NULL DEFAULT '{}',
 context_window_tokens INTEGER, max_completion_tokens INTEGER, anthropic_max_tokens INTEGER, anthropic_thinking_effort TEXT, thinking_budget_tokens INTEGER,
 created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, group_name TEXT, hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0, 1)), reasoning_levels_json TEXT)`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s86-models-"));
const dbFile = path.join(tmp, "cursor-byok.db");
const db = new DatabaseSync(dbFile);
db.exec(DDL);
const flashKey = "sk-flash-row-key";
const base = "http://127.0.0.1:8766";
const endpoint = "/v1/chat/completions";
db.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data, model_id, openai_endpoint, custom_headers_enabled, custom_headers_json, created_at_ms, updated_at_ms, group_name)
  values (?, 0, 'Legacy Flash', 'openai', ?, 0, ?, 'flash', 'deepseek-v4.1-flash', ?, 1, '{"x-reversecursor-session":"{{SessionId}}"}', 1, 1, 'Legacy')`).run("flashhash", base, flashKey, endpoint);
// an old-world Claude row the way _claude_insert_models.mjs wrote it (hash = server formula)
const oldHash = byokModelHash({ requestUrl: `${base}${endpoint}`, modelId: "claude-fable-5-1", apiKey: flashKey, displayName: "Fable 5.1", endpoint });
db.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data, model_id, openai_endpoint, custom_headers_enabled, custom_headers_json, created_at_ms, updated_at_ms, group_name)
  values (?, 4, 'Fable 5.1', 'openai', ?, 0, ?, 'old', 'claude-fable-5-1', ?, 1, '{"x-reversecursor-session":"{{SessionId}}"}', 1, 1, 'Claude')`).run(oldHash, base, flashKey, endpoint);
// a retired id Anthropic no longer lists
db.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data, model_id, openai_endpoint, created_at_ms, updated_at_ms, group_name)
  values ('retiredhash', 9, 'Opus 3', 'openai', ?, 0, ?, 'old', 'claude-opus-3', ?, 1, 1, 'Claude')`).run(base, flashKey, endpoint);

// fake Anthropic /v1/models
const live = { data: [
  { id: "claude-fable-5-2", display_name: "Claude Fable 5.2", created_at: "2026-11-05T00:00:00Z", type: "model" },
  { id: "claude-fable-5-1", display_name: "Claude Fable 5.1", created_at: "2026-09-01T00:00:00Z", type: "model" },
  { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", created_at: "2026-10-07T00:00:00Z", type: "model" },
  { id: "not-a-claude", display_name: "Other", created_at: "2026-01-01T00:00:00Z", type: "model" },
] };
let seenHeaders = null;
const server = http.createServer((req, res) => {
  seenHeaders = req.headers;
  if (req.url.startsWith("/v1/models")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(live)); return; }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
process.env.FLASH_ANTHROPIC_BASE = `http://127.0.0.1:${port}`;
// the module read MODELS_URL at import; re-import under the env
const fresh = await import(`./claude-models.mjs?base=${port}`);

await check("F1 /v1/models is read with the Console key header, non-claude ids are dropped, display names kept", async () => {
  const r = await fresh.fetchClaudeModels({ apiKey: "sk-ant-test" });
  assert.equal(r.ok, true);
  assert.equal(seenHeaders["x-api-key"], "sk-ant-test");
  assert.deepEqual(r.models.map((m) => m.id).sort(), ["claude-fable-5-1", "claude-fable-5-2", "claude-haiku-5-5"]);
  assert.equal(r.models.find((m) => m.id === "claude-fable-5-2").displayName, "Claude Fable 5.2");
});
await check("F2 the OAuth token goes as Bearer with the oauth beta; no credential is an explicit error", async () => {
  const r = await fresh.fetchClaudeModels({ oauth: "sk-ant-oat-x" });
  assert.equal(r.ok, true);
  assert.equal(seenHeaders.authorization, "Bearer sk-ant-oat-x");
  assert.match(String(seenHeaders["anthropic-beta"]), /oauth-2025-04-20/);
  const none = await fresh.fetchClaudeModels({});
  assert.equal(none.ok, false);
});
await check("S1 picker order: strongest family first (fable, opus, sonnet, haiku), newest version first inside a family", () => {
  const order = sortForPicker([{ id: "claude-haiku-5-5" }, { id: "claude-fable-5-1" }, { id: "claude-fable-5-2" }, { id: "claude-opus-5-5" }, { id: "claude-opus-4-7" }]).map((m) => m.id);
  assert.deepEqual(order, ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-4-7", "claude-haiku-5-5"]);
});
await check("S2 picker labels drop the 'Claude ' prefix; a missing display name is derived from the id", () => {
  assert.equal(pickerLabel("Claude Fable 5.2", "claude-fable-5-2"), "Fable 5.2");
  assert.equal(pickerLabel("", "claude-opus-5-5"), "Opus 5.5");
});
await check("S3 family facts: fable-5-2 is 1M/128K at $8/$40; an unknown family gets conservative limits and no price", () => {
  const f = factsFor("claude-fable-5-2");
  assert.equal(f.contextWindow, 1_000_000); assert.equal(f.maxTokens, 128_000); assert.equal(f.cost.input, 8); assert.equal(f.cost.output, 40);
  assert.equal(factsFor("claude-opus-4-6").effort, "high", "Opus 4.6 does not accept xhigh");
  assert.equal(factsFor("claude-opus-4-7").effort, "xhigh");
  const u = factsFor("claude-zeta-9");
  assert.equal(u.cost, null); assert.equal(u.contextWindow, 200_000);
});
await check("H1 byokModelHash equals the server formula (sha256 of url\\nid\\nkey\\nname\\nendpoint, 8 bytes)", () => {
  const expect = createHash("sha256").update([`${base}${endpoint}`, "claude-fable-5-2", flashKey, "Fable 5.2", endpoint].join("\n")).digest().subarray(0, 8).toString("hex");
  assert.equal(byokModelHash({ requestUrl: `${base}${endpoint}`, modelId: "claude-fable-5-2", apiKey: flashKey, displayName: "Fable 5.2", endpoint }), expect);
});

const listed = await fresh.fetchClaudeModels({ apiKey: "k" });
await check("M1 the picker gains every live id it lacked on the native transport, with the server hash", () => {
  const r = syncByokRows(db, listed.models, { now: 5 });
  assert.deepEqual(r.added.sort(), ["claude-fable-5-2", "claude-haiku-5-5"]);
  const row = db.prepare("select * from model_configs where model_id = 'claude-fable-5-2'").get();
  assert.equal(row.display_name, "Fable 5.2");
  assert.equal(row.model_type, "anthropic");
  assert.equal(row.base_url, CLAUDE_NATIVE.baseUrl);
  assert.equal(row.use_full_url, 0);
  assert.equal(row.api_key, CLAUDE_NATIVE.apiKey);
  assert.equal(row.openai_endpoint, "");
  assert.equal(row.custom_headers_enabled, 1);
  assert.equal(row.custom_headers_json, JSON.stringify(CLAUDE_NATIVE.customHeaders));
  assert.equal(row.group_name, "Claude");
  assert.equal(row.hidden, 0);
  assert.equal(row.model_hash, byokModelHash({ requestUrl: CLAUDE_NATIVE.requestUrl, modelId: "claude-fable-5-2", apiKey: CLAUDE_NATIVE.apiKey, displayName: "Fable 5.2", endpoint: "", modelType: "anthropic" }));
});
await check("M2 a retired id is hidden, not deleted; the kept row keeps its hash and moves to the live order; a second sync changes nothing", () => {
  const retired = db.prepare("select hidden from model_configs where model_id = 'claude-opus-3'").get();
  assert.equal(retired.hidden, 1);
  const kept = db.prepare("select model_hash, sort_order, hidden from model_configs where model_id = 'claude-fable-5-1'").get();
  assert.equal(kept.model_hash, oldHash);
  assert.equal(kept.hidden, 0);
  assert.equal(kept.sort_order, 2); // fable-5-2 first, then fable-5-1
  const again = syncByokRows(db, listed.models, { now: 6 });
  assert.deepEqual(again.added, []); assert.deepEqual(again.hidden, []);
  assert.equal(db.prepare("select count(*) n from model_configs where model_id like 'claude-%'").get().n, 4);
});
await check("M3 a direct-Go DeepSeek row cannot pull new Claude rows off the native transport", () => {
  db.prepare("update model_configs set base_url = ?, api_key = ? where model_id = 'deepseek-v4.1-flash'").run(
    "https://opencode.ai/inference/go/openai/v1", "go-key",
  );
  const live = [...listed.models, { id: "claude-haiku-4-5", displayName: "Claude Haiku 4.5" }];
  assert.ok(syncByokRows(db, live, { now: 7 }).added.includes("claude-haiku-4-5"));
  const row = db.prepare("select * from model_configs where model_id = 'claude-haiku-4-5'").get();
  assert.equal(row.model_type, "anthropic");
  assert.equal(row.base_url, CLAUDE_NATIVE.baseUrl, "the Claude row must use the native base URL");
  assert.equal(row.api_key, CLAUDE_NATIVE.apiKey, "the Claude row must not inherit the Go or legacy key");
  assert.equal(row.custom_headers_json, JSON.stringify(CLAUDE_NATIVE.customHeaders));
});
await check("M4 new rows from multiple 200K families take their own facts and native hash", () => {
  // Anthropic's /v1/models for these two (2026-12-15): 200K in, 64K out;
  // Haiku 4.5 publishes no effort, Opus 4.5 publishes low|medium|high.
  const newRows = [
    { id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5", label: "Haiku 4.5", levels: null, effort: null },
    { id: "claude-opus-4-5-20251101", displayName: "Claude Opus 4.5", label: "Opus 4.5", levels: ["low", "medium", "high"], effort: "medium" },
  ];
  const live = [...listed.models, ...newRows.map(({ id, displayName, levels }) => ({ id, displayName, contextWindow: 200000, maxTokens: 64000, levels }))];
  const added = syncByokRows(db, live, { now: 8 }).added;
  for (const { id, label, levels, effort } of newRows) {
    assert.ok(added.includes(id), `${id} was not added`);
    const row = db.prepare("select * from model_configs where model_id = ?").get(id);
    assert.equal(row.model_type, "anthropic");
    assert.equal(row.base_url, CLAUDE_NATIVE.baseUrl);
    assert.equal(row.custom_headers_json, JSON.stringify(CLAUDE_NATIVE.customHeaders));
    assert.equal(row.context_window_tokens, 200000, `${label} must not inherit Fable's 1M window`);
    assert.equal(row.max_completion_tokens, 64000, `${label} must not inherit Fable's 128K ceiling`);
    assert.equal(row.anthropic_max_tokens, 64000, `${label} Anthropic ceiling`);
    assert.equal(row.anthropic_thinking_effort, effort, `${label} sends only a level it publishes`);
    assert.deepEqual(row.reasoning_levels_json ? JSON.parse(row.reasoning_levels_json).levels : null, levels);
    const nativeHash = createHash("sha256")
      .update([CLAUDE_NATIVE.requestUrl, id, CLAUDE_NATIVE.apiKey, label].join("\n"))
      .digest().subarray(0, 8).toString("hex");
    assert.equal(row.model_hash, nativeHash, `${label} native hash must omit the empty OpenAI endpoint`);
  }
});
await check("M6 an existing row is repaired to its facts without changing its hash or transport", () => {
  const live = [...listed.models,
    { id: "claude-haiku-4-5-20251001", displayName: "Claude Haiku 4.5", contextWindow: 200000, maxTokens: 64000, levels: null },
    { id: "claude-opus-4-5-20251101", displayName: "Claude Opus 4.5", contextWindow: 200000, maxTokens: 64000, levels: ["low", "medium", "high"] }];
  const before = db.prepare("select model_hash, base_url from model_configs where model_id = 'claude-haiku-4-5-20251001'").get();
  db.prepare("update model_configs set context_window_tokens = 1000000, max_completion_tokens = 128000, anthropic_max_tokens = 128000, anthropic_thinking_effort = 'low', updated_at_ms = 0 where model_id = 'claude-haiku-4-5-20251001'").run();
  const r = syncByokRows(db, live, { now: 10 });
  assert.ok(r.repaired.includes("claude-haiku-4-5-20251001"), `repaired: ${r.repaired.join(",")}`);
  const row = db.prepare("select model_hash, base_url, context_window_tokens, max_completion_tokens, anthropic_max_tokens, anthropic_thinking_effort from model_configs where model_id = 'claude-haiku-4-5-20251001'").get();
  assert.equal(row.model_hash, before.model_hash, "repair must keep the row hash");
  assert.equal(row.base_url, before.base_url, "repair must keep the row transport");
  assert.equal(row.context_window_tokens, 200000);
  assert.equal(row.max_completion_tokens, 64000);
  assert.equal(row.anthropic_max_tokens, 64000);
  assert.equal(row.anthropic_thinking_effort, null, "Haiku 4.5 publishes no effort, so none is sent");
  const again = syncByokRows(db, live, { now: 11 });
  assert.equal(again.repaired.includes("claude-haiku-4-5-20251001"), false, "a repaired row is not rewritten");
});
await check("M5 a legacy local-only store cannot produce a Claude row on a local slot", () => {
  assert.ok(!CLAUDE_NATIVE.baseUrl.includes(":8766"), "the native transport points at the legacy slot");
  assert.ok(!CLAUDE_NATIVE.requestUrl.includes(":8766"), "the native request URL points at the legacy slot");
  assert.equal(CLAUDE_NATIVE.customHeaders["x-reversecursor-session"], undefined, "the native transport carries the legacy session header");
  const freshDb = new DatabaseSync(":memory:");
  freshDb.exec(DDL);
  freshDb.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url, use_full_url, api_key, tooltip_data, model_id, openai_endpoint, custom_headers_enabled, custom_headers_json, created_at_ms, updated_at_ms, group_name)
    values ('flashhash', 0, 'Legacy Flash', 'openai', ?, 0, ?, 'flash', 'deepseek-v4.1-flash', ?, 1, '{"x-reversecursor-session":"{{SessionId}}"}', 1, 1, 'Legacy')`).run(base, flashKey, endpoint);
  const result = syncByokRows(freshDb, listed.models, { now: 9 });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.added.sort(), listed.models.map((model) => model.id).sort());
  const newRows = freshDb.prepare("select * from model_configs where model_id like 'claude-%'").all();
  assert.equal(newRows.length, listed.models.length);
  for (const row of newRows) {
    assert.equal(row.model_type, "anthropic", `${row.model_id} must use a native provider`);
    assert.equal(row.base_url, CLAUDE_NATIVE.baseUrl, `${row.model_id} must use the native transport`);
    assert.equal(row.api_key, CLAUDE_NATIVE.apiKey, `${row.model_id} must use the native key`);
    assert.equal(row.custom_headers_json, JSON.stringify(CLAUDE_NATIVE.customHeaders), `${row.model_id} must use the native session header`);
    assert.ok(!String(row.custom_headers_json).includes("x-reversecursor-session"), `${row.model_id} routes through a local slot`);
  }
  freshDb.close();
});
await check("N1 the snapshot carries the sorted list with facts and the sync result; it reads back", () => {
  const file = path.join(tmp, "claude-models.json");
  const doc = writeSnapshot(file, { models: listed.models, source: "oauth", status: 200, error: "", synced: { byok: { added: ["x"] } } });
  assert.equal(doc.models[0].id, "claude-fable-5-2");
  assert.equal(doc.models[0].cost.input, 8);
  assert.equal(readSnapshot(file).source, "oauth");
  assert.equal(readSnapshot(path.join(tmp, "missing.json")), null);
});

await check("M7 an Anthropic rename reaches the existing row in place; the hash stays; an empty name renames nothing", () => {
  // Owner 2026-12-14: names follow the provider. Before this, syncByokRows
  // only added and hid rows, so a renamed model kept its old label forever.
  const before = db.prepare("select model_hash, display_name from model_configs where model_id = 'claude-haiku-5-5'").get();
  assert.equal(before.display_name, "Haiku 5.5");
  const live = listed.models.map((m) => (m.id === "claude-haiku-5-5" ? { ...m, displayName: "Claude Haiku 5.5 (1214)" } : m));
  const r = syncByokRows(db, live, { now: 12 });
  assert.deepEqual(r.renamed, ["claude-haiku-5-5"]);
  const after = db.prepare("select model_hash, display_name, tooltip_data from model_configs where model_id = 'claude-haiku-5-5'").get();
  assert.equal(after.display_name, "Haiku 5.5 (1214)");
  assert.ok(after.tooltip_data.includes("Haiku 5.5 (1214)"), after.tooltip_data);
  assert.equal(after.model_hash, before.model_hash, "rename keeps the hash");
  assert.deepEqual(syncByokRows(db, live, { now: 13 }).renamed, [], "a second sync is a no-op");
  const blank = live.map((m) => (m.id === "claude-haiku-5-5" ? { ...m, displayName: "" } : m));
  assert.deepEqual(syncByokRows(db, blank, { now: 14 }).renamed, [], "no display name from Anthropic: keep the label");
});

await check("M8 an empty list from Anthropic is a failed read, so no Claude model leaves the picker", async () => {
  for (const body of [{ data: [] }, {}, null]) {
    const r = await fetchClaudeModels({ apiKey: "k" }, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }) });
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.ok(r.error);
  }
});

await new Promise((r) => setTimeout(r, 50));
db.close();
server.close();
console.log(`§86 claude models: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
