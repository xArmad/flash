/**
 * §106 2026-11-12 — one source for the Claude Desktop OAuth handoff.
 *
 * The transport owns the OAT in bridge/state/credentials.json. When it is absent or
 * expired, this module reads Claude Desktop's encrypted OAuth cache and writes
 * only `anthropic`; `opencode-go` and every other provider are preserved.
 * Expired, expiry-less, non-OAT, and refresh-less cache entries are rejected,
 * so the import cannot recreate the stale-token failure it repairs.
 *
 * The AES key is protected with Windows DPAPI. `readClaudeDesktopKey` unlocks
 * it through the async PowerShell helper, so the slot's event loop is never
 * blocked. `_claude_import_oauth.mjs` is the manual stdin-key CLI over this
 * same module; it is not a second importer.
 */
import { createDecipheriv } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { runPowerShellAsync } from "./claude-secret.mjs";
import { CREDENTIALS_PATH, readCredentials, writeCredentials } from "./credentials.mjs";

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CACHE_NAMES = ["oauth:tokenCacheV2", "oauth:tokenCache"];
export const OAUTH_EXPIRY_SKEW_MS = 60_000;

export const AUTH_PATH = CREDENTIALS_PATH;
const LOCAL_APPDATA = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
const CLAUDE_DATA = join(LOCAL_APPDATA, "Claude-Data", "claude_pzs8sxrjxfjjc");
export const CONFIG_PATHS = process.env.FLASH_CLAUDE_CONFIG
  ? [process.env.FLASH_CLAUDE_CONFIG]
  : [
      join(CLAUDE_DATA, "config.json"),
      join(LOCAL_APPDATA, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude", "config.json"),
    ];
export const LOCAL_STATE_PATH = join(CLAUDE_DATA, "Local State");
export const CLAUDE_COOKIE_DB = join(CLAUDE_DATA, "Network", "Cookies");

/**
 * The stored-auth rule used by the transport. It lives beside the cache rule so
 * both share one skew constant. The rules intentionally differ on a missing
 * expiry: a legacy stored auth entry is accepted, while a cache entry is not
 * because the importer cannot prove its freshness.
 */
export function isStoredOAuthUsable(auth, now = Date.now()) {
  const token = String(auth?.access || "");
  if (auth?.type !== "oauth" || !token.startsWith("sk-ant-oat")) return false;
  const expires = Number(auth?.expires);
  return !expires || expires > now + OAUTH_EXPIRY_SKEW_MS;
}

const UNPROTECT_KEY = `
Add-Type -AssemblyName System.Security
$protected = [Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())
$plain = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, 'CurrentUser')
[Convert]::ToBase64String($plain)
`;

/**
 * Decrypt one Chromium `v10` AES-256-GCM value. Returns null for a blob that
 * is not in the expected shape; authentication failures are thrown and the
 * caller reports an unreadable cache without exposing the blob.
 */
export function decodeCacheBlob(value, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("key-length");
  const blob = Buffer.from(String(value || ""), "base64");
  if (blob.length < 3 + 12 + 16 || blob.subarray(0, 3).toString() !== "v10") return null;
  const nonce = blob.subarray(3, 15);
  const tag = blob.subarray(blob.length - 16);
  const cipher = blob.subarray(15, blob.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(cipher), decipher.final()]).toString("utf8");
}

function describeEntry(cacheKey, entry, now, skewMs) {
  const token = String(entry?.token || "");
  const refresh = String(entry?.refreshToken || "");
  const expiresAt = Number(entry?.expiresAt);
  const shape = {
    cacheKey,
    fields: entry && typeof entry === "object" ? Object.keys(entry) : [],
    hasToken: Boolean(token),
    hasRefresh: Boolean(refresh),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
  };
  if (!token) return { ...shape, reason: "missing-token" };
  if (!token.startsWith("sk-ant-oat")) return { ...shape, reason: "not-oat" };
  if (!refresh) return { ...shape, reason: "missing-refresh" };
  if (!Number.isFinite(expiresAt)) return { ...shape, reason: "missing-expiry" };
  if (expiresAt <= now + skewMs) return { ...shape, reason: "expired" };
  return { ...shape, valid: true };
}

/**
 * Pick the newest unexpired inference OAT that also has a refresh token.
 * A missing or expired `expiresAt` is rejected rather than guessed: importing
 * an expired token would recreate the exact no-oat-token failure this path
 * repairs. The returned `entry` is private to the caller; `entries` is safe to
 * log (it never contains token or refresh values).
 */
export function selectCachedOAuth(cache, { now = Date.now(), skewMs = OAUTH_EXPIRY_SKEW_MS } = {}) {
  const entries = [];
  for (const [cacheKey, entry] of Object.entries(cache && typeof cache === "object" ? cache : {})) {
    entries.push(describeEntry(cacheKey, entry, now, skewMs));
  }
  const valid = entries.filter((entry) => entry.valid);
  const ranked = valid
    .map((entry) => ({ ...entry, value: cache[entry.cacheKey] }))
    .sort((a, b) => Number(b.expiresAt) - Number(a.expiresAt));
  const preferred = ranked.filter((entry) => entry.cacheKey.includes(CLIENT_ID) && /user:inference/i.test(entry.cacheKey));
  const chosen = preferred[0] || ranked[0] || null;
  return {
    chosen: chosen ? { cacheKey: chosen.cacheKey, token: String(chosen.value.token), refresh: String(chosen.value.refreshToken), expiresAt: Number(chosen.value.expiresAt) } : null,
    entries,
  };
}

/**
 * Import from one Claude Desktop config file. The caller supplies only the
 * decrypted cache key; this function never logs a token.
 */
export function importFromCacheFile({ key, configPath, authPath = AUTH_PATH, now = Date.now() } = {}) {
  if (!configPath || !existsSync(configPath)) {
    return { ok: false, reason: "config-not-found", configPath };
  }
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const report = { configPath, caches: {} };
  let selected = null;
  for (const name of CACHE_NAMES) {
    const raw = config[name];
    if (!raw) {
      report.caches[name] = { ok: false, reason: "cache-missing" };
      continue;
    }
    let text;
    try {
      text = decodeCacheBlob(raw, key);
    } catch {
      report.caches[name] = { ok: false, reason: "cache-unreadable" };
      continue;
    }
    if (!text) {
      report.caches[name] = { ok: false, reason: "cache-shape" };
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      report.caches[name] = { ok: false, reason: "cache-json" };
      continue;
    }
    const selection = selectCachedOAuth(parsed, { now });
    report.caches[name] = { ok: true, entries: selection.entries };
    if (!selected && selection.chosen) selected = selection.chosen;
  }
  if (!selected) return { ok: false, reason: "no-valid-token", ...report };

  // a missing file is an empty one (a machine that never ran the engine has none)
  const auth = readCredentials(authPath);
  const goBefore = JSON.stringify(auth["opencode-go"] ?? null);
  auth.anthropic = {
    type: "oauth",
    refresh: selected.refresh,
    access: selected.token,
    expires: selected.expiresAt,
  };
  writeCredentials(auth, authPath);
  const after = readCredentials(authPath);
  const goAfter = JSON.stringify(after["opencode-go"] ?? null);
  return {
    ok: true,
    ...report,
    goUntouched: goBefore === goAfter,
    type: after.anthropic?.type,
    expires: after.anthropic?.expires,
    accessLen: String(after.anthropic?.access || "").length,
    refreshLen: String(after.anthropic?.refresh || "").length,
    oat: String(after.anthropic?.access || "").includes("sk-ant-oat"),
  };
}

/**
 * Try each known config location. A stale first config must not hide a valid
 * token in the fallback path; every failure is summarized by reason only.
 */
export function importFromClaudeDesktopCache({ key, configPaths = CONFIG_PATHS, authPath = AUTH_PATH, now = Date.now() } = {}) {
  const attempts = [];
  for (const configPath of configPaths) {
    const result = importFromCacheFile({ key, configPath, authPath, now });
    if (result.ok) return result;
    attempts.push({ configPath, reason: result.reason });
  }
  return { ok: false, reason: "no-valid-token", attempts };
}

/**
 * Read the DPAPI-protected AES key from Chromium's Local State. PowerShell is
 * async and bounded; no `spawnSync` runs in the slot.
 */
export async function readClaudeDesktopKey({ localStatePath = LOCAL_STATE_PATH, timeoutMs = 10_000 } = {}) {
  const state = JSON.parse(readFileSync(localStatePath, "utf8"));
  const encoded = String(state?.os_crypt?.encrypted_key || "");
  if (!encoded) throw new Error("desktop-key-missing");
  const protectedKey = Buffer.from(encoded, "base64");
  if (protectedKey.subarray(0, 5).toString() !== "DPAPI") throw new Error("desktop-key-shape");
  const out = await runPowerShellAsync(UNPROTECT_KEY, protectedKey.subarray(5).toString("base64"), { timeoutMs });
  const key = Buffer.from(String(out || "").trim(), "base64");
  if (key.length !== 32) throw new Error("desktop-key-length");
  return key;
}

/**
 * End-to-end import for the live transport: unlock the key, then choose an
 * unexpired cache token. Errors carry a short reason, never a token value.
 */
export async function importFreshClaudeOAuth({ authPath = AUTH_PATH, configPaths = CONFIG_PATHS, localStatePath = LOCAL_STATE_PATH, now = Date.now(), timeoutMs = 10_000 } = {}) {
  const key = await readClaudeDesktopKey({ localStatePath, timeoutMs });
  return importFromClaudeDesktopCache({ key, configPaths, authPath, now });
}
