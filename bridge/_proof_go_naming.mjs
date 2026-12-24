/**
 * @proof-kind offline
 * Owner 2026-12-08: "update the naming and never make any models naming or
 * stuff like that stale" — after reading opencode.ai's comparison pages and
 * finding the picker's name for the model was a hand-typed string.
 *
 *   C1 a name is a function of the id, so it cannot go stale: the provider's
 *      own catalogue name wins when it is available
 *   C2 a provider rename reaches an EXISTING row in place: the name, tooltip
 *      and limits change, and the row's hash does not (an open chat keeps it)
 *   C3 a sync with no catalogue renames nothing: it must not flip a good
 *      catalogue name back to a guess and churn on the next good read
 *   C4 a model the plan still serves is never removed because of a rename
 *   C5 Flash is the only paid model offered; Pro is absent by decision, and
 *      the comment beside GO_MODELS carries the evidence for that decision
 *   C6 the Task menu's Go label comes from the picker row, not a typed string
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const rows = await import("./go-model-rows.mjs");
const catalogMod = await import("./go-catalog.mjs");
const claude = await import("./claude-models.mjs");

let passed = 0;
let failed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}: ${String(error?.message || error).split("\n")[0]}`);
  }
};

function engineDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`create table model_configs (model_hash text primary key, sort_order integer, display_name text, model_type text, base_url text,
    use_full_url integer, api_key text, tooltip_data text, model_id text, reasoning_effort text, openai_endpoint text,
    openai_extra_params_enabled integer, openai_extra_params_json text, custom_headers_enabled integer, custom_headers_json text,
    anthropic_extra_params_enabled integer, anthropic_extra_params_json text, context_window_tokens integer, max_completion_tokens integer,
    anthropic_max_tokens integer, anthropic_thinking_effort text, thinking_budget_tokens integer, created_at_ms integer, updated_at_ms integer,
    group_name text, hidden integer, reasoning_levels_json TEXT)`);
  return db;
}

// A catalogue shaped exactly like the Go endpoint's answer.
const catalog = (name, extra = {}) => ({
  ok: true,
  at: new Date().toISOString(),
  why: "",
  models: new Map([
    [
      "deepseek-v4.1-flash",
      {
        id: "deepseek-v4.1-flash",
        name,
        canonicalId: "deepseek/deepseek-v4.1-flash-1017",
        family: "deepseek-flash",
        release: "2026-10-17",
        lastUpdated: "2026-10-17",
        context: 1_000_000,
        output: 384_000,
        input: ["text", "image/png"],
        efforts: ["low", "high", "max"],
        cost: null,
        go: null,
        ...extra,
      },
    ],
  ]),
});

const keys = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: `k${i}`, key: `fake-opencode-key-${i}-abcdefgh`, enabled: true }));

await check("C1 the provider's own name wins; a derived name tracks the id", () => {
  const rowsWith = rows.desiredGoRows(keys(1), { catalog: catalog("DeepSeek V4.1 Flash 1017") });
  assert.equal(rowsWith[0].displayName, "DeepSeek V4.1 Flash 1017", "the catalogue name is used verbatim");
  const rowsWithout = rows.desiredGoRows(keys(1), { catalog: null });
  assert.equal(rowsWithout[0].displayName, "DeepSeek V4.1 Flash", "no catalogue: a name derived from the id");
  // The derivation is a function of the id, so it cannot disagree with it.
  assert.equal(catalogMod.nameFromId("deepseek-v4.1-flash"), "DeepSeek V4.1 Flash");
  assert.equal(catalogMod.nameFromId("some-future-model-2"), "Some Future Model 2");
});

await check("C2 a rename lands in place: name and tooltip change, the hash does not", () => {
  const db = engineDb();
  const first = rows.reconcileGoRows(db, keys(2), { catalog: catalog("DeepSeek V4.1 Flash") });
  assert.equal(first.added.length, 3, "two Flash rows plus the free row");
  // One visible row; the second account is a hidden carrier (2026-12-08).
  const live = db.prepare("select model_hash, display_name, hidden, tooltip_data from model_configs where model_id = 'deepseek-v4.1-flash' order by hidden, sort_order").all();
  assert.deepEqual(live.map((r) => [r.hidden, r.display_name]), [
    [0, "DeepSeek V4.1 Flash"],
    [1, "DeepSeek V4.1 Flash"],
  ], "one visible row and one hidden carrier, both named for the model");
  const before = live.map((r) => r.model_hash);
  const renamed = rows.reconcileGoRows(db, keys(2), { catalog: catalog("DeepSeek V4.1 Flash 1017") });
  const after = db.prepare("select model_hash, display_name, hidden, tooltip_data from model_configs where model_id = 'deepseek-v4.1-flash' order by hidden, sort_order").all();
  assert.equal(renamed.added.length, 0, "a rename must not create rows");
  assert.equal(renamed.renamed.length, 2, "both rows took the new name");
  assert.deepEqual(
    after.map((r) => [r.hidden, r.display_name]),
    [[0, "DeepSeek V4.1 Flash 1017"], [1, "DeepSeek V4.1 Flash 1017"]],
    "the new catalogue name reached both rows",
  );
  assert.deepEqual(after.map((r) => r.model_hash), before, "the hashes are unchanged, so an open chat that names a row still resolves it");
  assert.ok(after[0].tooltip_data.includes("2026-10-17"), "the tooltip carries the catalogue's checkpoint date");
});

await check("C3 a sync with no catalogue renames nothing", () => {
  const db = engineDb();
  rows.reconcileGoRows(db, keys(1), { catalog: catalog("DeepSeek V4.1 Flash 1017") });
  const hash = db.prepare("select model_hash from model_configs").get().model_hash;
  const blind = rows.reconcileGoRows(db, keys(1), { catalog: { ok: false, models: new Map(), at: null, why: "offline" } });
  const still = db.prepare("select model_hash, display_name from model_configs").get();
  assert.equal(blind.renamed.length, 0, "an unreadable catalogue must not rename");
  assert.equal(still.display_name, "DeepSeek V4.1 Flash 1017");
  assert.equal(still.model_hash, hash);
});

await check("C4 a served model is never removed by a rename", () => {
  const db = engineDb();
  rows.reconcileGoRows(db, keys(1), { catalog: catalog("DeepSeek V4.1 Flash") });
  rows.reconcileGoRows(db, keys(1), { catalog: catalog("DeepSeek V4.1 Flash 1017") });
  const live = db
    .prepare("select count(*) as n from model_configs where hidden = 0 and model_id = 'deepseek-v4.1-flash'")
    .get().n;
  assert.equal(live, 1, "exactly one visible Flash row, not zero and not two");
});

await check("C4b a hidden twin never wins over the visible row a chat is using", () => {
  // The live store holds this shape: for three keys, one visible row and one
  // hidden duplicate for the same model. The sync must update the VISIBLE one.
  // If it picked the hidden twin, it would hide the row a chat is using and
  // show the twin: same model, different hash, a silent change mid-chat.
  const db = engineDb();
  const k = "oc_sk_live_fake_00000000000000000000000000000";
  const visibleHash = "aaaaaaaaaaaaaaaa";
  const hiddenHash = "bbbbbbbbbbbbbbbb";
  const stamp = (hash, hidden, order, name) =>
    db.prepare(`insert into model_configs (model_hash, sort_order, display_name, model_type, base_url, use_full_url,
      api_key, tooltip_data, model_id, openai_endpoint, context_window_tokens, max_completion_tokens,
      created_at_ms, updated_at_ms, group_name, hidden)
      values (?, ?, ?, 'openai', ?, 0, ?, 'old', 'deepseek-v4.1-flash', '/v1/chat/completions', 1000000, 65536, 0, 0, 'OpenCode', ?)`)
      .run(hash, order, name, rows.GO_BASE_URL, k, hidden);
  stamp(visibleHash, 0, 0, "DeepSeek V4.1 Flash");
  stamp(hiddenHash, 1, 100, "DeepSeek V4.1 Flash (Go 2)");
  rows.reconcileGoRows(db, [{ id: "a", key: k, enabled: true }], { catalog: catalog("DeepSeek V4.1 Flash 1017") });
  const all = db.prepare("select model_hash, hidden, display_name from model_configs where model_id = 'deepseek-v4.1-flash'").all();
  const live = all.filter((r) => r.hidden === 0);
  assert.equal(live.length, 1, `exactly one visible row, got ${JSON.stringify(all)}`);
  assert.equal(live[0].model_hash, visibleHash, "the visible row keeps serving; the hidden twin must not replace it");
  assert.equal(live[0].display_name, "DeepSeek V4.1 Flash 1017", "the visible row still got the catalogue name");
});

await check("C5 Flash is the only paid model; Pro is absent by decision", () => {
  assert.deepEqual(
    rows.GO_MODELS.map((m) => m.id),
    ["deepseek-v4.1-flash"],
    "only Flash gets a row",
  );
  assert.equal(
    rows.GO_MODELS.some((m) => /pro/i.test(m.id)),
    false,
    "Pro must not be offered: it is the 0813 checkpoint and ranks below Flash 1017",
  );
  // The decision must carry its evidence, so the next agent cannot re-add it
  // on a hunch about the name "Pro" meaning "bigger".
  const source = fs.readFileSync(new URL("./go-model-rows.mjs", import.meta.url), "utf8");
  const comment = source.slice(source.indexOf("Flash is the only paid model offered"), source.indexOf("export const GO_MODELS"));
  assert.ok(/0813/.test(comment), "the comment names Pro's checkpoint");
  assert.ok(/1017/.test(comment), "the comment names Flash's checkpoint");
  assert.ok(/Intelligence Index/i.test(comment), "the comment carries the measured comparison");
});

await check("C7 adding accounts never adds a picker row: one visible model, any number of accounts", () => {
  // The owner, 2026-12-08: "is it going to add an account specific model for
  // every account we add? i dont want that shit". Adding a key must not grow
  // the picker; it only adds a hidden failover carrier.
  const visibleModels = (db) =>
    db.prepare("select distinct model_id from model_configs where hidden = 0 order by model_id").all().map((r) => r.model_id);
  const carriers = (db) =>
    db.prepare("select count(*) as n from model_configs where hidden = 1 and model_id = 'deepseek-v4.1-flash'").get().n;
  const db = engineDb();
  let counts = [];
  for (const n of [1, 2, 3, 4, 6, 10]) {
    rows.reconcileGoRows(db, keys(n), { catalog: catalog("DeepSeek V4.1 Flash 1017") });
    counts.push({ accounts: n, models: visibleModels(db).length, carriers: carriers(db) });
  }
  for (const c of counts) {
    assert.equal(c.models, 2, `with ${c.accounts} accounts the picker still shows Flash and the free model only`);
    assert.equal(c.carriers, c.accounts - 1, `with ${c.accounts} accounts the other ${c.accounts - 1} are hidden carriers`);
  }
  // Dropping back down keeps one visible row and retires the surplus carriers.
  rows.reconcileGoRows(db, keys(2), { catalog: catalog("DeepSeek V4.1 Flash 1017") });
  assert.equal(visibleModels(db).length, 2, "fewer accounts never adds a row");
  const after = db.prepare("select hidden, api_key from model_configs where model_id = 'deepseek-v4.1-flash'").all();
  assert.equal(after.filter((r) => r.hidden === 0).length, 1, "still one visible Flash row");
  assert.equal(after.filter((r) => r.hidden === 1 && String(r.api_key).length > 0).length, 1, "exactly one live hidden carrier, for the 2nd account");
  assert.equal(
    after.filter((r) => r.hidden === 1 && String(r.api_key).length === 0).length,
    8,
    "every surplus carrier from the 10-account step is retired, so none spends a fallback slot",
  );
});

await check("C6 the Task menu's Go label comes from the picker row", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flash-naming-"));
  const file = path.join(dir, "claude-models.json");
  try {
    claude.writeSnapshot(file, {
      models: [],
      source: "proof",
      status: 200,
      error: "",
      synced: {},
      rows: {},
      labels: { "deepseek-v4.1-flash": "DeepSeek V4.1 Flash 1017" },
    });
    const menu = claude.taskModelMenu(file);
    assert.ok(menu.includes("DeepSeek V4.1 Flash 1017"), `menu shows the row's name: ${menu}`);
    assert.ok(menu.includes("deepseek-v4.1-flash"), "menu still shows the id the Task must send");
    // No snapshot at all: the offline fallback, still derived from the id.
    const bare = claude.taskModelMenu(path.join(dir, "missing.json"));
    assert.ok(bare.includes("DeepSeek V4.1 Flash"), `fallback is derived from the id: ${bare}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await check("C8 a checkpoint bump (1017 -> 1214) read from the provider renames the row in place and Cursor's tag follows", async () => {
  // Owner 2026-12-14: "if the update does happen, i expect deepseek v4.1 flash
  // 1017 turn into deepseek v4.1 flash 1214 in my model picker". Drive it the
  // way production does: a /models server answering the Go shape, read by
  // fetchGoCatalog, reconciled into a store that already holds the 1017 row.
  const http = await import("node:http");
  let name = "DeepSeek V4.1 Flash 1017";
  let date = "2026-10-17";
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "deepseek-v4.1-flash", name, release_date: date, last_updated: date,
      limit: { context: 1_000_000, output: 384_000 }, modalities: { input: ["text", "image/png"] },
      capabilities: { reasoning: { effort: ["low", "high", "max"] } } }] }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/v1`;
    const db = engineDb();
    rows.reconcileGoRows(db, keys(3), { catalog: await catalogMod.fetchGoCatalog({ base, key: "fake-key" }) });
    const before = db.prepare("select model_hash, display_name from model_configs where model_id = 'deepseek-v4.1-flash' order by hidden, sort_order").all();
    assert.deepEqual([...new Set(before.map((r) => r.display_name))], ["DeepSeek V4.1 Flash 1017"]);
    name = "DeepSeek V4.1 Flash 1214";
    date = "2026-12-14";
    const result = rows.reconcileGoRows(db, keys(3), { catalog: await catalogMod.fetchGoCatalog({ base, key: "fake-key" }) });
    const after = db.prepare("select model_hash, display_name, tooltip_data, hidden from model_configs where model_id = 'deepseek-v4.1-flash' order by hidden, sort_order").all();
    assert.equal(result.renamed.length, 3, "the visible row and both carriers took the new name");
    assert.deepEqual(after.map((r) => r.model_hash), before.map((r) => r.model_hash), "same hashes: an open chat keeps its row");
    assert.ok(after.every((r) => r.display_name === "DeepSeek V4.1 Flash 1214"), JSON.stringify(after));
    assert.ok(after[0].tooltip_data.includes("2026-12-14") && !after[0].tooltip_data.includes("1017"), after[0].tooltip_data);
    // model_catalog.rs recorded_snapshot: the 4-digit token before the date
    // in the tooltip is the tag Cursor appends when the name lacks it. It must
    // be 1214 now, never a leftover 1017.
    const note = after[0].tooltip_data;
    const at = note.search(/\d{4}-\d{2}-\d{2}/);
    const tag = note.slice(0, at).split(/[^0-9]+/).reverse().find((t) => t.length === 4);
    assert.equal(tag, "1214", `Cursor's snapshot tag from the tooltip: ${note}`);
  } finally {
    server.close();
  }
});

await check("C9 the catalogue is re-read at least hourly, so a release-day rename lands the same hour", () => {
  assert.ok(catalogMod.CATALOG_TTL_MS <= 60 * 60 * 1000, `CATALOG_TTL_MS is ${catalogMod.CATALOG_TTL_MS} ms`);
  assert.ok(claude.CLAUDE_MODELS_REFRESH_MS <= 60 * 60 * 1000, `CLAUDE_MODELS_REFRESH_MS is ${claude.CLAUDE_MODELS_REFRESH_MS} ms`);
});

await check("C10 the free model follows the first account back to one it was on before", () => {
  const db = engineDb();
  const [a, b] = keys(2);
  for (const order of [[a, b], [b, a], [a, b]]) rows.reconcileGoRows(db, order, { catalog: catalog("DeepSeek V4.1 Flash 1214") });
  const free = db.prepare("select api_key from model_configs where model_id = ? and hidden = 0").all(rows.FREE_ROWS[0].modelId);
  assert.deepEqual(free.map((row) => row.api_key), [a.key]);
});

/** A provider's `/models` on loopback: `answer()` gives [status, data]; `asked` counts the reads. */
async function modelsServer(answer) {
  const http = await import("node:http");
  const seen = { asked: 0 };
  const server = http.createServer((req, res) => {
    seen.asked += 1;
    const [status, data] = answer();
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ object: "list", data }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return Object.assign(seen, { base: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() });
}
const FLASH = { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash 1214", limit: { context: 1_000_000 } };

await check("C11 two lists read in turn are each remembered, not asked again every minute", async () => {
  const go = await modelsServer(() => [200, [FLASH]]);
  const zen = await modelsServer(() => [200, [FLASH]]);
  try {
    for (let i = 0; i < 5; i += 1) for (const s of [go, zen]) assert.equal((await catalogMod.goCatalog({ base: s.base, key: "fake-key" })).ok, true);
    assert.deepEqual([go.asked, zen.asked], [1, 1]);
  } finally { go.close(); zen.close(); }
});

await check("C12 an outage keeps the last good list and is not asked again until the next read is due", async () => {
  let status = 200;
  const go = await modelsServer(() => [status, [FLASH]]);
  const read = () => catalogMod.goCatalog({ base: go.base, key: "fake-key", maxAgeMs: 400 });
  try {
    await read();
    status = 503;
    await new Promise((r) => setTimeout(r, 450));
    for (let i = 0; i < 5; i += 1) assert.equal((await read()).models.get(FLASH.id).name, FLASH.name);
    assert.equal(go.asked, 2);
  } finally { go.close(); }
});

await check("C13 a list asked for without a key is asked for again as soon as there is one", async () => {
  const go = await modelsServer(() => [200, [FLASH]]);
  try {
    assert.equal((await catalogMod.goCatalog({ base: go.base })).ok, false);
    assert.equal((await catalogMod.goCatalog({ base: go.base, key: "fake-key" })).ok, true);
  } finally { go.close(); }
});

await check("C14 an empty list, or one without names, takes no model and no name out of the picker", async () => {
  let data = [FLASH, { id: rows.FREE_ROWS[0].modelId, name: "SubQ Savant 1.4 Free 1210" }];
  const go = await modelsServer(() => [200, data]);
  const db = engineDb();
  const sync = async () => rows.reconcileGoRows(db, keys(2), { catalog: await catalogMod.fetchGoCatalog({ base: go.base, key: "fake-key" }) });
  const picker = () => db.prepare("select model_id, display_name, tooltip_data from model_configs where hidden = 0 order by model_id").all().map((r) => ({ ...r }));
  try {
    await sync();
    const before = picker();
    assert.deepEqual(before.map((r) => r.display_name), ["DeepSeek V4.1 Flash 1214", "SubQ Savant 1.4 Free 1210"]);
    for (const answer of [[], data.map(({ name, ...rest }) => rest)]) {
      data = answer;
      await sync();
      assert.deepEqual(picker(), before);
    }
  } finally { go.close(); }
});

console.log(`naming: ${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
