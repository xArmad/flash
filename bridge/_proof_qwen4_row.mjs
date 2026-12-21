/**
 * @proof-kind offline
 * Qwen4 local row - real context options (Dynamic + real caps) and real efforts
 *
 * Owner 2026-12-21: "add it to flash and do not lie about its context window or
 * efforts so put the real options there, and for the dynamic context mode, just
 * name it dynamic inside of the context window options and then put real
 * context windows as options in case i want to put a cap on it instead of
 * making it dynamic".
 *
 * Drives `bridge/qwen4-rows.mjs` against a temporary node:sqlite store and a
 * fake `/v1/models` + `/v1/status` shaped like the running Basalt server
 * (read 2026-12-21): context_length 1048576, reasoning.supported_efforts
 * ["xhigh","high","low","none"], default_effort "xhigh", elastic_kv_ceiling
 * 601088. No network, no live store.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { DatabaseSync } = await import("node:sqlite");
const q = await import("./qwen4-rows.mjs");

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
    id: "qwen4-35b-a3b-uncensored",
    object: "model",
    meta: { n_ctx: 1048576 },
    reasoning: { supported_efforts: ["xhigh", "high", "low", "none"], default_effort: "xhigh" },
    context_length: 1048576,
  }],
};
const STATUS = { context: { native: 1048576, max_positions: 1048576, elastic_kv_ceiling: 601088 } };

function freshDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-qwen4-rows-"));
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
const row = (db) => db.prepare("select * from model_configs where model_id = ?").get(q.QWEN4_MODEL_ID);

await check("Q1 the Context menu is Dynamic first, then the real caps, smallest first", () => {
  const opts = q.contextOptions(1_048_576);
  assert.deepEqual(opts[0], { value: "dynamic", label: "Dynamic" });
  assert.deepEqual(opts.slice(1), [
    { value: "65536", label: "64K" },
    { value: "131072", label: "128K" },
    { value: "262144", label: "256K" },
    { value: "524288", label: "512K" },
    { value: "1048576", label: "1M" },
  ]);
  // never above the provider's native window
  const small = q.contextOptions(131_072);
  assert.deepEqual(small.map((o) => o.value), ["dynamic", "65536", "131072"]);
});

await check("Q2 the server's published facts parse: context, efforts ascending, default", () => {
  const parsed = q.parseQwen4Models(MODELS);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.entry.context, 1_048_576);
  assert.deepEqual(parsed.entry.efforts, ["none", "low", "high", "xhigh"]);
  assert.equal(parsed.entry.defaultEffort, "xhigh");
  assert.equal(q.parseQwen4Models({ data: [] }).ok, false, "an unlisted model is not invented");
});

await check("Q3 a fresh store gets one Qwen4 row with the real context options and efforts", () => {
  const { db, done } = freshDb();
  try {
    const entry = q.parseQwen4Models(MODELS).entry;
    const r1 = q.reconcileQwen4Row(db, { entry, ceiling: 601088, now: 1000 });
    assert.equal(r1.action, "added");
    const got = row(db);
    assert.equal(got.model_id, "qwen4-35b-a3b-uncensored");
    assert.equal(got.model_type, "openai");
    assert.equal(got.base_url, "http://127.0.0.1:8081/v1");
    assert.equal(got.openai_endpoint, "/v1/chat/completions");
    assert.equal(got.context_window_tokens, 1_048_576);
    assert.equal(got.group_name, "Local");
    assert.equal(got.hidden, 0);
    assert.deepEqual(JSON.parse(got.reasoning_levels_json), {
      levels: ["none", "low", "high", "xhigh"],
      default: "xhigh",
    });
    const opts = JSON.parse(got.context_options_json);
    assert.equal(opts[0].label, "Dynamic");
    assert.equal(opts[1].value, "65536");
    assert.equal(opts[opts.length - 1].value, "1048576");
    assert.match(got.tooltip_data, /Dynamic/);
    assert.match(got.tooltip_data, /601,088/);
    // stable: a second reconcile with the same facts keeps the row and its hash
    const r2 = q.reconcileQwen4Row(db, { entry, ceiling: 601088, now: 2000 });
    assert.equal(r2.action, "kept");
    assert.equal(r2.hash, r1.hash);
    // a changed ceiling only updates the tooltip in place, hash unchanged
    const r3 = q.reconcileQwen4Row(db, { entry, ceiling: 500_000, now: 3000 });
    assert.equal(r3.action, "updated");
    assert.equal(r3.hash, r1.hash);
    assert.match(row(db).tooltip_data, /500,000/);
  } finally { done(); }
});

await check("Q4 a down server never edits or hides the row; a changed effort list lands in place", () => {
  const { db, done } = freshDb();
  try {
    const entry = q.parseQwen4Models(MODELS).entry;
    const added = q.reconcileQwen4Row(db, { entry, ceiling: null, now: 1000 });
    const kept = q.reconcileQwen4Row(db, { entry: null, now: 2000 });
    assert.equal(kept.action, "kept");
    assert.equal(kept.hash, added.hash);
    assert.equal(row(db).display_name, q.QWEN4_DISPLAY);
    const changed = q.reconcileQwen4Row(db, {
      entry: { ...entry, efforts: ["high", "low", "none"], defaultEffort: "high" }, ceiling: null, now: 3000,
    });
    assert.equal(changed.action, "updated");
    assert.deepEqual(JSON.parse(row(db).reasoning_levels_json), { levels: ["none", "low", "high"], default: "high" });
    assert.equal(row(db).reasoning_effort, "high");
  } finally { done(); }
});

await check("Q5 the sync entry point goes through the fake server and store", async () => {
  const { db, dir, done } = freshDb();
  const dbPath = path.join(dir, "proof.db");
  try {
    const fakeFetch = async (url) => {
      if (String(url).endsWith("/v1/models")) return { ok: true, status: 200, json: async () => MODELS };
      if (String(url).endsWith("/v1/status")) return { ok: true, status: 200, json: async () => STATUS };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const result = await q.syncQwen4Row({ dbPath, fetchImpl: fakeFetch, log: () => {} });
    assert.equal(result.ok, true);
    assert.equal(result.action, "added");
    assert.equal(row(db).context_window_tokens, 1_048_576);
    const down = await q.syncQwen4Row({ dbPath, fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, log: () => {} });
    assert.equal(down.action, "kept");
    assert.equal(row(db).display_name, q.QWEN4_DISPLAY);
  } finally { done(); }
});

console.log(`${passed} passed`);
