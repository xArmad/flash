/**
 * §86 2026-11-10 — refresh the Claude model list from Anthropic and reconcile
 * the two copies (byok picker rows, the panel snapshot).
 *
 *   node bridge\_sync_claude_models.mjs            # fetch + sync, print the result
 *   node bridge\_sync_claude_models.mjs --dry-run  # fetch + show what would change
 *
 * Runs as its own process; the panel's "Refresh models" button spawns it on
 * demand (claude-accounts.mjs /control/claude-models/refresh). The byok store
 * is opened read-write only for the row reconcile; node:sqlite honours the
 * store's WAL, so a running engine keeps serving.
 *
 * Credential: the OAuth token Flash already holds (free GET), else a saved
 * Console key. Env for proofs: FLASH_BYOK_DB, FLASH_CLAUDE_MODELS_SNAPSHOT,
 * FLASH_ANTHROPIC_BASE (fake API), FLASH_OAUTH_AUTH.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fetchClaudeModels, GO_DISPLAY_NAME, GO_TASK_MODEL, syncByokRows, writeSnapshot } from "./claude-models.mjs";
import { AUTH_PATH as DEFAULT_OAUTH_AUTH } from "./claude-oauth-cache.mjs";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const dry = process.argv.includes("--dry-run");
const byokDb = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
const snapshot = process.env.FLASH_CLAUDE_MODELS_SNAPSHOT || path.join(process.env.FLASH_CLAUDE_ACCOUNTS || path.join(here, "claude-accounts"), "claude-models.json");
// §152: the the engine agent's auth.json is gone; read the token Flash actually holds.
const oauthAuth = process.env.FLASH_OAUTH_AUTH || DEFAULT_OAUTH_AUTH;

async function credential() {
  try {
    const auth = JSON.parse(fs.readFileSync(oauthAuth, "utf8")).anthropic || {};
    if (auth.type === "oauth" && String(auth.access || "").startsWith("sk-ant-oat") && Number(auth.expires) > Date.now() + 60_000) return { oauth: auth.access, source: "oauth" };
  } catch { /* no token */ }
  try {
    const accounts = await import("./claude-accounts.mjs");
    const rows = accounts.listSavedAccounts?.() || [];
    const api = rows.find((r) => r.kind === "api" && r.enabled !== false && !r.signedOut);
    if (api && accounts.readClaudeApiKey) return { apiKey: await accounts.readClaudeApiKey(api.id), source: `api-key:${api.id}` };
  } catch { /* no key */ }
  return null;
}

const cred = await credential();
if (!cred) {
  console.log(JSON.stringify({ ok: false, error: "no Claude credential (OAuth token or saved API key)" }));
  process.exit(2);
}
const listed = await fetchClaudeModels(cred);
if (!listed.ok) {
  console.log(JSON.stringify({ ok: false, error: listed.error, status: listed.status, source: cred.source }));
  process.exit(3);
}
const result = { ok: true, source: cred.source, count: listed.models.length, ids: listed.models.map((m) => m.id), byok: null, dry };
// §91: model id -> picker row name (the row's hash), for every visible row.
// Cursor labels a subagent's card by matching the Task's model string against
// the rows' variant strings (`<row>[context=..,reasoning=..]`), so the host
// needs the row name of the model a subagent runs on (claude-models.mjs
// taskVariantModel).
let rows = null;
// §99: model id -> the picker's display name, so the Task menu names a model
// the way the owner's UI does (DeepSeek V4.1 Flash, Sonnet 5.5) and still
// shows the id.
let labels = null;
if (fs.existsSync(byokDb)) {
  const db = new DatabaseSync(byokDb, { readOnly: dry });
  try {
    if (dry) {
      const have = new Set(db.prepare("select model_id from model_configs where model_id like 'claude-%' and hidden = 0").all().map((r) => r.model_id));
      result.byok = { wouldAdd: listed.models.map((m) => m.id).filter((id) => !have.has(id)), wouldHide: [...have].filter((id) => !listed.models.some((m) => m.id === id)) };
    } else {
      result.byok = syncByokRows(db, listed.models);
      // §100: the Go row keeps the model's own name, never a bridge nickname.
      // 2026-12-08: that name is written by the row sync (go-model-rows.mjs)
      // from the provider's catalogue, so this refresh no longer forces the
      // offline fallback over it. Forcing it would replace "DeepSeek V4.1
      // Flash 1017" with a shorter guess on every Claude refresh.
      // Only a row that still carries an old bridge nickname is repaired.
      try {
        db.prepare("update model_configs set display_name = ?, updated_at_ms = ? where model_id = ? and display_name in ('Pi Flash', 'Pi Flash Max')")
          .run(GO_DISPLAY_NAME, Date.now(), GO_TASK_MODEL);
      } catch { /* an older store without the column */ }
    }
    const visible = db.prepare("select model_id, model_hash, display_name from model_configs where hidden = 0 order by sort_order desc").all();
    rows = Object.fromEntries(visible.map((r) => [r.model_id, r.model_hash]));
    labels = Object.fromEntries(visible.map((r) => [r.model_id, r.display_name]));
  } finally {
    db.close();
  }
} else {
  result.byok = { error: `no byok store at ${byokDb}` };
}
if (!dry) {
  writeSnapshot(snapshot, { models: listed.models, source: cred.source, status: listed.status, error: "", synced: { byok: result.byok }, rows, labels });
}
console.log(JSON.stringify(result));
