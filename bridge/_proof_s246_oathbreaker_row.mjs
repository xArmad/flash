/**
 * @proof-kind offline
 * #246 - the Oathbreaker abliterated DeepSeek row
 *
 * Owner 2026-12-15: add Oathbreaker's DeepSeek V4.1 Flash 1214 Abliterated and
 * name it so chats and agents can tell it from the OpenCode DeepSeek V4.1
 * Flash 1214. Drives `bridge/oathbreaker-rows.mjs` against a temporary
 * node:sqlite store and a fake `/v1/models` answer shaped like the real one
 * (read 2026-12-15): no network, no live store.
 *
 * Red on the parent commit: the module does not exist, so the import fails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { DatabaseSync } = await import("node:sqlite");
const ob = await import("./oathbreaker-rows.mjs");

let passed = 0;
const check = async (name, run) => {
  try {
    await run();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.log(`FAIL ${name} - ${error?.message || error}`);
    process.exitCode = 1;
  }
};

// Built at run time so no credential-shaped literal sits in the source.
const KEY = ["ob", "sk", "proof", "a"].join("_");
const KEY2 = ["ob", "sk", "proof", "b"].join("_");
const REAL_NAME = "Oathbreaker DeepSeek — V4.1 Flash 1214 Abliterated";
const answered = (entry) => ({ ok: true, entry, why: "" });
const realEntry = { name: REAL_NAME, context: 524_288, output: 32_768 };

function freshDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-ob-rows-"));
  const db = new DatabaseSync(path.join(dir, "proof.db"));
  db.exec(`create table model_configs (
    model_hash text primary key, sort_order integer, display_name text, model_type text,
    base_url text, use_full_url integer, api_key text, tooltip_data text, model_id text,
    reasoning_effort text, openai_endpoint text, openai_extra_params_enabled integer,
    openai_extra_params_json text, custom_headers_enabled integer, custom_headers_json text,
    anthropic_extra_params_enabled integer, anthropic_extra_params_json text,
    context_window_tokens integer, max_completion_tokens integer, anthropic_max_tokens integer,
    anthropic_thinking_effort text, thinking_budget_tokens integer, created_at_ms integer,
    updated_at_ms integer, group_name text, hidden integer default 0, reasoning_levels_json text)`);
  // The OpenCode row the owner already has, with the same checkpoint name.
  db.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url, use_full_url,
    api_key, tooltip_data, model_id, openai_endpoint, context_window_tokens, max_completion_tokens, created_at_ms,
    updated_at_ms, group_name, hidden) values ('go000000000000aa', 0, 'DeepSeek V4.1 Flash 1214', 'openai',
    'https://opencode.ai/inference/go/openai/v1', 0, 'go-key-xxxxxxxx', 'x', 'deepseek-v4.1-flash',
    '/v1/chat/completions', 1000000, 65536, 0, 0, 'OpenCode', 0)`).run();
  return { db, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const obRows = (db) => db.prepare("select * from model_configs where model_id = ?").all(ob.OB_MODEL_ID);

await check("O1 the label says Abliterated and drops the provider prefix", () => {
  assert.equal(ob.oathbreakerLabel(REAL_NAME), "DeepSeek V4.1 Flash 1214 Abliterated");
  assert.equal(ob.oathbreakerLabel("Oathbreaker DeepSeek — V4.1 Flash 1214"), "DeepSeek V4.1 Flash 1214 Abliterated",
    "a provider rename that drops the word must not make the two DeepSeeks look alike");
  assert.equal(ob.oathbreakerLabel(""), "DeepSeek V4.1 Flash 1214 Abliterated");
});

await check("O2 one visible row on oathbreaker.ai with the provider's own limits, pinned to the -1214 id", () => {
  const { db, done } = freshDb();
  try {
    const out = ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    assert.equal(out.action, "added");
    const rows = obRows(db);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.model_id, "oathbreaker-deepseek-v4.1-flash-1214", "only the -1214 id is the free promo and never fails over to 1017");
    assert.equal(row.base_url, "https://oathbreaker.ai/v1");
    assert.equal(row.openai_endpoint, "/v1/chat/completions");
    assert.equal(row.model_type, "openai");
    assert.equal(row.api_key, KEY);
    assert.equal(row.hidden, 0);
    assert.equal(row.context_window_tokens, 524_288);
    assert.equal(row.max_completion_tokens, 32_768);
    assert.equal(row.group_name, "Oathbreaker");
    assert.equal(row.reasoning_effort, null, "the picker's effort is sent per request; no row default that could send 'off'");
  } finally { done(); }
});

await check("O3 the picker can tell the two DeepSeek 1214 rows apart", () => {
  const { db, done } = freshDb();
  try {
    ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    const names = db.prepare("select display_name from model_configs where hidden = 0 and display_name like '%1214%'").all().map((r) => r.display_name);
    assert.equal(names.length, 2);
    assert.equal(new Set(names).size, 2, `two visible rows share a name: ${names}`);
    assert.ok(names.includes("DeepSeek V4.1 Flash 1214 Abliterated"));
    const tip = obRows(db)[0].tooltip_data;
    assert.match(tip, /abliterated/i);
    assert.match(tip, /not the OpenCode one/);
  } finally { done(); }
});

await check("O4 a second reconcile writes nothing and the hash never changes", () => {
  const { db, done } = freshDb();
  try {
    const first = ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    const again = ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    assert.equal(again.action, "kept");
    assert.equal(again.hash, first.hash);
    assert.equal(obRows(db).length, 1);
  } finally { done(); }
});

await check("O5 a provider rename or a new key updates the row in place (an open chat keeps its hash)", () => {
  const { db, done } = freshDb();
  try {
    const first = ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    const renamed = ob.reconcileOathbreakerRow(db, { key: KEY2, catalog: answered({ ...realEntry, name: "Oathbreaker DeepSeek — V4.1 Flash 1214 Abliterated v2" }) });
    assert.equal(renamed.action, "updated");
    assert.equal(renamed.hash, first.hash);
    const row = obRows(db)[0];
    assert.equal(row.display_name, "DeepSeek V4.1 Flash 1214 Abliterated v2");
    assert.equal(row.api_key, KEY2);
    assert.equal(obRows(db).length, 1);
  } finally { done(); }
});

await check("O6 an unreachable catalogue never renames; without any key no row appears", () => {
  const { db, done } = freshDb();
  try {
    assert.equal(ob.reconcileOathbreakerRow(db, { key: "", catalog: answered(realEntry) }).action, "none");
    assert.equal(obRows(db).length, 0);
    ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    const blip = ob.reconcileOathbreakerRow(db, { catalog: { ok: false, entry: null, why: "down" } });
    assert.equal(blip.action, "kept");
    assert.equal(obRows(db)[0].display_name, "DeepSeek V4.1 Flash 1214 Abliterated");
  } finally { done(); }
});

await check("O7 a catalogue that stopped listing the model hides the row, never deletes it", () => {
  const { db, done } = freshDb();
  try {
    const first = ob.reconcileOathbreakerRow(db, { key: KEY, catalog: answered(realEntry) });
    const gone = ob.reconcileOathbreakerRow(db, { catalog: answered(null) });
    assert.equal(gone.action, "hidden");
    const rows = obRows(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hidden, 1);
    assert.equal(rows[0].model_hash, first.hash);
    const back = ob.reconcileOathbreakerRow(db, { catalog: answered(realEntry) });
    assert.equal(back.action, "updated");
    assert.equal(obRows(db)[0].hidden, 0);
  } finally { done(); }
});

await check("O8 the catalogue reader parses the real /v1/models shape and never sends the key elsewhere", async () => {
  let seenUrl = ""; let seenAuth = "";
  const fetchImpl = async (url, init) => {
    seenUrl = String(url); seenAuth = init?.headers?.authorization || "";
    return { ok: true, status: 200, json: async () => ({ object: "list", data: [
      { id: "oathbreaker-deepseek-v4.1-flash", name: "Oathbreaker DeepSeek — V4.1 Flash Abliterated", context_window: 524288, max_output_tokens: 32768 },
      { id: "oathbreaker-deepseek-v4.1-flash-1214", name: REAL_NAME, context_window: 524288, context_length: 262144, max_output_tokens: 32768 },
    ] }) };
  };
  const got = await ob.fetchOathbreakerEntry({ key: KEY, fetchImpl });
  assert.equal(seenUrl, "https://oathbreaker.ai/v1/models");
  assert.equal(seenAuth, `Bearer ${KEY}`);
  assert.deepEqual(got, { ok: true, entry: { name: REAL_NAME, context: 524288, output: 32768 }, why: "" });
  const missing = await ob.fetchOathbreakerEntry({ key: KEY, fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }) });
  assert.equal(missing.ok, true);
  assert.equal(missing.entry, null);
  const down = await ob.fetchOathbreakerEntry({ key: KEY, fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(down.ok, false);
});

await check("O9 no Oathbreaker key is in the repository's source", () => {
  for (const file of ["oathbreaker-rows.mjs", "provider-host.mjs"]) {
    const text = readFileSync(path.join(here, file), "utf8");
    assert.ok(!/ob_sk_[A-Za-z0-9_-]{20,}/.test(text), `${file} contains an ob_sk_ key`);
  }
});

if (!process.exitCode) console.log(`all ${passed} checks passed`);
