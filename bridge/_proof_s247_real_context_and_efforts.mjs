/**
 * @proof-kind offline
 * #247 - every model gets its real context and efforts
 *
 * Owner 2026-12-15, after saying it many times: "never lie about the context
 * and effort levels, stop with this custom bullshit ... EVERY AI GETS ITS REAL
 * CONTEXT AND EFFORTS. Embed that shit in the code."
 *
 * The engine offers exactly what a row stores (cursor-byok tuning.rs; its own
 * tests fail on any fallback menu). This proof covers the other half: every
 * bridge sync stores ONLY what the provider published, from a fake answer
 * shaped like the real one (each read 2026-12-15), and stores nothing when
 * the provider published nothing.
 *
 * Red on the parent commit: no sync wrote `reasoning_levels_json`, Claude rows
 * took their window from a typed family table, Go rows stored a typed 1M, and
 * the Oathbreaker row stored a typed 524,288.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { DatabaseSync } = await import("node:sqlite");
const claude = await import("./claude-models.mjs");
const goRows = await import("./go-model-rows.mjs");
const ob = await import("./oathbreaker-rows.mjs");
const gemini = await import("./gemini-levels.mjs");

let passed = 0;
const check = async (name, run) => {
  try { await run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} - ${error?.message || error}`); process.exitCode = 1; }
};

function freshDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-real-levels-"));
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
  return { db, done: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const row = (db, id) => db.prepare("select * from model_configs where model_id = ? and hidden = 0").get(id);
const levels = (r) => (r?.reasoning_levels_json ? JSON.parse(r.reasoning_levels_json) : null);

// Anthropic /v1/models, the fields that matter, as answered 2026-12-15.
const effortCaps = (list) => ({ effort: { supported: list.length > 0, ...Object.fromEntries(["low", "medium", "high", "xhigh", "max"].map((l) => [l, { supported: list.includes(l) }])) } });
const ANTHROPIC = { data: [
  { id: "claude-fable-5-2", display_name: "Claude Fable 5.2", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: effortCaps(["low", "medium", "high", "xhigh", "max"]) },
  { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: effortCaps(["low", "medium", "high", "max"]) },
  { id: "claude-opus-4-5-20251101", display_name: "Claude Opus 4.5", max_input_tokens: 200_000, max_tokens: 64_000, capabilities: effortCaps(["low", "medium", "high"]) },
  { id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5", max_input_tokens: 200_000, max_tokens: 64_000, capabilities: effortCaps([]) },
  { id: "claude-zeta-9", display_name: "Claude Zeta 9" },
] };

await check("R1 Claude rows store Anthropic's own window, output and levels; nothing when it publishes none", async () => {
  const listed = await claude.fetchClaudeModels({ apiKey: "k" }, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ANTHROPIC }) });
  const { db, done } = freshDb();
  try {
    claude.syncByokRows(db, listed.models);
    const fable = row(db, "claude-fable-5-2");
    assert.equal(fable.context_window_tokens, 1_000_000);
    assert.equal(fable.max_completion_tokens, 128_000);
    assert.deepEqual(levels(fable).levels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(levels(row(db, "claude-sonnet-4-6")).levels, ["low", "medium", "high", "max"], "Sonnet 4.6 has no xhigh");
    const opus45 = row(db, "claude-opus-4-5-20251101");
    assert.deepEqual(levels(opus45).levels, ["low", "medium", "high"], "Opus 4.5 has no xhigh or max");
    assert.equal(opus45.context_window_tokens, 200_000);
    const haiku = row(db, "claude-haiku-4-5-20251001");
    assert.equal(haiku.reasoning_levels_json, null, "Haiku 4.5 publishes no effort");
    assert.equal(haiku.anthropic_thinking_effort, null, "no level is sent for a model with none");
    const zeta = row(db, "claude-zeta-9");
    assert.equal(zeta.context_window_tokens, null, "an unknown model gets no invented window");
    assert.equal(zeta.reasoning_levels_json, null);
  } finally { done(); }
});

const goCatalog = (entries) => ({ ok: true, models: new Map(entries.map((e) => [e.id, e])) });
const GO = goCatalog([
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214", context: 1_000_000, output: 384_000, efforts: ["low", "high", "max"], reasoningToggle: false, reasoningDefault: "" },
  { id: "subq-savant-1.4-free", name: "SubQ Savant 1.4 Free", context: 4_194_304, output: 4_194_304, efforts: ["low", "high", "max"], reasoningToggle: false, reasoningDefault: "high" },
]);
const ZEN = goCatalog([{ id: "deepseek-v4.1-flash", efforts: ["low", "high", "max"], reasoningToggle: true, reasoningDefault: "" }]);
const KEYS = [{ id: "a", rank: 1, enabled: true, key: ["oc", "proof", "key", "a"].join("_") }];

await check("R2 OpenCode rows store the catalogue's window and levels; Off only where a catalogue says thinking toggles", () => {
  const { db, done } = freshDb();
  try {
    goRows.reconcileGoRows(db, KEYS, { catalog: GO, zen: ZEN });
    const flash = row(db, "deepseek-v4.1-flash");
    assert.equal(flash.context_window_tokens, 1_000_000);
    assert.deepEqual(levels(flash), { levels: ["off", "low", "high", "max"] });
    const subq = row(db, "subq-savant-1.4-free");
    assert.equal(subq.context_window_tokens, 4_194_304);
    assert.deepEqual(levels(subq), { levels: ["low", "high", "max"], default: "high" }, "SubQ cannot turn thinking off");
  } finally { done(); }
});

await check("R3 a catalogue that is down invents nothing for a new row and erases nothing on an old one", () => {
  const { db, done } = freshDb();
  try {
    goRows.reconcileGoRows(db, KEYS, { catalog: { ok: false, models: new Map() } });
    const fresh = row(db, "deepseek-v4.1-flash");
    assert.equal(fresh.context_window_tokens, null, "no typed 1M");
    assert.equal(fresh.reasoning_levels_json, null);
    goRows.reconcileGoRows(db, KEYS, { catalog: GO, zen: ZEN });
    goRows.reconcileGoRows(db, KEYS, { catalog: { ok: false, models: new Map() } });
    assert.equal(row(db, "deepseek-v4.1-flash").context_window_tokens, 1_000_000, "a blip must not wipe the real value");
  } finally { done(); }
});

await check("R4 Oathbreaker stores the levels its own API lists and the window its catalogue publishes", async () => {
  const sentence = "Invalid value for reasoning_effort: must be one of none, minimal, low, medium, high, xhigh or max.";
  assert.deepEqual(ob.parseLevelSentence(sentence), ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  let probeBody = null;
  const probe = await ob.fetchOathbreakerLevels({ key: "ob-proof-key", fetchImpl: async (_url, init) => {
    probeBody = JSON.parse(init.body);
    return { status: 400, text: async () => JSON.stringify({ error: { message: sentence } }) };
  } });
  assert.equal(probe.ok, true);
  assert.equal(probeBody.model, ob.OB_MODEL_ID);
  assert.equal(probeBody.max_tokens, 1, "the probe can never spend more than one token");
  const { db, done } = freshDb();
  try {
    ob.reconcileOathbreakerRow(db, { key: "ob-proof-key", catalog: { ok: true, entry: { name: "Oathbreaker DeepSeek — V4.1 Flash 1214 Abliterated", context: 524_288, output: 32_768 } }, levels: probe.levels });
    const r = row(db, ob.OB_MODEL_ID);
    assert.equal(r.context_window_tokens, 524_288);
    assert.equal(r.max_completion_tokens, 32_768);
    assert.deepEqual(levels(r).levels, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  } finally { done(); }
  const { db: db2, done: done2 } = freshDb();
  try {
    ob.reconcileOathbreakerRow(db2, { key: "ob-proof-key", catalog: { ok: false, entry: null }, levels: null });
    const r = row(db2, ob.OB_MODEL_ID);
    assert.equal(r.context_window_tokens, null, "no typed window when the catalogue is down");
    assert.equal(r.reasoning_levels_json, null);
  } finally { done2(); }
});

await check("R5 Gemini rows store exactly the transport's measured levels; an unknown Gemini id stores none", () => {
  const { db, done } = freshDb();
  try {
    const ins = db.prepare("insert into model_configs (model_hash, model_id, base_url, hidden) values (?, ?, 'http://127.0.0.1:8772', 0)");
    ins.run("g1", "gemini-4-neon"); ins.run("g2", "gemini-4-carbon"); ins.run("g3", "gemini-9-mystery");
    gemini.reconcileGeminiLevels(db);
    assert.deepEqual(levels(row(db, "gemini-4-neon")), { levels: ["low", "medium", "high", "xhigh"], default: "high" });
    assert.deepEqual(levels(row(db, "gemini-4-carbon")), { levels: ["low", "medium", "high"], default: "high" });
    assert.equal(row(db, "gemini-9-mystery").reasoning_levels_json, null);
  } finally { done(); }
});

await check("R6 no bridge row writer types a context size or an effort list", () => {
  // The code that sets a row's window or levels. Each must take them from the
  // provider's answer; a numeric window literal, a literal level array, or a
  // read of the typed family table is the fallback this proof keeps out.
  // claude-models.mjs also holds the transport's price table, so only its
  // row-writing functions are checked.
  const strip = (code) => code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  const fnBody = (code, name) => {
    const at = code.indexOf(`export function ${name}(`);
    assert.ok(at >= 0, `${name} not found`);
    return code.slice(at, code.indexOf("\n}\n", at) + 2);
  };
  const claudeSrc = strip(readFileSync(path.join(here, "claude-models.mjs"), "utf8"));
  const sources = {
    "claude-models.mjs syncByokRows+publishedFacts": fnBody(claudeSrc, "syncByokRows") + fnBody(claudeSrc, "publishedFacts"),
    "go-model-rows.mjs": strip(readFileSync(path.join(here, "go-model-rows.mjs"), "utf8")),
    "oathbreaker-rows.mjs": strip(readFileSync(path.join(here, "oathbreaker-rows.mjs"), "utf8")),
    "gemini-levels.mjs": strip(readFileSync(path.join(here, "gemini-levels.mjs"), "utf8")),
    "freebuff-rows.mjs": strip(readFileSync(path.join(here, "freebuff-rows.mjs"), "utf8")),
    ...Object.fromEntries(["flash-switch/judge.js", "goal-ask.mjs", "goal-judge.mjs"].map((f) => [f, strip(readFileSync(path.join(here, f), "utf8"))])),
    "_route_claude_native.mjs": strip(readFileSync(path.join(here, "_route_claude_native.mjs"), "utf8")),
  };
  for (const [name, code] of Object.entries(sources)) {
    const windows = code.match(/\b(?:200_000|262_144|524_288|1_000_000|1_048_576|4_194_304|1000000|524288|4194304)\b/g) || [];
    assert.deepEqual(windows, [], `${name} types a window: ${windows}`);
    const efforts = code.match(/\[\s*"(?:off|none|low|medium|high|xhigh|max)"\s*,\s*"(?:low|medium|high|xhigh|max)"[^\]]*\]/g) || [];
    assert.deepEqual(efforts, [], `${name} types an effort list: ${efforts}`);
    assert.ok(!/factsFor\(/.test(code), `${name} reads the typed family table for a row`);
  }
});

await check("R8 the goal judge takes each visible row's stored levels, with no Claude login", async () => {
  const { db, done } = freshDb();
  const store = db.prepare("pragma database_list").get().file;
  const list = path.join(path.dirname(store), "models.json");
  const names = ["FLASH_BYOK_DB", "FLASH_CLAUDE_MODELS_SNAPSHOT"];
  const before = names.map((n) => process.env[n]);
  Object.assign(process.env, { FLASH_BYOK_DB: store, FLASH_CLAUDE_MODELS_SNAPSHOT: list });
  try {
    const { refreshPickerRows } = await import("./_sync_claude_models.mjs");
    const { default: judge } = await import("./flash-switch/judge.js");
    goRows.reconcileGoRows(db, KEYS, { catalog: GO, zen: ZEN });
    assert.equal(refreshPickerRows(), true);
    assert.deepEqual(judge.effortLevels("deepseek-v4.1-flash"), ["off", "low", "high", "max"]);
    assert.deepEqual(judge.effortLevels("subq-savant-1.4-free"), ["low", "high", "max"]);
    assert.equal(refreshPickerRows(), false, "an unchanged list was written again");
    writeFileSync(list, JSON.stringify({ models: [{ id: "claude-zeta-9", levels: ["low"] }] }));
    assert.equal(refreshPickerRows(), true);
    assert.deepEqual(judge.effortLevels("claude-zeta-9"), ["low"], "the Claude list was lost");
    writeFileSync(list, "{ half a file");
    assert.equal(refreshPickerRows(), false);
    assert.equal(readFileSync(list, "utf8"), "{ half a file", "an unreadable list was overwritten");
  } finally {
    names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
    done();
  }
});

await check("R7 the engine migration adds the column the syncs write", () => {
  const dir = path.join(here, "..", "cursor-byok", "server", "migrations");
  let sql = "";
  try { sql = readdirSync(dir).filter((f) => f.endsWith(".sql")).map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n"); }
  catch { console.log("SKIP R7: no cursor-byok checkout"); return; }
  assert.match(sql, /ADD COLUMN reasoning_levels_json TEXT/);
});

if (!process.exitCode) console.log(`all ${passed} checks passed`);
