/**
 * §86 2026-11-10 — refresh the Claude model list from Anthropic and reconcile
 * the two copies (byok picker rows, the panel snapshot).
 *
 *   node bridge\_sync_claude_models.mjs            # fetch + sync, print the result
 *   node bridge\_sync_claude_models.mjs --dry-run  # fetch + show what would change
 *
 * The panel's "Refresh models" button spawns it on demand (claude-accounts.mjs
 * /control/claude-models/refresh), and the provider host calls
 * `syncClaudeModels()` at boot and every CLAUDE_MODELS_REFRESH_MS (owner
 * 2026-12-14: a provider rename must reach the picker without anyone pressing
 * a button; the timer had lived in the removed slot, so after the slot went
 * nothing refreshed the list on its own). The byok store is opened read-write
 * only for the row reconcile; node:sqlite honours the store's WAL, so a
 * running engine keeps serving.
 *
 * Credential: the OAuth token Flash already holds (free GET), else a saved
 * Console key. Env for proofs: FLASH_BYOK_DB, FLASH_CLAUDE_MODELS_SNAPSHOT,
 * FLASH_ANTHROPIC_BASE (fake API), FLASH_OAUTH_AUTH.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fetchClaudeModels, GO_DISPLAY_NAME, GO_TASK_MODEL, syncByokRows, writeSnapshot } from "./claude-models.mjs";
import { AUTH_PATH as DEFAULT_OAUTH_AUTH } from "./claude-oauth-cache.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

async function credential(oauthAuth) {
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

/**
 * One fetch + reconcile. Never throws; `{ ok:false, error }` when there is no
 * credential or Anthropic did not answer, in which case nothing is written.
 */
export async function syncClaudeModels({ dry = false } = {}) {
  const byokDb = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
  const snapshot = process.env.FLASH_CLAUDE_MODELS_SNAPSHOT || path.join(process.env.FLASH_CLAUDE_ACCOUNTS || path.join(here, "claude-accounts"), "claude-models.json");
  // §152: the the engine agent's auth.json is gone; read the token Flash actually holds.
  const oauthAuth = process.env.FLASH_OAUTH_AUTH || DEFAULT_OAUTH_AUTH;
  const cred = await credential(oauthAuth);
  if (!cred) return { ok: false, code: 2, error: "no Claude credential (OAuth token or saved API key)" };
  const listed = await fetchClaudeModels(cred);
  if (!listed.ok) return { ok: false, code: 3, error: listed.error, status: listed.status, source: cred.source };
  const result = { ok: true, source: cred.source, count: listed.models.length, ids: listed.models.map((m) => m.id), byok: null, dry };
  // §91: model id -> picker row name (the row's hash), for every visible row.
  // Cursor labels a subagent's card by matching the Task's model string against
  // the rows' variant strings (`<row>[context=..,reasoning=..]`), so the host
  // needs the row name of the model a subagent runs on (claude-models.mjs
  // taskVariantModel).
  let rows = null;
  // §99: model id -> the picker's display name, so the Task menu names a model
  // the way the owner's UI does and still shows the id. Read from every
  // visible row, so the Go row's catalogue name (go-model-rows.mjs) reaches
  // the Task menu on this same refresh.
  let labels = null;
  if (fs.existsSync(byokDb)) {
    const db = new DatabaseSync(byokDb, { readOnly: dry });
    try {
      if (dry) {
        const have = new Set(db.prepare("select model_id from model_configs where model_id like 'claude-%' and hidden = 0").all().map((r) => r.model_id));
        result.byok = { wouldAdd: listed.models.map((m) => m.id).filter((id) => !have.has(id)), wouldHide: [...have].filter((id) => !listed.models.some((m) => m.id === id)) };
      } else {
        db.exec("PRAGMA busy_timeout = 5000");
        result.byok = syncByokRows(db, listed.models);
        // §100: only a row that still carries an old bridge nickname is
        // repaired; the catalogue name the row sync wrote is never overwritten.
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
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await syncClaudeModels({ dry: process.argv.includes("--dry-run") });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exit(result.code || 1);
}
