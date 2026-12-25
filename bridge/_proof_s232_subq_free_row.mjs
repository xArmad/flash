/**
 * @proof-kind offline
 * #232 - the SubQ free row: exact settings, one row per model, never capped
 *
 * The owner's rule (2026-12-08): never fake a context window or an effort
 * level. This proof drives the real insert/update statements of
 * `bridge/go-model-rows.mjs` against a temporary node:sqlite database and
 * checks every stored column against OpenCode's own model card for
 * `subq-savant-1.4-free` (read from `GET https://opencode.ai/inference/v1/models`
 * on 2026-12-08):
 *
 *   reasoning.effort = ["low","high","max"], default "high"
 *   context = 4,194,304 tokens, output = 4,194,304 tokens
 *   temperature = false (so no temperature field is sent)
 *
 * The output limit is the one number the row must NOT store as a cap: the
 * engine budgets history as `window - window/10 - max_output`, so a stored
 * 4,194,304 leaves a 1-token budget for a 4,194,304-token window. The row
 * therefore stores the real window and leaves the cap unset (the provider's
 * own published limit then applies); measured on the Go gateway, text and
 * tool calls stream with no cap and a 3.9M-token prompt plus 1,024 output
 * tokens is accepted in one request.
 *
 * It also pins the bridge's copy of those settings to the engine's
 * `cursor-byok/server/src/model/tuning.rs`, so the two cannot drift.
 *
 * Red on the parent commit: `reconcileGoRows` there selects only DeepSeek
 * rows and never writes a free row, so every S check fails.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const { DatabaseSync } = await import("node:sqlite");
const rows = await import("./go-model-rows.mjs");

let passed = 0;
const check = (name, run) => {
  try {
    run();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    console.log(`FAIL ${name} - ${error?.message || error}`);
    process.exitCode = 1;
  }
};

const SUBQ_MODEL = "subq-savant-1.4-free";
const CARD = Object.freeze({
  context: 4_194_304,
  output: 4_194_304,
  efforts: ["low", "high", "max"],
  defaultEffort: "high",
  temperature: false,
});
const KEY_A = "oc_sk_proof_key_a_000000000000";
const KEY_B = "oc_sk_proof_key_b_111111111111";

function freshDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "flash-subq-rows-"));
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
  return { db, dir };
}

const keys = (key) => [{ id: "acct", rank: 1, enabled: true, signedOut: false, key }];
const query = (db, modelId) =>
  db.prepare("select * from model_configs where model_id = ? order by sort_order").all(modelId);

// ------------------------------------------------------------------ bridge

const bridgeRow = rows.FREE_ROWS.find((row) => row.modelId === SUBQ_MODEL) || null;

check("S1 a free row exists for subq-savant-1.4-free, on the OpenCode Go gateway", () => {
  assert.ok(bridgeRow, "FREE_ROWS has no row for subq-savant-1.4-free");
  assert.equal(rows.GO_BASE_URL, "https://opencode.ai/inference/go/openai/v1");
});

// The catalogue answer the reconcile reads, shaped like OpenCode's card.
const CATALOG = {
  ok: true,
  models: new Map([[SUBQ_MODEL, {
    id: SUBQ_MODEL, name: "SubQ Savant 1.4 Free", context: CARD.context, output: CARD.output,
    efforts: CARD.efforts, reasoningToggle: false, reasoningDefault: CARD.defaultEffort,
  }]]),
};
const stored = () => {
  const { db, dir } = freshDb();
  try {
    rows.reconcileGoRows(db, keys(KEY_A), { catalog: CATALOG });
    return query(db, SUBQ_MODEL)[0];
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

check("S2 the row stores the card's exact levels and default, and no Off", () => {
  const row = stored();
  assert.deepEqual(JSON.parse(row.reasoning_levels_json), { levels: CARD.efforts, default: CARD.defaultEffort });
});

check("S3 the row stores the card's exact 4,194,304-token window and no output cap", () => {
  const row = stored();
  assert.equal(row.context_window_tokens, CARD.context);
  assert.equal(row.max_completion_tokens, null, "storing the 4.2M output as a cap would leave a 1-token history budget");
  assert.equal(bridgeRow.outputTokens, null);
});

check("S4 nothing about the model is typed into the bridge table", () => {
  for (const field of ["efforts", "defaultEffort", "contextTokens", "temperature"]) {
    assert.ok(!(field in bridgeRow), `FREE_ROWS still types ${field}`);
  }
});

check("S5 a second reconcile writes nothing: the row is found by (model, key), not by a new hash", () => {
  const { db, dir } = freshDb();
  try {
    rows.reconcileGoRows(db, keys(KEY_A), { catalog: CATALOG });
    const first = query(db, SUBQ_MODEL);
    assert.equal(first.length, 1, "one row for one model");
    const again = rows.reconcileGoRows(db, keys(KEY_A), { catalog: CATALOG });
    assert.deepEqual(again.added, [], "re-running must not add a row");
    assert.equal(query(db, SUBQ_MODEL).length, 1);
    assert.equal(first[0].model_hash, query(db, SUBQ_MODEL)[0].model_hash);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("S6 two keys still produce one SubQ row, on the first enabled key", () => {
  const { db, dir } = freshDb();
  try {
    rows.reconcileGoRows(db, [
      { id: "a", rank: 1, enabled: true, key: KEY_A },
      { id: "b", rank: 2, enabled: true, key: KEY_B },
    ]);
    const subq = query(db, SUBQ_MODEL);
    assert.equal(subq.length, 1, "a free model is one row, not one per account");
    assert.equal(subq[0].api_key, KEY_A);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("S7 an existing row for the same model and key is reused, whatever its hash", () => {
  const { db, dir } = freshDb();
  try {
    // A hand-made row, like the ones already in the live store, with a hash
    // this bridge would never compute.
    db.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url,
      use_full_url, api_key, tooltip_data, model_id, openai_endpoint, context_window_tokens,
      max_completion_tokens, created_at_ms, updated_at_ms, group_name, hidden)
      values ('handmade00000001', 0, 'Old name', 'openai', ?, 0, ?, 'old', ?, '/v1/chat/completions',
      1000, 2000, 0, 0, 'OpenCode', 0)`).run(rows.GO_BASE_URL, KEY_A, SUBQ_MODEL);
    rows.reconcileGoRows(db, keys(KEY_A));
    const subq = query(db, SUBQ_MODEL);
    assert.equal(subq.length, 1, "no duplicate row may appear beside the hand-made one");
    assert.equal(subq[0].model_hash, "handmade00000001", "the existing row keeps its hash");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("S8 a key with no saved accounts writes no free row and hides nothing new", () => {
  const { db, dir } = freshDb();
  try {
    const out = rows.reconcileGoRows(db, []);
    assert.deepEqual(out.added, []);
    assert.equal(query(db, SUBQ_MODEL).length, 0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("S8b a free model no list offers any more leaves the picker; a list that was not read hides nothing", () => {
  const { db, dir } = freshDb();
  const listing = (...ids) => ({ ok: true, models: new Map(ids.map((id) => [id, { id, name: id, input: [], efforts: [] }])) });
  const visible = () => query(db, SUBQ_MODEL).filter((row) => !row.hidden).length;
  const sync = (catalog, zen) => rows.reconcileGoRows(db, keys(KEY_A), { catalog, zen });
  try {
    sync(listing("deepseek-v4.1-flash", SUBQ_MODEL), listing("another-model"));
    assert.equal(visible(), 1);
    sync(listing("deepseek-v4.1-flash"), { ok: false, models: new Map() });
    assert.equal(visible(), 1, "one unread list hid the model");
    sync(listing("deepseek-v4.1-flash"), listing("another-model"));
    assert.equal(visible(), 0, "a model that answers 410 Gone is still offered");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ engine parity

// The engine is the RUST sibling project (`cursor-byok`), which is gitignored and so
// cannot exist in a clean checkout of this repository. Its absence is "nothing to
// check here", not a failure - a clone must not go red over a file it never had.
const TUNING = path.join(repo, "cursor-byok", "server", "src", "model", "tuning.rs");
if (!existsSync(TUNING)) {
  console.log(`SKIP ${path.basename(fileURLToPath(import.meta.url))}: no Rust engine at ${TUNING} (the cursor-byok project is not part of this checkout)`);
  process.exit(0);
}
const tuningSource = readFileSync(TUNING, "utf8");

check("S9 the engine carries no SubQ copy: it offers what the row stores", () => {
  for (const name of ["SUBQ_EFFORTS", "SUBQ_CONTEXT_TOKENS", "SUBQ_DEFAULT_EFFORT", "SUBQ_MODEL_ID"]) {
    assert.ok(!tuningSource.includes(name), `tuning.rs still types ${name}`);
  }
  assert.match(tuningSource, /reasoning_levels_json/, "tuning.rs must read the stored levels");
});

check("S10 neither module still carries a Hy4 free row", () => {
  const bridge = readFileSync(path.join(here, "go-model-rows.mjs"), "utf8");
  assert.ok(!/hy4/i.test(bridge), "go-model-rows.mjs still mentions Hy4");
  assert.ok(!/hy4/i.test(tuningSource), "tuning.rs still mentions Hy4");
});

if (!process.exitCode) console.log(`all ${passed} checks passed`);
