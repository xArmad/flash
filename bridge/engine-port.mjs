/**
 * The engine's service (control) port: where `/__byok-api__/...` answers.
 *
 * The engine stores the port it actually bound in its own settings
 * (`network_ports.service_port`). It binds the configured port when it can and
 * a random one when it cannot, then writes that back. Measured 2026-12-19
 * 01:00:25Z: a swap and the supervisor started two engines at once, the loser
 * fell back to :60576, survived, and every caller that typed `55613` (the goal
 * judge first) lost the engine; the goal paused with "the engine's external
 * API is off or has no key". One reader, so no caller types the number again.
 *
 * Read from the store, not the process table: an async SQLite read, no child
 * process (§74b), and it is the engine's own record of what it bound.
 */
import os from "node:os";
import path from "node:path";

export const DEFAULT_SERVICE_PORT = 55613;

export function engineDbPath(env = process.env) {
  return env.FLASH_DB || env.FLASH_DB_PATH || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
}

/** The port the engine bound, or the default when the store cannot be read. */
export async function engineServicePort(env = process.env) {
  const forced = Number(env.FLASH_SERVICE_PORT || env.FLASH_GOAL_DS_PORT);
  if (Number.isInteger(forced) && forced > 0 && forced < 65536) return forced;
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(engineDbPath(env), { readOnly: true });
    try {
      const row = db.prepare("SELECT value_json FROM service_settings WHERE setting_key = 'network_ports'").get();
      const port = Number(row ? JSON.parse(row.value_json)?.service_port : 0);
      if (Number.isInteger(port) && port > 0 && port < 65536) return port;
    } finally {
      db.close();
    }
  } catch {
    /* fall through to the default */
  }
  return DEFAULT_SERVICE_PORT;
}

export async function engineServiceBase(env = process.env) {
  return `http://127.0.0.1:${await engineServicePort(env)}`;
}
