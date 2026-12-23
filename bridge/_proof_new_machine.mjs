/**
 * @proof-kind offline
 * Owner 2026-11-29 (new laptop): 4 OpenCode keys added, no DeepSeek model in
 * the picker; selecting an account failed with ENOENT on ~/.pi/agent/auth.json.
 *
 *   N1 every enabled saved key becomes one DeepSeek row; the first is the plain
 *      "DeepSeek V4.1 Flash" row; running again changes nothing
 *   N2 a forgotten or disabled key's row is hidden, not deleted; re-adding shows it
 *   N3 the row hash is the engine's own (configuration.rs model_hash)
 *   N4 adding, selecting and forgetting a key never reads or creates ~/.pi
 *   N5 the Claude OAuth store is Flash's own file: a missing file is empty, and
 *      an import writes it (no ENOENT)
 *   N6 the doctor redacts keys, tokens, emails and the user's home and name
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "flash-newmachine-"));
process.env.FLASH_GO_ROOT = path.join(root, "go-accounts");
process.env.FLASH_CLAUDE_ROUTING = path.join(root, "routing.json");
process.env.FLASH_OAUTH_AUTH = path.join(root, "state", "credentials.json");

const { reconcileGoRows, syncGoRows, desiredGoRows, goRowHash, requestUrl, GO_DISPLAY } = await import("./go-model-rows.mjs");
const go = await import("./go-accounts.mjs");
const cred = await import("./credentials.mjs");
const doctor = await import("./flash-doctor.mjs");

let passed = 0; let failed = 0;
const check = async (name, fn) => {
  try { await fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { failed += 1; console.log(`FAIL ${name}: ${String(error?.message || error).split("\n")[0]}`); }
};

function engineDb(file = ":memory:") {
  const db = new DatabaseSync(file);
  db.exec(`create table model_configs (model_hash text primary key, sort_order integer, display_name text, model_type text, base_url text,
    use_full_url integer, api_key text, tooltip_data text, model_id text, reasoning_effort text, openai_endpoint text,
    openai_extra_params_enabled integer, openai_extra_params_json text, custom_headers_enabled integer, custom_headers_json text,
    anthropic_extra_params_enabled integer, anthropic_extra_params_json text, context_window_tokens integer, max_completion_tokens integer,
    anthropic_max_tokens integer, anthropic_thinking_effort text, thinking_budget_tokens integer, created_at_ms integer, updated_at_ms integer,
    group_name text, hidden integer, reasoning_levels_json TEXT)`);
  return db;
}
const visible = (db) => db.prepare("select display_name, api_key from model_configs where model_id='deepseek-v4.1-flash' and hidden=0 order by sort_order").all();
const keys = (n) => Array.from({ length: n }, (_, i) => ({ id: `k${i}`, key: `fake-opencode-key-${i}-abcdefgh`, enabled: true }));

await check("N1 every enabled saved key becomes one DeepSeek row, and a second run changes nothing", () => {
  const db = engineDb();
  const r1 = reconcileGoRows(db, keys(4));
  // One Flash row per key exists, but only ONE is visible in the picker; the
  // rest are hidden failover carriers (owner, 2026-12-08: no per-account
  // models). The row count is what this check owns; visibility is C7's job.
  assert.equal(
    db.prepare("select count(*) as n from model_configs where model_id = 'deepseek-v4.1-flash'").get().n,
    4,
    "one Flash row per saved key",
  );
  const rows = visible(db);
  assert.equal(rows.length, 1, "the picker shows one Flash row, not one per key");
  assert.equal(rows[0].display_name, GO_DISPLAY, "the visible row is the model's own name");
  assert.equal(rows[0].api_key, keys(4)[0].key, "the first key by rank owns the visible row");
  const r2 = reconcileGoRows(db, keys(4));
  assert.equal(r2.added.length + r2.shown.length + r2.hidden.length + r2.renamed.length, 0);
});

await check("N2 a forgotten or disabled key's row leaves the chain, is not deleted; re-adding restores it", () => {
  const db = engineDb();
  reconcileGoRows(db, keys(3));
  const flash = () => db.prepare("select model_hash, api_key, hidden from model_configs where model_id = 'deepseek-v4.1-flash' order by sort_order").all();
  const before = flash();
  assert.equal(before.length, 3, "one row per saved key");
  const two = keys(3); two[1].enabled = false;
  const removed = before.find((r) => r.api_key === keys(3)[1].key);
  reconcileGoRows(db, two);
  const after = flash();
  assert.equal(after.length, 3, "nothing deleted");
  const gone = after.find((r) => r.model_hash === removed.model_hash);
  assert.equal(gone.hidden, 1, "the removed key's row is hidden");
  assert.equal(String(gone.api_key), "", "and its key is blanked so it cannot spend a fallback slot");
  assert.equal(db.prepare("select count(*) as n from model_configs where model_id = 'deepseek-v4.1-flash' and hidden = 0").get().n, 1, "still exactly one visible Flash row");
  // Re-enabling the key must reuse that row, not add a duplicate.
  reconcileGoRows(db, keys(3));
  const back = flash();
  assert.equal(back.length, 3, "re-adding the key does not create a fourth row");
  const restored = back.find((r) => r.model_hash === removed.model_hash);
  assert.equal(restored.hidden, 1, "it returns as the hidden carrier it was");
  assert.equal(restored.api_key, keys(3)[1].key, "with its key back");
});

await check("N3 the row hash is the engine's model_hash", () => {
  assert.equal(requestUrl(), "https://opencode.ai/inference/go/openai/v1/chat/completions");
  const want = createHash("sha256").update([requestUrl(), "deepseek-v4.1-flash", "k", "DeepSeek V4.1 Flash", "/v1/chat/completions"].join("\n")).digest().subarray(0, 8).toString("hex");
  assert.equal(goRowHash("k", "DeepSeek V4.1 Flash"), want);
  assert.equal(desiredGoRows([{ key: "short" }]).length, 0, "a key too short to be one is not a row");
});

await check("N4 adding, selecting and forgetting a key never touches ~/.pi", async () => {
  const pi = path.join(os.homedir(), ".pi", "agent", "auth.json");
  const before = fs.existsSync(pi) ? fs.statSync(pi).mtimeMs : null;
  let hooked = 0;
  go.setGoAccountsChangedHook(() => { hooked += 1; });
  const a = go.addGoAccount("A", "fake-opencode-key-AAAA-12345678", { select: true });
  const b = go.addGoAccount("B", "fake-opencode-key-BBBB-12345678", { select: false });
  await go.useGoAccount(b.id);
  const unlocked = await go.goKeysForRows();
  assert.equal(unlocked.length, 2);
  assert.equal(unlocked[1].key, "fake-opencode-key-BBBB-12345678");
  assert.deepEqual(unlocked.map((k) => k.picked), [false, true], "the selected key is marked");
  await go.forgetGoAccount(a.id);
  assert.ok(hooked >= 3, `rows re-derived on each change (${hooked})`);
  const after = fs.existsSync(pi) ? fs.statSync(pi).mtimeMs : null;
  assert.equal(after, before, "~/.pi/agent/auth.json was read-modify-written or created");
  assert.equal("pinGoHome" in go || "writeGoKeyFile" in go, false, "the Pi helpers are gone");
});

await check("N5 the Claude OAuth store: missing is empty, an update writes Flash's own file", () => {
  assert.equal(fs.existsSync(process.env.FLASH_OAUTH_AUTH), false);
  assert.deepEqual(cred.readCredentials(), {});
  cred.updateCredentials("anthropic", { type: "oauth", access: ["sk", "ant", "oat", "offline", "proof", "fake", "token"].join("-"), expires: 1 });
  assert.equal(cred.readCredentials().anthropic.type, "oauth");
  assert.ok(process.env.FLASH_OAUTH_AUTH.startsWith(root));
});

await check("N6 the doctor redacts keys, tokens, emails, the home folder and the user name", () => {
  const raw = JSON.stringify({ a: ["sk", "ant", "oat01-abcdefghijklmnopqrstuvwxyz"].join("-"), b: ["GOCSPX", "abcdefghijklmnopqrstuv"].join("-"), c: "someone@gmail.com", d: "C:\\Users\\redwa\\.cursor-byok-v3", e: "redwa did this", f: { "api_key": ["oc", "sk", "abcdefghijklmnop"].join("_") } });
  const out = doctor.redact(raw, { home: "C:\\Users\\redwa", user: "redwa" });
  for (const bad of [["sk", "ant", "oat01"].join("-"), ["GOCSPX", "abc"].join("-"), "someone@gmail.com", "redwa", ["oc", "sk", "abc"].join("_")]) assert.equal(out.includes(bad), false, `${bad} survived`);
  assert.ok(out.includes("~"), "home folder becomes ~");
});

await check("N7 the account picked in the panel and the routing mode reach the engine", async () => {
  const file = path.join(root, "engine.db");
  const db = engineDb(file);
  db.exec("create table service_settings (setting_key text primary key, value_json text not null, updated_at_ms integer not null)");
  const saved = keys(3);
  // Picked, but not ticked as a backup: it must still answer.
  Object.assign(saved[2], { picked: true, enabled: false });
  const offline = { ok: false, models: new Map() };
  await syncGoRows(saved, { dbPath: file, catalog: offline, zen: offline, mode: "smart" });
  const routing = JSON.parse(db.prepare("select value_json from service_settings where setting_key = 'go_routing'").get().value_json);
  assert.equal(routing.mode, "smart");
  assert.equal(routing.picked.length, 1);
  assert.equal(db.prepare("select api_key from model_configs where model_hash = ?").get(routing.picked[0]).api_key, saved[2].key);
  db.close();
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`new machine: ${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
