/**
 * Freebuff Desktop account access for the Freebuff transport (port 8773).
 *
 * Everything here was learned from the installed Freebuff Desktop 0.0.213
 * (resources/orchestrator/orchestrator.js) and confirmed with a live desktop-
 * shaped request on 2026-12-27 (HTTP 200, real usage):
 *
 *   - sign-in: %USERPROFILE%\.config\freebuff-desktop\state.json holds the
 *     installId; state.json.auth-secrets.json holds AES-256-GCM entries whose
 *     key is DPAPI-protected in %APPDATA%\Freebuff\Local State (Electron
 *     os_crypt.encrypted_key). `auth/<hash>` = { token, user }, and
 *     `auth/sha256("freebuff-device-key:v1")` = the Ed25519 device key with
 *     its per-user registration keyId.
 *   - device signature: six lines joined with "\n":
 *       freebuff-device-v1 / METHOD / path / tsMs / sha256(body) / fetchId
 *     sent as x-freebuff-device-key/-ts/-sig (Ed25519, base64url).
 *   - catalog: GET /api/v1/freebuff/models (first fetch unsigned) returns rows
 *     with key, handle, displayName, access, contextWindow, efforts,
 *     defaultEffort, reasoningEffort, sortOrder and a fetchId every request
 *     carries.
 *   - sessions: POST /api/v1/freebuff/session/admission (model handle, instance
 *     UUID, wallet-spend-limit session, purchase continuity) returns
 *     { status: "active", instanceId, admittedAt, expiresAt, ... }; an active
 *     session is renewed by admitting the same instanceId with
 *     x-freebuff-session-renewal-id; DELETE /api/v1/freebuff/session ends it.
 *   - agent runs: POST /api/v1/agent-runs START { action, agentId:
 *     freebuff-desktop-thread-local-v3, ancestorRunIds: [] } -> { runId };
 *     FINISH { action, runId, status, totalSteps, directCredits, totalCredits }.
 *   - chat: POST /api/v1/chat/completions, streamed SSE, signed, with the
 *     bundled Bun's user agent.
 *
 * The HTTP calls run under Freebuff Desktop's own bundled Bun
 * (resources/bun/bun.exe) through freebuff-upstream.mjs: Node's fetch does not
 * pass Freebuff's client gate. Nothing here logs or returns the token.
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runPowerShellAsync } from "./claude-secret.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "freebuff-upstream.mjs");

export const FREEBUFF_API_BASE = "https://www.codebuff.com";
export const FREE_BUFF_HOME =
  process.env.FLASH_FREEBUFF_HOME || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "@codebufffreebuff-desktop");
const RESOURCES_DIR = path.join(FREE_BUFF_HOME, "resources");
const ASAR_FILE = path.join(RESOURCES_DIR, "app.asar");
export const FREE_BUFF_BUN = process.env.FLASH_FREEBUFF_BUN || path.join(RESOURCES_DIR, "bun", "bun.exe");
const STATE_DIR = path.join(os.homedir(), ".config", "freebuff-desktop");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const SECRETS_FILE = `${STATE_FILE}.auth-secrets.json`;
const CATALOG_TTL_MS = 25 * 60 * 1000;
const TELEMETRY_TTL_MS = 60 * 1000;
const DEVICE_KEY_ENTRY = `auth/${crypto.createHash("sha256").update("freebuff-device-key:v1").digest("hex")}`;
// The AI SDK provider string Desktop 0.0.213 sends (its bundled provider-utils version).
const SDK_UA = "ai-sdk/openai-compatible/0.0.0-test/codebuff ai-sdk/provider-utils/3.0.25";

/** Does this PC have a Freebuff Desktop sign-in vault at all? Never touches DPAPI. */
export function hasFreebuffVault() {
  return existsSync(SECRETS_FILE) && existsSync(STATE_FILE);
}

/** Strip anything secret from text that may be logged or returned. */
export function redactFreebuff(text, account = null) {
  let out = String(text ?? "");
  for (const secret of [account?.token, account?.keyId]) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]").slice(0, 800);
}

/** Freebuff Desktop's own version, from app.asar's package.json (never typed). */
let desktopCache = null;
export function desktopInfo() {
  if (desktopCache) return desktopCache;
  let fd = 0;
  try {
    fd = openSync(ASAR_FILE, "r");
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    const headerPickleSize = head.readUInt32LE(4);
    const jsonSize = head.readUInt32LE(12);
    if (!headerPickleSize || !jsonSize || jsonSize > 8 * 1024 * 1024) throw new Error("bad asar header");
    const json = Buffer.alloc(jsonSize);
    readSync(fd, json, 0, jsonSize, 16);
    const entry = JSON.parse(json.toString("utf8"))?.files?.["package.json"];
    if (!entry || typeof entry.offset === "undefined") throw new Error("no package.json in asar");
    const pkgBuf = Buffer.alloc(Number(entry.size));
    readSync(fd, pkgBuf, 0, Number(entry.size), 8 + headerPickleSize + Number(entry.offset));
    const pkg = JSON.parse(pkgBuf.toString("utf8"));
    if (!pkg?.version) throw new Error("no version in package.json");
    desktopCache = { version: String(pkg.version), name: String(pkg.name || "") };
    return desktopCache;
  } catch {
    throw new Error("Freebuff Desktop is not installed here (resources/app.asar missing or unreadable). Install and sign in to Freebuff Desktop first.");
  } finally {
    if (fd) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

// DPAPI unlock of the Electron os_crypt key, same store the desktop app uses.
const DPAPI_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$ls = Get-Content (Join-Path $env:APPDATA 'Freebuff\\Local State') -Raw | ConvertFrom-Json
$enc = [Convert]::FromBase64String($ls.os_crypt.encrypted_key)
if ([Text.Encoding]::ASCII.GetString($enc,0,5) -ne 'DPAPI') { throw 'not DPAPI-prefixed' }
$key = [System.Security.Cryptography.ProtectedData]::Unprotect($enc[5..($enc.Length-1)], $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($key)
`;
let keyPromise = null;
function vaultKey({ fresh = false } = {}) {
  if (!keyPromise || fresh) {
    keyPromise = runPowerShellAsync(DPAPI_SCRIPT, "", { timeoutMs: 20_000 })
      .then((out) => {
        const key = Buffer.from(String(out || "").trim(), "base64");
        if (key.length !== 32) throw new Error("unexpected key length");
        return key;
      })
      .catch((error) => {
        keyPromise = null;
        throw new Error(`Freebuff Desktop's vault key could not be unlocked (${String(error?.message || error).slice(0, 120)}). Open Freebuff Desktop and sign in again.`);
      });
  }
  return keyPromise;
}

function decryptVaultEntry(key, value) {
  const blob = Buffer.from(value, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, blob.subarray(3, 15));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([decipher.update(blob.subarray(15, blob.length - 16)), decipher.final()]).toString("utf8");
}

let accountCache = null;

/**
 * The signed-in Freebuff Desktop account: token, user, installId, device key
 * and Desktop version. Cached until the vault file changes on disk.
 */
export async function loadAccount({ fresh = false } = {}) {
  let stat;
  try {
    stat = statSync(SECRETS_FILE);
  } catch {
    throw new Error("No Freebuff Desktop sign-in found. Sign in with Freebuff Desktop first.");
  }
  if (!fresh && accountCache && accountCache.mtimeMs === stat.mtimeMs) return accountCache.account;
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    const secrets = JSON.parse(readFileSync(SECRETS_FILE, "utf8"));
    const key = await vaultKey({ fresh });
    let tokenObj = null;
    let device = null;
    for (const [name, value] of Object.entries(secrets || {})) {
      if (!name.startsWith("auth/") || typeof value !== "string") continue;
      let parsed;
      try {
        parsed = JSON.parse(decryptVaultEntry(key, value));
      } catch {
        continue;
      }
      if (name === DEVICE_KEY_ENTRY) device = parsed;
      else if (parsed && typeof parsed.token === "string" && parsed.user && typeof parsed.user.id === "string") tokenObj = parsed;
    }
    if (!tokenObj) throw new Error("Freebuff Desktop has no saved sign-in token. Open Freebuff Desktop and sign in.");
    const userId = tokenObj.user.id;
    const keyId = device?.registrations?.[`${FREEBUFF_API_BASE} user:${userId}`] || "";
    if (!device?.privateKey || !keyId) throw new Error("Freebuff Desktop has not registered its device key for this sign-in. Open Freebuff Desktop once.");
    const account = {
      token: tokenObj.token,
      userId,
      email: String(tokenObj.user.email || ""),
      name: String(tokenObj.user.name || ""),
      installId: String(state.installId || ""),
      keyId,
      privateKey: crypto.createPrivateKey({ key: Buffer.from(device.privateKey, "base64url"), format: "der", type: "pkcs8" }),
      clientVersion: desktopInfo().version,
    };
    accountCache = { mtimeMs: stat.mtimeMs, account };
    return account;
  } catch (error) {
    if (error instanceof Error && /Freebuff Desktop/.test(error.message)) throw error;
    throw new Error(`Freebuff Desktop's vault could not be read: ${String(error?.message || error).slice(0, 140)}`);
  }
}

/** The six-line device signature payload, Ed25519 signed (base64url). */
export function deviceHeaders(account, method, pathname, body, fetchId) {
  const ts = Date.now();
  const bodyHash = crypto.createHash("sha256").update(body ?? "", "utf8").digest("hex");
  const payload = ["freebuff-device-v1", String(method).toUpperCase(), pathname, String(ts), bodyHash, fetchId ?? ""].join("\n");
  return {
    "x-freebuff-device-key": account.keyId,
    "x-freebuff-device-ts": String(ts),
    "x-freebuff-device-sig": crypto.sign(null, Buffer.from(payload, "utf8"), account.privateKey).toString("base64url"),
  };
}

function timeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

let bunVersionPromise = null;
/** The bundled Bun's real version, for the user agent. */
function bunVersion() {
  if (!bunVersionPromise) {
    bunVersionPromise = new Promise((resolve, reject) => {
      let out = "";
      let done = false;
      let child;
      try {
        child = spawn(FREE_BUFF_BUN, ["--version"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        bunVersionPromise = null;
        reject(new Error(`Freebuff Desktop's Bun is missing at ${FREE_BUFF_BUN}: ${error?.message || error}`));
        return;
      }
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill(); } catch { /* gone */ }
        bunVersionPromise = null;
        reject(new Error("Freebuff Desktop's Bun did not report its version in time."));
      }, 10_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("error", (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        bunVersionPromise = null;
        reject(new Error(`Freebuff Desktop's Bun is missing at ${FREE_BUFF_BUN}: ${error?.message || error}`));
      });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const version = out.trim().split(/\r?\n/)[0] || "";
        if (code === 0 && version) resolve(version);
        else {
          bunVersionPromise = null;
          reject(new Error("Freebuff Desktop's Bun did not report its version."));
        }
      });
    });
  }
  return bunVersionPromise;
}

/** The three-part AI SDK user agent with the bundled Bun's version. */
export async function chatUserAgent() {
  return `${SDK_UA} runtime/bun/${await bunVersion()}`;
}

/**
 * Start one upstream call in the bundled Bun. Resolves its head as
 * { status, headers }; bodyStream() yields the raw body bytes.
 */
function startBunJob(job, { timeoutMs = 60_000 } = {}) {
  if (!existsSync(FREE_BUFF_BUN)) throw new Error(`Freebuff Desktop's Bun is missing at ${FREE_BUFF_BUN}.`);
  const child = spawn(FREE_BUFF_BUN, [HELPER], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  child.stdin.on("error", () => { /* the helper may exit before reading */ });
  child.stdin.end(JSON.stringify({ ...job, timeoutMs }));
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { if (stderr.length < 4000) stderr += chunk; });

  let headerDone = false;
  let ended = false;
  let failure = null;
  let buffer = Buffer.alloc(0);
  const queue = [];
  let wake = null;
  let resolveHead = null;
  let rejectHead = null;
  const head = new Promise((resolve, reject) => {
    resolveHead = resolve;
    rejectHead = reject;
  });
  head.catch(() => { /* observed through await */ });

  const nudge = () => {
    if (wake) {
      const fn = wake;
      wake = null;
      fn();
    }
  };
  const fail = (error) => {
    if (!failure) failure = error;
    if (!headerDone) {
      headerDone = true;
      rejectHead(error);
    }
    if (!ended) {
      ended = true;
      nudge();
    }
  };

  child.stdout.on("data", (chunk) => {
    if (headerDone) {
      queue.push(chunk);
      nudge();
      return;
    }
    buffer = Buffer.concat([buffer, chunk]);
    const nl = buffer.indexOf(10);
    if (nl < 0) {
      if (buffer.length > 1_000_000) fail(new Error("Freebuff upstream sent an oversized answer header."));
      return;
    }
    const line = buffer.subarray(0, nl).toString("utf8");
    buffer = buffer.subarray(nl + 1);
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      fail(new Error("Freebuff upstream sent an unreadable answer header."));
      return;
    }
    if (parsed.error) {
      fail(new Error(redactFreebuff(String(parsed.error)).slice(0, 300)));
      return;
    }
    headerDone = true;
    resolveHead({ status: Number(parsed.status) || 0, headers: parsed.headers || {} });
    if (buffer.length) {
      queue.push(buffer);
      buffer = Buffer.alloc(0);
      nudge();
    }
  });
  child.on("error", (error) => fail(new Error(`Freebuff upstream helper failed: ${error?.message || error}`)));
  child.on("close", (code) => {
    if (!headerDone) fail(new Error(`Freebuff upstream helper exited (${code}) ${redactFreebuff(stderr).slice(0, 200)}`.trim()));
    if (code === 0) {
      if (!ended) {
        ended = true;
        nudge();
      }
    } else {
      fail(new Error(`Freebuff upstream helper exited (${code}) ${redactFreebuff(stderr).slice(0, 200)}`.trim()));
    }
  });

  async function* bodyStream() {
    for (;;) {
      if (queue.length) {
        yield queue.shift();
        continue;
      }
      if (ended) {
        if (failure) throw failure;
        return;
      }
      await new Promise((resolve) => { wake = resolve; });
    }
  }
  async function readAll() {
    const parts = [];
    for await (const chunk of bodyStream()) parts.push(chunk);
    return Buffer.concat(parts);
  }
  const abort = () => {
    try { child.kill(); } catch { /* already gone */ }
  };
  return { head, bodyStream, readAll, abort };
}

/** One buffered upstream JSON call through the bundled Bun. */
async function bunJson({ method = "GET", path: pathname, headers, body, timeoutMs = 30_000 }) {
  const job = startBunJob({ url: `${FREEBUFF_API_BASE}${pathname}`, method, headers, body }, { timeoutMs });
  try {
    const head = await job.head;
    const text = (await job.readAll()).toString("utf8");
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: head.status, headers: head.headers, text, json };
  } catch (error) {
    job.abort();
    throw error;
  }
}

// ---- catalog ------------------------------------------------------------------

let catalogCache = null;

/** GET /api/v1/freebuff/models (first fetch unsigned), cached 25 minutes. */
export async function getCatalog({ account = null, force = false } = {}) {
  if (!force && catalogCache && Date.now() - catalogCache.fetchedAt < CATALOG_TTL_MS) return catalogCache;
  const acct = account || (await loadAccount());
  const res = await bunJson({
    method: "GET",
    path: "/api/v1/freebuff/models",
    headers: { Authorization: `Bearer ${acct.token}`, "x-freebuff-catalog-protocol": "1", "x-freebuff-client": "desktop" },
    timeoutMs: 20_000,
  });
  if (res.status !== 200 || !res.json || !Array.isArray(res.json.rows) || typeof res.json.fetchId !== "string" || !res.json.fetchId) {
    if (catalogCache && !force) return catalogCache;
    throw new Error(`Freebuff model catalog failed (${res.status}): ${redactFreebuff(res.text, acct).slice(0, 180)}`);
  }
  const rows = res.json.rows.filter((row) => row && typeof row.key === "string" && row.key);
  catalogCache = {
    fetchId: res.json.fetchId,
    rows,
    byKey: new Map(rows.map((row) => [row.key, row])),
    fetchedAt: Date.now(),
    refreshAt: Number(res.json.refreshAt) || 0,
    version: String(res.json.version || ""),
  };
  return catalogCache;
}

/** The last catalog this process fetched (or null). */
export function catalogCached() {
  return catalogCache;
}

/** Public catalog facts for the control panel (no handles' secrets: handles are public ids). */
export function catalogSummary() {
  const cat = catalogCache;
  if (!cat) return { at: "", version: "", rows: [] };
  return {
    at: new Date(cat.fetchedAt).toISOString(),
    version: cat.version,
    rows: cat.rows.map((row) => ({
      key: row.key,
      displayName: String(row.displayName || row.key),
      access: String(row.access || ""),
      contextWindow: Number.isFinite(Number(row.contextWindow)) && Number(row.contextWindow) > 0 ? Number(row.contextWindow) : null,
      efforts: Array.isArray(row.efforts) ? row.efforts.filter((e) => typeof e === "string") : [],
      defaultEffort: typeof row.defaultEffort === "string" ? row.defaultEffort : null,
      premium: row.premium === true,
      sortOrder: Number(row.sortOrder) || 0,
    })),
  };
}

// ---- sessions -----------------------------------------------------------------

/** GET /api/v1/freebuff/session, signed; returns the parsed session state. */
export async function sessionStatus(account, catalog) {
  const pathname = "/api/v1/freebuff/session";
  const cat = catalog || (await getCatalog({ account }));
  const res = await bunJson({
    method: "GET",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client": "desktop",
      "x-fb-timezone": timeZone(),
      "x-freebuff-install-id": account.installId,
      "x-freebuff-client-version": account.clientVersion,
      "x-freebuff-multi-session": "1",
      "x-freebuff-include-unused-rate-limits": "1",
      "x-freebuff-catalog-fetch": cat.fetchId,
      ...deviceHeaders(account, "GET", pathname, "", cat.fetchId),
    },
    timeoutMs: 20_000,
  });
  return { status: res.status, json: res.json, text: res.text };
}

/** GET /api/v1/freebuff/usage-summary. */
export async function usageSummary(account) {
  const res = await bunJson({
    method: "GET",
    path: "/api/v1/freebuff/usage-summary",
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client": "desktop",
      "x-freebuff-client-version": account.clientVersion,
      "x-freebuff-install-id": account.installId,
    },
    timeoutMs: 20_000,
  });
  return { status: res.status, json: res.json, text: res.text };
}

/**
 * POST /api/v1/freebuff/session/admission: a new session, or (with renewalId)
 * a renewal of the same instanceId. Returns { httpStatus, json, text }.
 */
export async function admitSession(account, { handle, instanceId, renewalId = "", catalog }) {
  const pathname = "/api/v1/freebuff/session/admission";
  const res = await bunJson({
    method: "POST",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-fb-timezone": timeZone(),
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client": "desktop",
      "x-freebuff-install-id": account.installId,
      "x-freebuff-client-version": account.clientVersion,
      "x-freebuff-model": handle,
      "x-freebuff-wallet-spend-limit": "session",
      "x-freebuff-instance-id": instanceId,
      "x-freebuff-purchase-continuity": "1",
      ...(renewalId ? { "x-freebuff-session-renewal-id": renewalId } : { "x-freebuff-desktop-attempt-id": crypto.randomUUID() }),
      "x-freebuff-multi-session": "1",
      "x-freebuff-catalog-fetch": catalog.fetchId,
      ...deviceHeaders(account, "POST", pathname, "", catalog.fetchId),
    },
    timeoutMs: 45_000,
  });
  return { httpStatus: res.status, json: res.json, text: res.text };
}

/** DELETE /api/v1/freebuff/session for one instanceId (best effort). */
export async function endSession(account, instanceId, catalog) {
  const pathname = "/api/v1/freebuff/session";
  const cat = catalog || catalogCache;
  if (!cat) return { status: 0, text: "no catalog" };
  const res = await bunJson({
    method: "DELETE",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client": "desktop",
      "x-freebuff-install-id": account.installId,
      "x-freebuff-client-version": account.clientVersion,
      "x-freebuff-multi-session": "1",
      "x-freebuff-instance-id": instanceId,
      "x-freebuff-purchase-continuity": "1",
      "x-freebuff-catalog-fetch": cat.fetchId,
      ...deviceHeaders(account, "DELETE", pathname, "", cat.fetchId),
    },
    timeoutMs: 20_000,
  });
  return { status: res.status, text: res.text };
}

// ---- agent runs ---------------------------------------------------------------

/** START an agent run for one chat step. Returns { httpStatus, runId, text }. */
export async function startAgentRun(account) {
  const body = JSON.stringify({ action: "START", agentId: "freebuff-desktop-thread-local-v3", ancestorRunIds: [] });
  const res = await bunJson({
    method: "POST",
    path: "/api/v1/agent-runs",
    headers: {
      Authorization: `Bearer ${account.token}`,
      "content-type": "application/json",
      "x-freebuff-acting-user-id": account.userId,
    },
    body,
    timeoutMs: 20_000,
  });
  return { httpStatus: res.status, runId: res.json && typeof res.json.runId === "string" ? res.json.runId : "", text: res.text };
}

/** FINISH an agent run: status "completed" | "cancelled" | "failed". Best effort. */
export async function finishAgentRun(account, runId, { status = "completed", errorMessage = "" } = {}) {
  const payload = { action: "FINISH", runId, status, totalSteps: 1, directCredits: 0, totalCredits: 0 };
  if (errorMessage) payload.errorMessage = String(errorMessage).slice(0, 5000);
  const res = await bunJson({
    method: "POST",
    path: "/api/v1/agent-runs",
    headers: {
      Authorization: `Bearer ${account.token}`,
      "content-type": "application/json",
      "x-freebuff-acting-user-id": account.userId,
    },
    body: JSON.stringify(payload),
    timeoutMs: 20_000,
  });
  return { httpStatus: res.status, text: res.text };
}

// ---- chat ---------------------------------------------------------------------

/**
 * POST /api/v1/chat/completions as a stream. Resolves once the upstream status
 * is known: { status, headers, bodyStream(), readAll(), abort() }.
 */
export async function openChatStream(account, { body, catalog, timeoutMs = 600_000 }) {
  const pathname = "/api/v1/chat/completions";
  const headers = {
    Authorization: `Bearer ${account.token}`,
    "content-type": "application/json",
    "user-agent": await chatUserAgent(),
    "x-freebuff-sse-gzip-recovery": "1",
    "x-freebuff-acting-user-id": account.userId,
    "x-freebuff-client-version": account.clientVersion,
    "x-freebuff-catalog-fetch": catalog.fetchId,
    ...deviceHeaders(account, "POST", pathname, body, catalog.fetchId),
  };
  const job = startBunJob({ url: `${FREEBUFF_API_BASE}${pathname}`, method: "POST", headers, body }, { timeoutMs });
  try {
    const head = await job.head;
    return { status: head.status, headers: head.headers, bodyStream: job.bodyStream, readAll: job.readAll, abort: job.abort };
  } catch (error) {
    job.abort();
    throw error;
  }
}

// ---- telemetry ----------------------------------------------------------------

let telemetry = null;
let telemetryAt = 0;
let telemetryPending = null;

/** Compact session facts the panel shows (never a token). */
export function summarizeSession(json) {
  const s = json && typeof json === "object" ? json : {};
  const fb = s.freebucks && typeof s.freebucks === "object" ? s.freebucks : {};
  const fw = s.freeWindows && typeof s.freeWindows === "object" ? s.freeWindows : {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const prices = {};
  if (fb.prices && typeof fb.prices === "object") {
    for (const [key, value] of Object.entries(fb.prices)) if (Number.isFinite(Number(value))) prices[key] = Number(value);
  }
  return {
    status: String(s.status || "none"),
    tier: String(s.accessTier || ""),
    balance: num(fb.balance),
    dailyLimit: num(fb.daily?.limit),
    dailySpent: num(fb.daily?.spent),
    dailyRemaining: num(fb.daily?.remaining),
    dailyResetAt: fb.daily?.resetAt ? String(fb.daily.resetAt) : "",
    wallet: num(fb.wallet?.balance),
    windows: {
      dayUsed: num(fw.dayUsed),
      dayLimit: num(fw.dayLimit),
      weekUsed: num(fw.weekUsed),
      weekLimit: num(fw.weekLimit),
      monthUsed: num(fw.monthUsed),
      monthLimit: num(fw.monthLimit),
    },
    prices,
  };
}

/** Compact usage-summary facts for the panel. */
export function summarizeUsage(json) {
  const s = json && typeof json === "object" ? json : {};
  const recent = s.recent && typeof s.recent === "object" ? s.recent : null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    recent: recent
      ? {
          days: num(recent.days),
          messages: num(recent.messages),
          inputTokens: num(recent.inputTokens),
          cacheReadTokens: num(recent.cacheReadTokens),
          outputTokens: num(recent.outputTokens),
          totalTokens: num(recent.totalTokens),
        }
      : null,
    sessionsByModel: (Array.isArray(s.sessionsByModel) ? s.sessionsByModel : []).slice(0, 12).map((row) => ({
      model: String(row?.model || ""),
      sessions: num(row?.sessions),
      units: num(row?.units),
    })),
    lifetimeTokens: num(s.lifetime?.totalTokens),
  };
}

/** The last telemetry snapshot this process wrote, or null. Never hits the network. */
export function telemetrySnapshot() {
  return telemetry;
}

/**
 * Read the Freebuff account's real usage (session + usage-summary) for the
 * panel, at most once a minute. Never throws.
 */
export async function refreshTelemetry({ force = false } = {}) {
  if (!force && telemetry && Date.now() - telemetryAt < TELEMETRY_TTL_MS) return telemetry;
  if (telemetryPending) return telemetryPending;
  telemetryPending = (async () => {
    try {
      const account = await loadAccount();
      const catalog = await getCatalog({ account });
      const session = await sessionStatus(account, catalog);
      const usage = await usageSummary(account);
      if (session.status !== 200 || !session.json) {
        const message = `session GET answered ${session.status}: ${redactFreebuff(session.text, account).slice(0, 120)}`;
        telemetry = { at: new Date().toISOString(), email: account.email, error: message, session: telemetry?.session || null, usage: telemetry?.usage || null, catalog: catalogSummary() };
      } else {
        telemetry = {
          at: new Date().toISOString(),
          email: account.email,
          error: usage.status === 200 ? "" : `usage-summary answered ${usage.status}`,
          session: summarizeSession(session.json),
          usage: usage.status === 200 ? summarizeUsage(usage.json) : telemetry?.usage || null,
          catalog: catalogSummary(),
        };
      }
      telemetryAt = Date.now();
    } catch (error) {
      const message = redactFreebuff(String(error?.message || error)).slice(0, 200);
      telemetry = { ...(telemetry || {}), at: new Date().toISOString(), error: message };
      telemetryAt = Date.now() - TELEMETRY_TTL_MS + 15_000;
    } finally {
      telemetryPending = null;
    }
    return telemetry;
  })();
  return telemetryPending;
}

/** Test hook: drop every cached vault/catalog/telemetry value. */
export function resetFreebuffCaches() {
  accountCache = null;
  keyPromise = null;
  bunVersionPromise = null;
  catalogCache = null;
  telemetry = null;
  telemetryAt = 0;
  telemetryPending = null;
}
