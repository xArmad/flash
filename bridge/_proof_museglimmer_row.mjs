/**
 * @proof-kind offline
 * Muse-Glimmer local row - real context options and real efforts
 *
 * Owner 2026-12-22: "Put it in flash, do not fake effort levels or context
 * sizes". Drives `bridge/museglimmer-rows.mjs` against a temporary node:sqlite
 * store and a fake `/v1/models` + `/v1/status` shaped like the running
 * Muse-Glimmer Basalt server (read 2026-12-22): context_length 131072,
 * reasoning.supported_efforts ["xhigh","high","medium","low","none"],
 * default_effort "xhigh", elastic_kv_ceiling null (no elastic KV -> no
 * "Dynamic" option). No network, no live store.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const { DatabaseSync } = await import("node:sqlite");
const m = await import("./museglimmer-rows.mjs");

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

const MODELS = {
  object: "list",
  data: [{
    id: "museglimmer-30b-uncensored",
    object: "model",
    meta: { n_ctx: 131072 },
    reasoning: { supported_efforts: ["xhigh", "high", "medium", "low", "none"], default_effort: "xhigh" },
    context_length: 131072,
  }],
};
const STATUS = { context: { native: 131072, max_positions: 131072, elastic_kv_ceiling: null } };

function freshDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-muse-rows-"));
  const db = new DatabaseSync(path.join(dir, "proof.db"));
  db.exec(`create table model_configs (
    model_hash text primary key, sort_order integer, display_name text, model_type text,
    base_url text, use_full_url integer, api_key text, tooltip_data text, model_id text,
    reasoning_effort text, openai_endpoint text, openai_extra_params_enabled integer,
    openai_extra_params_json text, custom_headers_enabled integer, custom_headers_json text,
    anthropic_extra_params_enabled integer, anthropic_extra_params_json text,
    context_window_tokens integer, max_completion_tokens integer, anthropic_max_tokens integer,
    anthropic_thinking_effort text, thinking_budget_tokens integer, created_at_ms integer,
    updated_at_ms integer, group_name text, hidden integer default 0, reasoning_levels_json text,
    context_options_json text)`);
  return { db, dir, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const row = (db) => db.prepare("select * from model_configs where model_id = ?").get(m.MUSE_MODEL_ID);

await check("M1 the Context menu is ascending (16K..128K), has no Dynamic (no elastic KV) and never exceeds the served window", () => {
  const opts = m.contextOptions(131_072);
  assert.deepEqual(opts, [
    { value: "16384", label: "16K" },
    { value: "32768", label: "32K" },
    { value: "65536", label: "64K" },
    { value: "131072", label: "128K" },
  ]);
  assert.ok(!opts.some((o) => o.value === "dynamic"), "Dynamic offered though the server has no elastic KV");
  // the default is the served window (the last entry of the ascending menu), named explicitly
  const doc = JSON.parse(m.contextOptionsDocument(131_072));
  assert.equal(doc.default, "131072");
  assert.deepEqual(doc.options.map((o) => o.value), ["16384", "32768", "65536", "131072"]);
  // a smaller served window offers only smaller caps; never anything above it
  const small = m.contextOptions(32_768);
  assert.deepEqual(small.map((o) => o.value), ["16384", "32768"]);
  assert.equal(JSON.parse(m.contextOptionsDocument(32_768)).default, "32768");
  assert.deepEqual(m.contextOptions(0), []);
  assert.equal(m.contextOptionsDocument(0), null);
});

await check("M2 the server's published facts parse: context, efforts ascending, default", () => {
  const parsed = m.parseMuseModels(MODELS);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entry.context, 131_072);
  assert.deepEqual(parsed.entry.efforts, ["none", "low", "medium", "high", "xhigh"]);
  assert.equal(parsed.entry.defaultEffort, "xhigh");
  assert.equal(m.parseMuseModels({ data: [] }).ok, false, "an unlisted model is not invented");
  assert.equal(m.parseMuseModels({ data: [{ id: "museglimmer-30b-uncensored", reasoning: { supported_efforts: [] }, context_length: 131072 }] }).ok, false, "no efforts is not invented");
});

await check("M3 a fresh store gets one Muse row with the real context options and efforts", () => {
  const { db, done } = freshDb();
  try {
    const entry = m.parseMuseModels(MODELS).entry;
    const r1 = m.reconcileMuseRow(db, { entry, ceiling: null, now: 1000 });
    assert.equal(r1.action, "added");
    const got = row(db);
    assert.equal(got.model_id, "museglimmer-30b-uncensored");
    assert.equal(got.model_type, "openai");
    assert.equal(got.base_url, "http://127.0.0.1:8082/v1");
    assert.equal(got.openai_endpoint, "/v1/chat/completions");
    assert.equal(got.context_window_tokens, 131_072);
    assert.equal(got.group_name, "Local");
    assert.equal(got.sort_order, 18);
    assert.equal(got.hidden, 0);
    assert.deepEqual(JSON.parse(got.reasoning_levels_json), {
      levels: ["none", "low", "medium", "high", "xhigh"],
      default: "xhigh",
    });
    assert.equal(got.reasoning_effort, "xhigh");
    const opts = JSON.parse(got.context_options_json);
    assert.equal(opts.default, "131072");
    assert.deepEqual(opts.options.map((o) => o.value), ["16384", "32768", "65536", "131072"]);
    assert.ok(!opts.options.some((o) => o.value === "dynamic"), "Dynamic in the stored menu");
    assert.match(got.tooltip_data, /no elastic KV/);
    assert.match(got.tooltip_data, /131,072/);
    // stable: a second reconcile with the same facts keeps the row and its hash
    const r2 = m.reconcileMuseRow(db, { entry, ceiling: null, now: 2000 });
    assert.equal(r2.action, "kept");
    assert.equal(r2.hash, r1.hash);
  } finally { done(); }
});

await check("M4 a down server never edits or hides the row; a changed effort list lands in place", () => {
  const { db, done } = freshDb();
  try {
    const entry = m.parseMuseModels(MODELS).entry;
    const added = m.reconcileMuseRow(db, { entry, ceiling: null, now: 1000 });
    const kept = m.reconcileMuseRow(db, { entry: null, now: 2000 });
    assert.equal(kept.action, "kept");
    assert.equal(kept.hash, added.hash);
    assert.equal(row(db).display_name, m.MUSE_DISPLAY);
    const changed = m.reconcileMuseRow(db, {
      entry: { ...entry, efforts: ["high", "low"], defaultEffort: "high" }, ceiling: null, now: 3000,
    });
    assert.equal(changed.action, "updated");
    assert.deepEqual(JSON.parse(row(db).reasoning_levels_json), { levels: ["low", "high"], default: "high" });
    assert.equal(row(db).reasoning_effort, "high");
    // a server relaunched at a smaller context rewrites the row's window and caps
    const smaller = m.reconcileMuseRow(db, { entry: { ...entry, context: 32_768 }, ceiling: null, now: 4000 });
    assert.equal(smaller.action, "updated");
    assert.equal(row(db).context_window_tokens, 32_768);
    const smallDoc = JSON.parse(row(db).context_options_json);
    assert.equal(smallDoc.default, "32768");
    assert.deepEqual(smallDoc.options.map((o) => o.value), ["16384", "32768"]);
  } finally { done(); }
});

await check("M5 the sync entry point goes through the fake server and store", async () => {
  const { dir, done } = freshDb();
  const dbPath = path.join(dir, "proof.db");
  try {
    const fakeFetch = async (url) => {
      if (String(url).endsWith("/v1/models")) return { ok: true, status: 200, json: async () => MODELS };
      if (String(url).endsWith("/v1/status")) return { ok: true, status: 200, json: async () => STATUS };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const result = await m.syncMuseRow({ dbPath, fetchImpl: fakeFetch, log: () => {} });
    assert.equal(result.ok, true);
    assert.equal(result.action, "added");
    assert.equal(result.ceiling, null, "no elastic ceiling on this server");
    const db = new DatabaseSync(dbPath);
    try { assert.equal(row(db).context_window_tokens, 131_072); } finally { db.close(); }
    const down = await m.syncMuseRow({ dbPath, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, log: () => {} });
    assert.equal(down.action, "kept");
    const db2 = new DatabaseSync(dbPath);
    try { assert.equal(row(db2).display_name, m.MUSE_DISPLAY); } finally { db2.close(); }
  } finally { done(); }
});

console.log(`${passed} passed`);
