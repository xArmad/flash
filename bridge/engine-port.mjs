/**
 * The ports the engine bound: `service`, where `/__byok-api__/...` answers, and
 * `proxy`, the one Cursor's `http.proxy` must name.
 *
 * The engine stores what it actually bound in its own settings
 * (`network_ports`). It binds the configured port when it can and a random one
 * when it cannot, then writes that back. Measured 2026-12-19 01:00:25Z: a swap
 * and the supervisor started two engines at once, the loser fell back to
 * :60576, survived, and every caller that typed a port (the goal judge first)
 * lost the engine. One reader, so no caller types the number again.
 *
 * Read from the store, not the process table: an async SQLite read, no child
 * process (§74b), and it is the engine's own record of what it bound.
 */
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** What the engine binds before it has a store (`store/settings.rs` NetworkPorts). */
export const DEFAULT_PORTS = Object.freeze({ service: 56374, proxy: 54370 });

export function engineDbPath(env = process.env) {
  return env.FLASH_DB || env.FLASH_DB_PATH || path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
}

const port = (value) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number < 65536 ? number : 0;
};

/** The ports the engine recorded, or its defaults when the store cannot be read. */
export async function engineBoundPorts(env = process.env) {
  let recorded = {};
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(engineDbPath(env), { readOnly: true });
    try {
      const row = db.prepare("SELECT value_json FROM service_settings WHERE setting_key = 'network_ports'").get();
      recorded = row ? JSON.parse(row.value_json) || {} : {};
    } finally {
      db.close();
    }
  } catch {
    /* the defaults below */
  }
  return {
    service: port(env.FLASH_SERVICE_PORT || env.FLASH_GOAL_DS_PORT) || port(recorded.service_port) || DEFAULT_PORTS.service,
    proxy: port(env.FLASH_PROXY_PORT) || port(recorded.proxy_port) || DEFAULT_PORTS.proxy,
  };
}

export async function engineServicePort(env = process.env) {
  return (await engineBoundPorts(env)).service;
}

export async function engineServiceBase(env = process.env) {
  return `http://127.0.0.1:${await engineServicePort(env)}`;
}

// flash.ps1 and flash-selfheal.ps1 read the ports from here.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await engineBoundPorts()));
}
