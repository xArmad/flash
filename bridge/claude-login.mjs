/**
 * Claude sign-in that belongs to Flash.
 *
 * Clicking Sign in opens the Claude login page in Chrome. There is no
 * debugging switch and no Allow button. Chrome 136 ignores a debug port on
 * the everyday profile, and on Chrome 155 a copy of that profile starts
 * signed out, so Flash keeps its own Chrome profile. The person signs in
 * on the real login page. Flash watches for the session cookie's name
 * (the value stays encrypted), then Chrome is started once, headless, to
 * read that value. The value is never logged and never returned on /control.
 * The everyday Chrome window is not closed.
 */
import { spawn, execFile } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { writeJsonFile } from "./atomic-json.mjs";
import {
  accountIdentity,
  accountPaths,
  clearSessionCache,
  readCookieJarAsync,
} from "./claude-desktop.mjs";
import { protectText } from "./claude-secret.mjs";

// §74d: every child process here is async and bounded. The sign-in poller
// ran three execFileSync calls every 2 s with no timeout, so one hung
// PowerShell froze the whole slot (both routes, every chat).
const CHILD_TIMEOUT_MS = 15_000;
// One poll (copy cookies, or the whole harvest) may not run longer than this;
// past it the sign-in is reported failed instead of staying "waiting" forever.
const POLL_DEADLINE_MS = 60_000;

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", windowsHide: true, timeout: CHILD_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout || ""));
    });
  });
}

function withDeadline(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PROFILE = join(import.meta.dirname, "claude-login-profile");
const COPY_PS1 = join(import.meta.dirname, "_claude_copy_locked.ps1");
const LOGIN_URL = "https://claude.ai/login";
const DEBUG_PORT = 9341;
const ORG_FALLBACK = "b79b5a8f-fb50-46f9-a880-cca896a65ad6";

let loginState = { phase: "idle", detail: "" };
let poller = null;
let harvesting = false;

export function loginStatus() {
  return { phase: loginState.phase, detail: loginState.detail };
}

export function loginWindowArgs(profile = PROFILE) {
  return [
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    `--app=${LOGIN_URL}`,
  ];
}

async function ourPids() {
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like '*claude-login-profile*' } | Select-Object -ExpandProperty ProcessId";
  const out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script]);
  return out.split(/\r?\n/).map((line) => Number(line.trim())).filter(Boolean);
}

async function closeOurChrome() {
  let pids = [];
  try { pids = await ourPids(); } catch { return; }
  for (const pid of pids) {
    try {
      await run("taskkill", ["/PID", String(pid), "/T", "/F"]);
    } catch {
      // already gone
    }
  }
}

function cookieFiles() {
  return [
    join(PROFILE, "Default", "Network", "Cookies"),
    join(PROFILE, "Default", "Cookies"),
  ].filter((path) => existsSync(path));
}

export function cookieFileHasSession(cookiePath) {
  const db = new DatabaseSync(cookiePath, { readOnly: true });
  try {
    const row = db.prepare("select 1 as ok from cookies where name = 'sessionKey' and host_key like '%claude.ai%' limit 1").get();
    return Boolean(row);
  } finally {
    db.close();
  }
}

async function sessionNamePresent() {
  const destDir = mkdtempSync(join(tmpdir(), "flash-ck-"));
  const dest = join(destDir, "Cookies");
  try {
    for (const pid of await ourPids()) {
      try {
        await run("powershell", [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          COPY_PS1,
          "-ProcessId",
          String(pid),
          "-NameEnds",
          "\\Network\\Cookies",
          "-Dest",
          dest,
        ]);
      } catch {
        // this process does not hold the cookie file
      }
      if (existsSync(dest)) {
        try {
          if (cookieFileHasSession(dest)) return true;
        } catch {
          // unreadable copy
        }
      }
    }
    for (const path of cookieFiles()) {
      try {
        if (cookieFileHasSession(path)) return true;
      } catch {
        // Chrome still holds the file
      }
    }
    return false;
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
}

function sessionFromCookies(cookies) {
  const wanted = (cookies || []).filter((cookie) => String(cookie.domain || "").includes("claude.ai"));
  if (!wanted.some((cookie) => cookie.name === "sessionKey" && cookie.value)) return null;
  const org = wanted.find((cookie) => cookie.name === "lastActiveOrg");
  return {
    cookie: wanted.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    orgId: org?.value || ORG_FALLBACK,
  };
}

function readDebugCookies() {
  return new Promise((resolve) => {
    fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`, { signal: AbortSignal.timeout(3000) }).then(async (response) => {
      if (!response.ok) return resolve(null);
      const pages = await response.json();
      const page = (Array.isArray(pages) ? pages : []).find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (!page) return resolve(null);
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* closed */ }
        resolve(null);
      }, 8000);
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({
          id: 1,
          method: "Network.getCookies",
          params: { urls: ["https://claude.ai/", "https://claude.ai"] },
        }));
      });
      ws.addEventListener("message", (event) => {
        let data;
        try { data = JSON.parse(String(event.data)); } catch { return; }
        if (data.id !== 1) return;
        clearTimeout(timer);
        try { ws.close(); } catch { /* closed */ }
        resolve(sessionFromCookies(data.result?.cookies));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        resolve(null);
      });
    }).catch(() => resolve(null));
  });
}

/**
 * §68 2026-11-05: a sign-in to an account that is already saved replaces
 * that entry's login instead of adding a second row. Before, every sign-in
 * made a new random id, so the same Blooup account sat in the panel twice:
 * an Oct 24 row still saying Free with an expired login, and the live Max 5x
 * row. Same account = same org id, or (for rows saved before org ids were
 * recorded) the same email.
 */
export function findSavedAccount(dir, { orgId = "", email = "" } = {}) {
  if (!existsSync(dir)) return null;
  for (const id of readdirSync(dir)) {
    let meta = null;
    try { meta = JSON.parse(readFileSync(join(dir, id, "meta.json"), "utf8")); } catch { continue; }
    if (!meta?.id) continue;
    if (orgId && meta.orgId && meta.orgId === orgId) return meta;
    if (email && !meta.orgId && String(meta.email || "").toLowerCase() === email.toLowerCase()) return meta;
  }
  return null;
}

async function storeSignIn(session) {
  const identity = await accountIdentity(session);
  const { dir, active } = accountPaths();
  const existing = findSavedAccount(dir, { orgId: session.orgId, email: identity.email });
  const id = existing?.id || randomUUID().slice(0, 8);
  const folder = join(dir, id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "session.bin"), protectText(JSON.stringify({
    cookie: session.cookie,
    orgId: session.orgId,
  })));
  const meta = {
    ...(existing || {}),
    id,
    label: existing?.label || identity.displayName,
    displayName: identity.displayName,
    plan: identity.plan,
    email: identity.email,
    orgId: session.orgId || "",
    signedOut: false,
    savedAt: new Date().toISOString(),
    source: "flash-login",
  };
  writeJsonFile(join(folder, "meta.json"), meta);
  writeJsonFile(active, { id });
  clearSessionCache();
  return { id, displayName: identity.displayName, plan: identity.plan };
}

function openLoginWindow() {
  const child = spawn(CHROME, loginWindowArgs(), { detached: true, stdio: "ignore" });
  child.unref();
}

function openHarvest() {
  const child = spawn(CHROME, [
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${DEBUG_PORT}`,
    "--remote-allow-origins=*",
    "--headless=new",
    "--no-first-run",
    "--disable-gpu",
    "https://claude.ai/new",
  ], { detached: true, stdio: "ignore" });
  child.unref();
}

async function harvestSession() {
  await closeOurChrome();
  // §74d: wait up to 10 s (was 4 s) for the login window to exit; a profile
  // still open blocks the headless read and threw away a good login.
  for (let attempt = 0; attempt < 50 && (await ourPids().catch(() => [])).length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  openHarvest();
  let session = null;
  for (let attempt = 0; attempt < 15 && !session; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 700));
    session = await readDebugCookies();
  }
  await closeOurChrome();
  if (!session) throw new Error("The Claude login did not come through.");
  const saved = await storeSignIn(session);
  loginState = {
    phase: "done",
    detail: `${saved.displayName}${saved.plan ? ` · ${saved.plan}` : ""}`,
  };
}

async function pollOnce() {
  if (harvesting) return false;
  if (!(await withDeadline(sessionNamePresent(), POLL_DEADLINE_MS, "Reading the login cookies"))) return false;
  harvesting = true;
  try {
    await withDeadline(harvestSession(), POLL_DEADLINE_MS, "Saving the Claude login");
    return true;
  } finally {
    harvesting = false;
  }
}

export function startSignIn() {
  if (loginState.phase === "waiting") return loginStatus();
  if (!existsSync(CHROME)) {
    loginState = { phase: "error", detail: "Chrome is not installed." };
    return loginStatus();
  }
  mkdirSync(PROFILE, { recursive: true });
  writeFileSync(join(PROFILE, ".gitignore"), "*\n");
  void closeOurChrome().finally(openLoginWindow);
  loginState = { phase: "waiting", detail: "The Claude login is open in Chrome." };
  if (poller) clearInterval(poller);
  const started = Date.now();
  let polling = false;
  poller = setInterval(async () => {
    if (polling) return;
    if (loginState.phase !== "waiting") {
      clearInterval(poller);
      poller = null;
      return;
    }
    polling = true;
    try {
      if (await pollOnce()) {
        clearInterval(poller);
        poller = null;
      }
    } catch {
      loginState = { phase: "error", detail: "The Claude login did not come through. Click Sign in again." };
      clearInterval(poller);
      poller = null;
      void closeOurChrome();
    } finally {
      polling = false;
    }
    if (loginState.phase === "waiting" && Date.now() - started > 5 * 60 * 1000) {
      loginState = { phase: "error", detail: "The Claude login was not finished. Click Sign in again." };
      clearInterval(poller);
      poller = null;
    }
  }, 2000);
  return loginStatus();
}

export async function adoptSnapshot(id) {
  const { dir, active } = accountPaths();
  const folder = join(dir, id);
  const session = await readCookieJarAsync(join(folder, "Cookies"));
  writeFileSync(join(folder, "session.bin"), protectText(JSON.stringify({
    cookie: session.cookie,
    orgId: session.orgId,
  })));
  const meta = JSON.parse(readFileSync(join(folder, "meta.json"), "utf8"));
  meta.source = "flash-login";
  writeJsonFile(join(folder, "meta.json"), meta);
  writeJsonFile(active, { id });
  clearSessionCache();
  return { id, displayName: meta.displayName, plan: meta.plan };
}
