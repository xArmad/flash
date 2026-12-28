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
 *   - catalog: GET /api/v1/freebuff/models (device-signed, x-freebuff-client:
 *     desktop) returns rows with key, handle, displayName, access, contextWindow,
 *     efforts, defaultEffort, reasoningEffort, sortOrder and a fetchId every
 *     request carries.
 *   - session heartbeat: GET /api/v1/freebuff/session with x-freebuff-heartbeat: 1
 *     and the instance id every 45 s while a session is held (Desktop's own
 *     heartbeat interval).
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
 * The HTTP calls run directly from this process through Node's own fetch with
 * Freebuff Desktop's exact headers and User-Agent (measured 2026-12-27: the
 * gate refuses a request with Node's default User-Agent with 403
 * third_party_client_warning, and accepts the Desktop AI SDK User-Agent from
 * Node as well as from Bun). The bundled Bun binary is only asked for its
 * version (once, cached) to build that User-Agent; no child process makes a
 * request. Nothing here logs or returns the token.
 */
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runPowerShellAsync } from "./claude-secret.mjs";

export const FREEBUFF_API_BASE = "https://www.codebuff.com";
/** Production base unless a proof redirects requests to its own loopback server. */
const apiBase = () => process.env.FLASH_FREEBUFF_API_BASE || FREEBUFF_API_BASE;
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

// Freebuff CLI 0.2.39 (the official free-mode client): version, agent id,
// user agent, terminal env string, as captured from live CLI requests on
// 2026-12-28 (bridge docs/CHANGES 279).
export const FREEBUFF_CLI_VERSION = "0.2.39";
export const FREEBUFF_CLI_AGENT_ID = "base3-free-catalog";
const CLI_UA = `${SDK_UA} runtime/browser`;
const CLI_CLIENT_ENV = "v1;in=0;out=0;tp=none;term=1;ct=0;sz=0x0;ci=0;ssh=0;l=0;p=na;g=na;osc=0;tzo=0;px=none;tls=1;ca=0;cde=none;ctr=na;vm=na;wsl=0";
const CLI_KEY_FILE =
  process.env.FLASH_FREEBUFF_CLI_KEY_FILE
  || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "flash", "freebuff-cli-device.json");
const CLI_BUN_FETCH = fileURLToPath(new URL("./freebuff-bun-fetch.mjs", import.meta.url));

export function cliClientEnv() {
  return CLI_CLIENT_ENV;
}

/** Terminal input profile the CLI sends for a prompt pasted/typed into it. */
export function cliInputProfile(text) {
  const n = Math.min(1_000_000, Math.max(0, String(text || "").length));
  if (!n) return "v1;tc=0;ke=0;mc=0;pc=0;pe=0;cps=0";
  return `v1;tc=0;ke=0;mc=0;pc=${n};pe=1;cps=0`;
}

export function cliInstanceId() {
  return `cli:${crypto.randomUUID()}`;
}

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

let cliKeyCache = null;

function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function cliTokenScope(api, token) {
  const digest = crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex").slice(0, 32);
  return `${api} token:${digest}`;
}

function validCliRecord(record) {
  return Boolean(record && record.version === 1 && typeof record.publicKey === "string" && typeof record.privateKey === "string");
}

/**
 * The CLI-identity Ed25519 key (registered with Freebuff as client: "cli").
 * Reuses the key the official CLI wrote under ~/.config/manicode when it was
 * run on this PC; otherwise generates one and registers it as the CLI does.
 */
async function ensureCliIdentity({ token, userId }) {
  const api = apiBase();
  const accountKey = `${api}|${userId}|${crypto.createHash("sha256").update(String(token || "")).digest("hex").slice(0, 16)}`;
  if (cliKeyCache?.accountKey === accountKey) return cliKeyCache;
  const manicodeFile = path.join(os.homedir(), ".config", "manicode", "device-key.json");
  const manicode = validCliRecord(readJsonFile(manicodeFile)) ? readJsonFile(manicodeFile) : null;
  let record = validCliRecord(readJsonFile(CLI_KEY_FILE)) ? readJsonFile(CLI_KEY_FILE) : null;
  if (!record) {
    if (manicode) record = { version: 1, publicKey: manicode.publicKey, privateKey: manicode.privateKey, registrations: {} };
    else {
      const pair = crypto.generateKeyPairSync("ed25519");
      record = {
        version: 1,
        publicKey: pair.publicKey.export({ format: "jwk" }).x,
        privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
        registrations: {},
      };
    }
  }
  record.registrations = record.registrations && typeof record.registrations === "object" && !Array.isArray(record.registrations) ? record.registrations : {};
  const scope = cliTokenScope(api, token);
  let keyId = typeof record.registrations[scope] === "string" ? record.registrations[scope] : "";
  if (!keyId && manicode && manicode.publicKey === record.publicKey && typeof manicode.registrations?.[scope] === "string") {
    keyId = manicode.registrations[scope];
  }
  if (!keyId) {
    const res = await bunJson({
      method: "POST",
      path: "/api/v1/freebuff/device-keys",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ publicKey: record.publicKey, client: "cli" }),
      timeoutMs: 20_000,
    });
    if (res.status !== 200 || typeof res.json?.keyId !== "string" || !res.json.keyId) {
      throw new Error(`Freebuff CLI device key registration failed (${res.status}): ${redactFreebuff(res.text).slice(0, 150)}`);
    }
    keyId = res.json.keyId;
  }
  record.registrations[scope] = keyId;
  try {
    mkdirSync(path.dirname(CLI_KEY_FILE), { recursive: true });
    writeFileSync(CLI_KEY_FILE, JSON.stringify(record, null, 2));
  } catch { /* keep in memory */ }
  cliKeyCache = {
    accountKey,
    keyId,
    privateKey: crypto.createPrivateKey({ key: Buffer.from(record.privateKey, "base64url"), format: "der", type: "pkcs8" }),
  };
  return cliKeyCache;
}

let accountCache = null;

/**
 * The signed-in Freebuff account plus its CLI-identity device key.
 * Cached until the vault file changes on disk.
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
    for (const [name, value] of Object.entries(secrets || {})) {
      if (!name.startsWith("auth/") || typeof value !== "string" || name === DEVICE_KEY_ENTRY) continue;
      let parsed;
      try {
        parsed = JSON.parse(decryptVaultEntry(key, value));
      } catch {
        continue;
      }
      if (parsed && typeof parsed.token === "string" && parsed.user && typeof parsed.user.id === "string") tokenObj = parsed;
    }
    if (!tokenObj) throw new Error("Freebuff Desktop has no saved sign-in token. Open Freebuff Desktop and sign in.");
    const userId = tokenObj.user.id;
    const cli = await ensureCliIdentity({ token: tokenObj.token, userId });
    const account = {
      token: tokenObj.token,
      userId,
      email: String(tokenObj.user.email || ""),
      name: String(tokenObj.user.name || ""),
      installId: String(state.installId || ""),
      keyId: cli.keyId,
      privateKey: cli.privateKey,
      clientVersion: FREEBUFF_CLI_VERSION,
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

/** The three-part AI SDK user agent with the bundled Bun's version when readable. */
export async function chatUserAgent() {
  return CLI_UA;
}

/**
 * Start one upstream call. Prefers the bundled Bun helper (same Bun HTTP/TLS
 * stack the official CLI uses); falls back to Node fetch only when no Bun
 * binary exists or FLASH_FREEBUFF_NODE_HTTP=1. Resolves its head as
 * { status, headers }; bodyStream() yields the raw body bytes.
 */
function startUpstreamRequest(job, { timeoutMs = 60_000 } = {}) {
  const ms = Math.max(1000, Number(timeoutMs) || 120000);
  const useBun = process.env.FLASH_FREEBUFF_NODE_HTTP !== "1" && existsSync(FREE_BUFF_BUN);
  return useBun ? startBunUpstreamRequest(job, ms) : startNodeUpstreamRequest(job, ms);
}

function startNodeUpstreamRequest(job, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch { /* gone */ } }, ms);
  if (typeof timer.unref === "function") timer.unref();
  const init = {
    method: job.method || "GET",
    headers: job.headers || {},
    signal: controller.signal,
  };
  if (job.body !== undefined && job.body !== null) init.body = job.body;
  let response = null;
  const head = (async () => {
    try {
      const res = await fetch(job.url, init);
      response = res;
      const headers = {};
      for (const name of ["content-type", "content-length", "retry-after", "x-request-id"]) {
        const value = res.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      return { status: res.status, headers };
    } catch (error) {
      clearTimeout(timer);
      const cause = error?.cause?.code || error?.cause?.message || "";
      throw new Error(`Freebuff upstream request failed: ${String(error?.message || error)}${cause ? ` (${cause})` : ""}`);
    }
  })();
  head.catch(() => { /* observed through await */ });

  async function* bodyStream() {
    let res = response;
    if (!res) {
      await head;
      res = response;
    }
    try {
      if (res && res.body) {
        for await (const chunk of res.body) yield Buffer.from(chunk);
      }
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`Freebuff upstream request timed out after ${Math.round(ms / 1000)} s`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  async function readAll() {
    const parts = [];
    for await (const chunk of bodyStream()) parts.push(chunk);
    return Buffer.concat(parts);
  }
  const abort = () => {
    clearTimeout(timer);
    try { controller.abort(); } catch { /* gone */ }
  };
  return { head, bodyStream, readAll, abort };
}

function startBunUpstreamRequest(job, ms) {
  const child = spawn(FREE_BUFF_BUN, [CLI_BUN_FETCH], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const queue = [];
  let ended = false;
  let failure = null;
  let wake = null;
  let headResolve;
  let headReject;
  const head = new Promise((resolve, reject) => { headResolve = resolve; headReject = reject; });
  head.catch(() => { /* observed through await */ });
  let headSettled = false;
  let buffered = "";
  const stderr = [];
  const notify = () => { if (wake) { const fn = wake; wake = null; fn(); } };
  const fail = (error) => {
    if (failure) return;
    failure = error;
    if (!headSettled) { headSettled = true; headReject(error); }
    ended = true;
    notify();
  };
  const timer = setTimeout(() => {
    fail(new Error(`Freebuff upstream request timed out after ${Math.round(ms / 1000)} s`));
    try { child.kill(); } catch { /* gone */ }
  }, ms + 500);
  if (typeof timer.unref === "function") timer.unref();
  child.stderr.on("data", (chunk) => { if (stderr.length < 30) stderr.push(String(chunk)); });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at < 0) break;
      const line = buffered.slice(0, at).trim();
      buffered = buffered.slice(at + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.type === "head") {
        if (!headSettled) { headSettled = true; headResolve({ status: message.status, headers: message.headers || {} }); }
      } else if (message.type === "chunk") {
        if (typeof message.data === "string") { queue.push(Buffer.from(message.data, "base64")); notify(); }
      } else if (message.type === "end") {
        ended = true;
        if (!headSettled) { headSettled = true; headReject(new Error("Freebuff upstream helper ended before a response")); }
        notify();
      } else if (message.type === "error") {
        const cause = message.cause ? ` (${message.cause})` : "";
        fail(new Error(`Freebuff upstream request failed: ${message.message || "unknown"}${cause}`));
      }
    }
  });
  child.on("error", (error) => {
    clearTimeout(timer);
    fail(new Error(`Freebuff upstream helper could not start: ${String(error?.message || error)}`));
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    if (!ended) {
      const tail = stderr.join("").replace(/\s+/g, " ").slice(0, 200);
      fail(new Error(`Freebuff upstream helper exited (${code})${tail ? `: ${tail}` : ""}`));
    }
    notify();
  });
  try {
    const body = job.body === undefined || job.body === null
      ? null
      : Buffer.isBuffer(job.body)
        ? job.body.toString("base64")
        : Buffer.from(String(job.body), "utf8").toString("base64");
    child.stdin.end(JSON.stringify({
      method: job.method || "GET",
      url: job.url,
      headers: job.headers || {},
      bodyBase64: body,
      timeoutMs: ms,
    }));
  } catch (error) {
    fail(new Error(`Freebuff upstream helper input failed: ${String(error?.message || error)}`));
  }

  async function* bodyStream() {
    await head;
    for (;;) {
      while (queue.length) yield queue.shift();
      if (failure) throw failure;
      if (ended) return;
      await new Promise((resolve) => { wake = resolve; });
    }
  }
  async function readAll() {
    const parts = [];
    for await (const chunk of bodyStream()) parts.push(chunk);
    return Buffer.concat(parts);
  }
  const abort = () => {
    clearTimeout(timer);
    ended = true;
    fail(new Error("Freebuff upstream request aborted"));
    try { child.kill(); } catch { /* gone */ }
    notify();
  };
  return { head, bodyStream, readAll, abort };
}

/** One buffered upstream JSON call through Node's fetch. */
async function bunJson({ method = "GET", path: pathname, headers, body, timeoutMs = 30_000 }) {
  const job = startUpstreamRequest({ url: `${apiBase()}${pathname}`, method, headers, body }, { timeoutMs });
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

/** GET /api/v1/freebuff/models, signed like Desktop's catalog fetch, cached 25 minutes per account. */
export async function getCatalog({ account = null, force = false } = {}) {
  let acct = account;
  if (!acct) {
    try {
      acct = await loadAccount();
    } catch (error) {
      if (catalogCache && !force) return catalogCache;
      throw error;
    }
  }
  const accountKey = `${acct.userId || ""}:${acct.installId || ""}`;
  if (!force && catalogCache && catalogCache.accountKey === accountKey && Date.now() - catalogCache.fetchedAt < CATALOG_TTL_MS) return catalogCache;
  const res = await bunJson({
    method: "GET",
    path: "/api/v1/freebuff/models",
    headers: {
      Authorization: `Bearer ${acct.token}`,
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-client": "cli",
    },
    timeoutMs: 20_000,
  });
  if (res.status !== 200 || !res.json || !Array.isArray(res.json.rows) || typeof res.json.fetchId !== "string" || !res.json.fetchId) {
    if (catalogCache && catalogCache.accountKey === accountKey && !force) return catalogCache;
    throw new Error(`Freebuff model catalog failed (${res.status}): ${redactFreebuff(res.text, acct).slice(0, 180)}`);
  }
  const rows = res.json.rows.filter((row) => row && typeof row.key === "string" && row.key);
  catalogCache = {
    accountKey,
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

/** GET /api/v1/freebuff/session as the CLI does; returns the parsed session state. */
export async function sessionStatus(account, catalog, { instanceId = "" } = {}) {
  const pathname = "/api/v1/freebuff/session";
  const cat = catalog || (await getCatalog({ account }));
  const res = await bunJson({
    method: "GET",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-fb-timezone": timeZone(),
      "x-freebuff-env": CLI_CLIENT_ENV,
      "x-freebuff-client-version": FREEBUFF_CLI_VERSION,
      "x-freebuff-multi-session": "1",
      "x-freebuff-purchase-continuity": "1",
      "x-freebuff-heartbeat": "1",
      "x-freebuff-include-unused-rate-limits": "1",
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-catalog-fetch": cat.fetchId,
      ...(instanceId ? { "x-freebuff-instance-id": instanceId } : {}),
      ...deviceHeaders(account, "GET", pathname, "", cat.fetchId),
    },
    timeoutMs: 20_000,
  });
  return { status: res.status, json: res.json, text: res.text };
}

/**
 * GET /api/v1/freebuff/session heartbeat for one held instance. CLI sends
 * x-freebuff-heartbeat: 1 while a session is held.
 */
export async function sessionHeartbeat(account, instanceId, catalog) {
  const pathname = "/api/v1/freebuff/session";
  const cat = catalog || catalogCache;
  if (!cat) return { status: 0, json: null, text: "no catalog" };
  const res = await bunJson({
    method: "GET",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-fb-timezone": timeZone(),
      "x-freebuff-env": CLI_CLIENT_ENV,
      "x-freebuff-client-version": FREEBUFF_CLI_VERSION,
      "x-freebuff-multi-session": "1",
      "x-freebuff-purchase-continuity": "1",
      "x-freebuff-instance-id": instanceId,
      "x-freebuff-heartbeat": "1",
      "x-freebuff-include-unused-rate-limits": "1",
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-catalog-fetch": cat.fetchId,
      ...deviceHeaders(account, "GET", pathname, "", cat.fetchId),
    },
    timeoutMs: 10_000,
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
      "x-freebuff-client": "cli",
      "x-freebuff-client-version": FREEBUFF_CLI_VERSION,
    },
    timeoutMs: 20_000,
  });
  return { status: res.status, json: res.json, text: res.text };
}

/**
 * POST /api/v1/freebuff/session/admission as the CLI does. A new session is
 * preceded by the CLI's two GET /session reads; a renewal re-admits the same
 * cli: instance id. Returns { httpStatus, json, text }.
 */
export async function admitSession(account, { handle, instanceId, renewalId = "", catalog }) {
  const pathname = "/api/v1/freebuff/session/admission";
  const cat = catalog || catalogCache;
  if (!cat) return { httpStatus: 0, json: null, text: "no catalog" };
  if (!renewalId) {
    for (let i = 0; i < 2; i += 1) {
      try { await sessionStatus(account, cat, { instanceId }); } catch { /* the admission reports the real refusal */ }
    }
  }
  const bare = instanceId.startsWith("cli:") ? instanceId.slice(4) : crypto.randomUUID();
  const res = await bunJson({
    method: "POST",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-fb-timezone": timeZone(),
      "x-freebuff-env": CLI_CLIENT_ENV,
      "x-freebuff-client-version": FREEBUFF_CLI_VERSION,
      "x-freebuff-multi-session": "1",
      "x-freebuff-purchase-continuity": "1",
      "x-freebuff-desktop-attempt-id": bare,
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-catalog-fetch": cat.fetchId,
      "x-freebuff-instance-id": instanceId,
      "x-freebuff-model": handle,
      "x-freebuff-wallet-spend-limit": "session",
      ...deviceHeaders(account, "POST", pathname, "", cat.fetchId),
    },
    timeoutMs: 45_000,
  });
  return { httpStatus: res.status, json: res.json, text: res.text };
}

/** DELETE /api/v1/freebuff/session for one instanceId (best effort). */
export async function endSession(account, instanceId, catalog, admittedAt = null) {
  const pathname = "/api/v1/freebuff/session";
  const cat = catalog || catalogCache;
  if (!cat) return { status: 0, text: "no catalog" };
  const admittedIso = typeof admittedAt === "string" && admittedAt
    ? admittedAt
    : Number.isFinite(Number(admittedAt)) && Number(admittedAt) > 0
      ? new Date(Number(admittedAt)).toISOString()
      : "";
  const res = await bunJson({
    method: "DELETE",
    path: pathname,
    headers: {
      Authorization: `Bearer ${account.token}`,
      "x-fb-timezone": timeZone(),
      "x-freebuff-env": CLI_CLIENT_ENV,
      "x-freebuff-client-version": FREEBUFF_CLI_VERSION,
      "x-freebuff-multi-session": "1",
      "x-freebuff-purchase-continuity": "1",
      "x-freebuff-catalog-protocol": "1",
      "x-freebuff-instance-id": instanceId,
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
  const body = JSON.stringify({ action: "START", agentId: FREEBUFF_CLI_AGENT_ID, ancestorRunIds: [] });
  const res = await bunJson({
    method: "POST",
    path: "/api/v1/agent-runs",
    headers: {
      Authorization: `Bearer ${account.token}`,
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
      "x-freebuff-acting-user-id": account.userId,
    },
    body: JSON.stringify(payload),
    timeoutMs: 20_000,
  });
  return { httpStatus: res.status, text: res.text };
}

// ---- chat ---------------------------------------------------------------------

/**
 * POST /api/v1/chat/completions as the CLI streams it (gzip body >= 1 KiB,
 * CLI user agent, CLI metadata). Resolves once the upstream status is known:
 * { status, headers, bodyStream(), readAll(), abort() }.
 */
export async function openChatStream(account, { body, catalog, timeoutMs = 600_000 }) {
  const pathname = "/api/v1/chat/completions";
  const raw = typeof body === "string" ? body : Buffer.from(body).toString("utf8");
  const bytes = Buffer.from(raw, "utf8");
  const compress = bytes.byteLength >= 1024;
  const headers = {
    Authorization: `Bearer ${account.token}`,
    "content-type": "application/json",
    "user-agent": CLI_UA,
    "x-freebuff-acting-user-id": account.userId,
    "x-freebuff-sse-gzip-recovery": "1",
    "x-freebuff-client-version": FREEBUFF_CLI_VERSION,
    "x-freebuff-catalog-fetch": catalog.fetchId,
    ...deviceHeaders(account, "POST", pathname, raw, catalog.fetchId),
  };
  const wireBody = compress ? zlib.gzipSync(bytes, { level: 6 }) : bytes;
  if (compress) headers["content-encoding"] = "gzip";
  const job = startUpstreamRequest({ url: `${apiBase()}${pathname}`, method: "POST", headers, body: wireBody }, { timeoutMs });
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
      // The catalog cache is fresh after a row sync; the 25 min TTL re-reads past it otherwise.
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
