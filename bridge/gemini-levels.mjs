/**
 * The Gemini rows' reasoning levels, from the one place they are measured:
 * the Google transport's own `supportedLevels` (google-transport.mjs, measured
 * against the Antigravity gateway; the transport refuses any other level).
 * The picker and the Task menu therefore offer exactly what the transport will
 * send, and a model the transport does not know offers none.
 *
 * Owner 2026-12-15: "EVERY AI GETS ITS REAL CONTEXT AND EFFORTS." The window
 * a Gemini row stores is left as it is; it is never widened or narrowed here.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { supportedLevels } from "./google-transport.mjs";
import { levelsJson } from "./claude-models.mjs";

const ENGINE_DB = process.env.FLASH_BYOK_DB || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
const GOOGLE_BASE = /127\.0\.0\.1:8772/;

/** The stored levels a Gemini row should carry, or null. Default: high, the level the transport sends when none is named. */
export function geminiLevelsJson(modelId) {
  const levels = supportedLevels(String(modelId || ""));
  return levelsJson(levels, "high");
}

/** Bring every Gemini row's levels in line with the transport. Returns the hashes it changed. */
export function reconcileGeminiLevels(db, { now = Date.now() } = {}) {
  const rows = db.prepare("select model_hash, model_id, base_url, reasoning_levels_json from model_configs").all()
    .filter((row) => GOOGLE_BASE.test(String(row.base_url || "")));
  const set = db.prepare("update model_configs set reasoning_levels_json = ?, updated_at_ms = ? where model_hash = ?");
  const changed = [];
  for (const row of rows) {
    const want = geminiLevelsJson(row.model_id);
    if ((row.reasoning_levels_json ?? null) === want) continue;
    set.run(want, now, row.model_hash);
    changed.push(row.model_hash);
  }
  return changed;
}

export async function syncGeminiLevels({ dbPath = ENGINE_DB, log = () => {} } = {}) {
  if (!existsSync(dbPath)) return { ok: false, reason: "engine store not created yet" };
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const changed = reconcileGeminiLevels(db);
    if (changed.length) log(`gemini levels: ${changed.length} row(s) set from the transport`);
    return { ok: true, changed };
  } finally {
    db.close();
  }
}
