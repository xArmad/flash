/**
 * Google AI Pro accounts for the Antigravity gateway (Gemini 4 Neon and the
 * rest of the plan's models).
 *
 * Why this shape: the subscription runs through Antigravity's own
 * Cloud Code Assist host, not the public Gemini API, and it authenticates with
 * an OAuth token from Antigravity's desktop client. That is the only path a
 * Google AI Pro subscription grants, so this is what a client must speak.
 *
 *   authorize  https://accounts.google.com/o/oauth2/v2/auth  (PKCE, offline)
 *   token      https://oauth2.googleapis.com/token
 *   project    POST {base}/v1internal:loadCodeAssist -> cloudaicompanionProject
 *   chat       POST {base}/v1internal:streamGenerateContent?alt=sse
 *
 * Accounts live one folder each under `bridge/google-accounts/<id>/`, with a
 * `meta.json` (email, plan, project id, timestamps) and the refresh token in
 * `auth.json`. Several Google accounts are supported the same way the Claude
 * sender supports several Claude logins.
 *
 * Nothing here prints or logs a token: errors are redacted before they leave.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "./atomic-json.mjs";

/** Antigravity's desktop OAuth client: the same one every community client uses. */
// The desktop OAuth client is not in the source: GitHub push protection
// refuses a Google client secret in a public repo. It comes from the
// environment or from bridge/google-client.json (never committed).
const LOCAL_CLIENT = (() => {
  try { return JSON.parse(readFileSync(join(import.meta.dirname, "google-client.json"), "utf8")); } catch { return {}; }
})();
export const CLIENT_ID = process.env.FLASH_GOOGLE_CLIENT_ID || String(LOCAL_CLIENT.client_id || "");
const CLIENT_SECRET = process.env.FLASH_GOOGLE_CLIENT_SECRET || String(LOCAL_CLIENT.client_secret || "");
export const GOOGLE_CLIENT_MISSING = "Google sign-in needs a Google desktop OAuth client (the one Antigravity uses works): put {\"client_id\": \"...\", \"client_secret\": \"...\"} in bridge/google-client.json, or set FLASH_GOOGLE_CLIENT_ID and FLASH_GOOGLE_CLIENT_SECRET.";
export const googleClientReady = () => Boolean(CLIENT_ID && CLIENT_SECRET);
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
/** Consumer Antigravity traffic stays on the daily host (see the API spec). */
export const BASE_URL = process.env.FLASH_GOOGLE_BASE || "https://daily-cloudcode-pa.googleapis.com/v1internal";
/** Fallback project for an account that names none (the shared consumer project). */
const FALLBACK_PROJECT = "aicode-consumers";
const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];
export const DEFAULT_CALLBACK_PORT = 51121;
const USER_AGENT = process.env.FLASH_GOOGLE_USER_AGENT || "antigravity/hub/2.24.0 (aidev_client; os_type=windows; arch=amd64; cl=1000335682)";

export function accountsDir() {
  return process.env.FLASH_GOOGLE_ACCOUNTS || join(import.meta.dirname, "google-accounts");
}

function redact(text) {
  return String(text ?? "")
    .replace(/ya29\.[\w.-]+/g, "ya29.***")
    .replace(/1\/\/[\w.-]+/g, "1//***")
    .replace(/"access_token"\s*:\s*"[^"]*"/g, '"access_token":"***"')
    .replace(/"refresh_token"\s*:\s*"[^"]*"/g, '"refresh_token":"***"');
}

export function base64url(buffer) {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** The PKCE verifier/challenge pair and the state a sign-in needs. */
export function newAuthAttempt() {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge, state: base64url(randomBytes(16)) };
}

export function authorizeUrl({ challenge, state, redirectUri, loginHint = "", loginHintIndex = "" }) {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  // A bare `login_hint` only preselects whichever session Google feels like; a
  // numbered `authuser` opens the page already working as that account, which
  // matters for a browser profile with several Google accounts signed in.
  if (loginHint) {
    params.set("login_hint", loginHint);
    if (/^\d+$/.test(String(loginHintIndex))) params.set("authuser", String(loginHintIndex));
  }
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

async function postForm(fields, fetchImpl = fetch) {
  if (!fields.client_id || (fields.grant_type && !fields.client_secret)) throw new Error(GOOGLE_CLIENT_MISSING);
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`Google token request failed (${response.status}): ${redact(data?.error_description || data?.error || "")}`);
  }
  return data;
}

/** Exchanges the callback code. Returns the tokens, never persisted here. */
export async function exchangeCode({ code, verifier, redirectUri, fetchImpl = fetch }) {
  const data = await postForm(
    {
      code,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    },
    fetchImpl,
  );
  if (!data.refresh_token) {
    throw new Error("Google returned no refresh token; sign in again and keep the consent prompt");
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAtMs: Date.now() + Number(data.expires_in || 3600) * 1000,
    scopes: String(data.scope || "").split(" ").filter(Boolean),
  };
}

/** A fresh access token from a stored refresh token. */
export async function refreshAccessToken(refreshToken, fetchImpl = fetch, now = () => Date.now()) {
  const data = await postForm(
    { refresh_token: refreshToken, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: "refresh_token" },
    fetchImpl,
  );
  if (!data.access_token) throw new Error("Google returned no access token");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAtMs: now() + Number(data.expires_in || 3600) * 1000,
  };
}

export async function userinfo(accessToken, fetchImpl = fetch) {
  const response = await fetchImpl(USERINFO_URL, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return { email: "", name: "" };
  return { email: String(data.email || ""), name: String(data.name || "") };
}

/**
 * The project id every request must carry. `loadCodeAssist` names it for an
 * account Antigravity has already set up; an account it has never seen is
 * onboarded, and one that still names none uses the shared consumer project.
 */
export async function discoverProject(accessToken, { fetchImpl = fetch, onboard = true } = {}) {
  const headers = {
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    "user-agent": USER_AGENT,
  };
  const load = await fetchImpl(`${BASE_URL}:loadCodeAssist`, {
    method: "POST",
    headers,
    body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await load.json().catch(() => ({}));
  if (!load.ok) throw new Error(`loadCodeAssist failed (${load.status}): ${redact(JSON.stringify(body)).slice(0, 300)}`);
  const named = extractProject(body);
  if (named) return named;
  if (onboard) {
    const tier = defaultTier(body);
    const onboarded = await onboardUser(accessToken, tier, { fetchImpl });
    if (onboarded) return onboarded;
  }
  return FALLBACK_PROJECT;
}

/** The project id under any of the names the gateway uses. */
export function extractProject(body) {
  const candidates = ["cloudaicompanionProject", "projectId", "project_id", "project"];
  for (const key of candidates) {
    const value = body?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object" && typeof value.id === "string" && value.id.trim()) return value.id.trim();
  }
  return "";
}

export function defaultTier(body) {
  const tiers = Array.isArray(body?.allowedTiers) ? body.allowedTiers : [];
  const preferred = tiers.find((tier) => tier?.isDefault) || tiers.find((tier) => tier?.id);
  return String(preferred?.id || "free-tier");
}

async function onboardUser(accessToken, tier, { fetchImpl }) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetchImpl(`${BASE_URL}:onboardUser`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        "user-agent": USER_AGENT,
      },
      body: JSON.stringify({ tierId: tier, metadata: { ide_type: "ANTIGRAVITY", plugin_type: "GEMINI", platform: "WINDOWS" } }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body?.done) return extractProject(body?.response);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return "";
}

/** One stored Google account. */
export function saveAccount({ refreshToken, email, name, project, plan, scopes }) {
  const dir = accountsDir();
  mkdirSync(dir, { recursive: true });
  const id = createHash("sha256").update(String(email || refreshToken)).digest("hex").slice(0, 8);
  const folder = join(dir, id);
  mkdirSync(folder, { recursive: true });
  writeJsonFile(join(folder, "auth.json"), { refresh_token: refreshToken, scopes: scopes || [] });
  const meta = {
    id,
    email: email || "",
    name: name || "",
    plan: plan || "",
    project: project || "",
    updated_at: new Date().toISOString(),
  };
  writeJsonFile(join(folder, "meta.json"), meta);
  return meta;
}

export function listAccounts() {
  const dir = accountsDir();
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const folder = join(dir, entry.name);
    try {
      const meta = JSON.parse(readFileSync(join(folder, "meta.json"), "utf8"));
      const auth = JSON.parse(readFileSync(join(folder, "auth.json"), "utf8"));
      if (!auth?.refresh_token) continue;
      out.push({ ...meta, id: meta.id || entry.name, refresh_token: auth.refresh_token });
    } catch {
      /* an unreadable folder is not an account */
    }
  }
  return out;
}

export function removeAccount(id) {
  const folder = join(accountsDir(), String(id));
  if (!existsSync(folder)) return false;
  rmSync(folder, { recursive: true, force: true });
  return true;
}

export function saveProject(id, project) {
  const folder = join(accountsDir(), String(id));
  const path = join(folder, "meta.json");
  try {
    const meta = JSON.parse(readFileSync(path, "utf8"));
    writeJsonFile(path, { ...meta, project, updated_at: new Date().toISOString() });
  } catch {
    /* the account folder is gone */
  }
}

/**
 * Access tokens per refresh token, refreshed five minutes before expiry so a
 * long agent turn never starts a request with a token that dies mid-flight.
 */
export function createTokenCache({ fetchImpl = fetch, now = () => Date.now() } = {}) {
  const cache = new Map();
  /** One refresh per account: a shared one handed account B the token of A. */
  const inFlight = new Map();
  return {
    async accessToken(refreshToken) {
      const hit = cache.get(refreshToken);
      if (hit && hit.expiresAtMs - 5 * 60_000 > now()) return hit.accessToken;
      const running = inFlight.get(refreshToken);
      if (running) return running;
      const refresh = (async () => {
        try {
          const fresh = await refreshAccessToken(refreshToken, fetchImpl, now);
          const entry = { accessToken: fresh.accessToken, expiresAtMs: fresh.expiresAtMs };
          cache.set(refreshToken, entry);
          cache.set(fresh.refreshToken, entry);
          return fresh.accessToken;
        } finally {
          inFlight.delete(refreshToken);
        }
      })();
      inFlight.set(refreshToken, refresh);
      return refresh;
    },
  };
}

export function redactSecrets(text) {
  return redact(text);
}

/** Header set every gateway call uses. */
export function gatewayHeaders(accessToken) {
  return {
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": USER_AGENT,
    "x-goog-api-client": "gl-node/22.0.0 gccl/7.0.0",
    "client-metadata": JSON.stringify({ ideType: "ANTIGRAVITY", platform: "WINDOWS", pluginType: "GEMINI" }),
  };
}

export function streamUrl() {
  return `${BASE_URL}:streamGenerateContent?alt=sse`;
}

export function nonStreamUrl() {
  return `${BASE_URL}:generateContent`;
}
