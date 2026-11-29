/**
 * @proof-kind offline
 * @proof-timeout 30000
 * §106 2026-11-12 — an expired Desktop cache token must never be imported.
 *
 * Drives the shared importer with synthetic v10 AES-GCM blobs: no DPAPI, no
 * network, no owner auth file. The final live 8766 turn is the separate proof
 * that the transport uses the imported token.
 */
import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  importFromCacheFile,
  importFromClaudeDesktopCache,
  isStoredOAuthUsable,
  selectCachedOAuth,
} from "./claude-oauth-cache.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "s106-oauth-"));
const key = Buffer.alloc(32, 7);
const now = 1_800_000_000_000;
const authPath = path.join(root, "auth.json");
const expiredConfig = path.join(root, "expired.json");
const validConfig = path.join(root, "valid.json");
const fallbackConfig = path.join(root, "fallback.json");
const missingConfig = path.join(root, "missing.json");
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

function seal(value, aesKey = key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", aesKey, nonce);
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([Buffer.from("v10"), nonce, body, cipher.getAuthTag()]).toString("base64");
}

function cacheFile(file, cache) {
  writeFileSync(file, JSON.stringify({
    "oauth:tokenCacheV2": seal(cache),
    "oauth:tokenCache": seal({}),
  }));
}

function seedAuth() {
  writeFileSync(authPath, JSON.stringify({
    "opencode-go": { type: "api_key", key: "go-untouched" },
    anthropic: { type: "oauth", access: "old-token", refresh: "old-refresh", expires: 1 },
  }, null, 2) + "\n");
}

const expiredEntry = {
  token: "sk-ant-oat-expired-proof",
  refreshToken: "refresh-expired",
  // Past for both the fixed test clock and the CLI's real Date.now().
  expiresAt: Math.min(now, Date.now()) - 1_000,
};
const validEntry = {
  token: "sk-ant-oat-valid-proof",
  refreshToken: "refresh-valid",
  expiresAt: now + 86_400_000,
};
const noExpiryEntry = {
  token: "sk-ant-oat-no-expiry-proof",
  refreshToken: "refresh-no-expiry",
};
const keyName = "acct:user|9d1c250a-e61b-44d9-88ed-5944d1962f5e:device:https://api.anthropic.com:user:inference";

check("P1 expired cache entry is classified as expired",
  selectCachedOAuth({ [keyName]: expiredEntry }, { now }).chosen === null
    && selectCachedOAuth({ [keyName]: expiredEntry }, { now }).entries[0]?.reason === "expired");

check("P2 entry without expiry is rejected, not guessed",
  selectCachedOAuth({ [keyName]: noExpiryEntry }, { now }).entries[0]?.reason === "missing-expiry");

check("P3 valid entry is selected",
  selectCachedOAuth({ [keyName]: validEntry }, { now }).chosen?.token === validEntry.token);

cacheFile(expiredConfig, { [keyName]: expiredEntry });
seedAuth();
const expiredImport = importFromCacheFile({ key, configPath: expiredConfig, authPath, now });
check("P4 expired-only import fails without touching auth",
  expiredImport.ok === false
    && expiredImport.reason === "no-valid-token"
    && JSON.parse(readFileSync(authPath, "utf8")).anthropic.access === "old-token");

cacheFile(validConfig, { [keyName]: validEntry });
const validImport = importFromCacheFile({ key, configPath: validConfig, authPath, now });
const afterValid = JSON.parse(readFileSync(authPath, "utf8"));
check("P5 valid import writes only anthropic and preserves opencode-go",
  validImport.ok === true
    && validImport.goUntouched === true
    && afterValid.anthropic.access === validEntry.token
    && afterValid["opencode-go"].key === "go-untouched");

check("P6 import report never contains a token",
  !JSON.stringify(validImport).includes(validEntry.token)
    && !JSON.stringify(validImport).includes(validEntry.refreshToken));

cacheFile(fallbackConfig, { [keyName]: validEntry });
seedAuth();
const fallbackImport = importFromClaudeDesktopCache({
  key,
  configPaths: [expiredConfig, missingConfig, fallbackConfig],
  authPath,
  now,
});
check("P7 fallback config is used after an expired/missing first config",
  fallbackImport.ok === true
    && fallbackImport.configPath === fallbackConfig
    && JSON.parse(readFileSync(authPath, "utf8")).anthropic.access === validEntry.token);

seedAuth();
const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, "_claude_import_oauth.mjs")], {
  input: key.toString("base64"),
  env: { ...process.env, FLASH_CLAUDE_CONFIG: expiredConfig, FLASH_OAUTH_AUTH: authPath },
  encoding: "utf8",
});
check("P8 the CLI rejects an expired-only cache and leaves auth alone",
  cli.status === 2
    && JSON.parse(readFileSync(authPath, "utf8")).anthropic.access === "old-token"
    && !String(cli.stdout || "").includes(expiredEntry.token)
    && !String(cli.stdout || "").includes(expiredEntry.refreshToken),
  `exit=${cli.status} out=${String(cli.stdout || "").replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 240)}`);

const storedToken = "sk-ant-oat-stored-proof";
check("P9 the transport and cache share one expiry rule",
  isStoredOAuthUsable({ type: "oauth", access: storedToken, expires: now + 120_000 }, now) === true
    && isStoredOAuthUsable({ type: "oauth", access: storedToken, expires: now + 1_000 }, now) === false
    && isStoredOAuthUsable({ type: "oauth", access: storedToken }, now) === true
    && isStoredOAuthUsable({ type: "api_key", access: storedToken, expires: now + 120_000 }, now) === false);

console.log(`§106 oauth import: ${checks.filter(Boolean).length}/${checks.length} passed`);
rmSync(root, { recursive: true, force: true });
process.exitCode = checks.every(Boolean) ? 0 : 1;
