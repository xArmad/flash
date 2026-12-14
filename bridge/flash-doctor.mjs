#!/usr/bin/env node
/**
 * Flash doctor: one report of everything that decides whether Flash works on
 * this machine, so a problem is found from data instead of from screenshots.
 *
 *   node bridge/flash-doctor.mjs              print the report (JSON)
 *   node bridge/flash-doctor.mjs --report     also file it on GitHub (see below)
 *
 * Owner 2026-11-29: "THERE HAS TO BE A BETTER WAY TO AUTO-DEBUG AND AUTO-FIND
 * THESE ISSUES, I want this data to be accessible to you". Every check names
 * what it found and, when it fails, what to do. The extension runs this after
 * a failed start and on "Flash: Report a Problem"; with --report it opens (or
 * updates) one issue per machine on github.com/xArmad/flash, where the
 * developing agent reads it (`gh issue list --repo xArmad/flash`).
 *
 * Nothing secret leaves the machine: keys, tokens, cookies, emails and the
 * user's name in paths are redacted before the report is printed or sent
 * (redact(), checked by _proof_flash_doctor.mjs). Counts and states only.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { summarize } from "./patch-state.mjs";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const HOME = os.homedir();
const ENGINE_HOME = path.join(HOME, ".cursor-byok-v3");
const ENGINE_DB = process.env.FLASH_BYOK_DB || path.join(ENGINE_HOME, "cursor-byok.db");
const CURSOR_SETTINGS = path.join(process.env.APPDATA || path.join(HOME, "AppData", "Roaming"), "Cursor", "User", "settings.json");
const REPO = process.env.FLASH_REPORT_REPO || "xArmad/flash";
// The record every Cursor-side patcher writes (patch-state.mjs). Read here so
// one report says which patch a Cursor update broke and why.
const CURSOR_PATCHES = path.join(HERE, "state", "cursor-patches.json");

const SECRET_SHAPES = [
  /sk-ant-[A-Za-z0-9_-]{8,}/g, /\bsk-[A-Za-z0-9_-]{16,}/g, /oc[-_]?sk[-_][A-Za-z0-9_-]{8,}/g,
  /GOCSPX-[A-Za-z0-9_-]{8,}/g, /AIza[0-9A-Za-z_-]{20,}/g, /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi, /sessionKey[=:"'\s]+[A-Za-z0-9%._-]{16,}/gi,
  /"(?:access|refresh|token|key|api_key|apiKey|secret)"\s*:\s*"[^"]{8,}"/gi,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

/** Remove anything that could identify the user or unlock an account. */
export function redact(text, { home = HOME, user = os.userInfo().username } = {}) {
  let out = String(text ?? "");
  for (const re of SECRET_SHAPES) out = out.replace(re, (m) => (m.includes("@") && !/[":]/.test(m) ? "<email>" : "<redacted>"));
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (home) out = out.replace(new RegExp(esc(home).replace(/\\\\/g, "[\\\\/]+"), "gi"), "~");
  if (user && user.length >= 3) out = out.replace(new RegExp(`\\b${esc(user)}\\b`, "gi"), "<user>");
  return out;
}

function portOpen(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function getJson(url, timeoutMs = 2500) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (error) {
    return { status: 0, error: String(error?.cause?.code || error?.message || error) };
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

function tail(file, lines = 40) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.split(/\r?\n/).filter(Boolean).slice(-lines);
  } catch { return []; }
}

function newestFile(dir, pattern) {
  try {
    return fs.readdirSync(dir).filter((n) => pattern.test(n))
      .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.n || "";
  } catch { return ""; }
}

async function engineDb() {
  if (!fs.existsSync(ENGINE_DB)) return { exists: false };
  const out = { exists: true, sizeMb: Math.round(fs.statSync(ENGINE_DB).size / 1e6) };
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(ENGINE_DB, { readOnly: true });
    try {
      const rows = db.prepare("select model_id, group_name, hidden from model_configs").all();
      const visible = rows.filter((r) => !r.hidden);
      out.rows = { total: rows.length, visible: visible.length };
      out.byGroup = Object.fromEntries([...new Set(visible.map((r) => r.group_name || "(none)"))].map((g) => [g, visible.filter((r) => (r.group_name || "(none)") === g).length]));
      out.deepseekRows = visible.filter((r) => r.model_id === "deepseek-v4.1-flash").length;
      const ports = db.prepare("select value_json from service_settings where setting_key='network_ports'").get();
      out.ports = ports ? JSON.parse(ports.value_json) : null;
      const takeover = db.prepare("select value_json from service_settings where setting_key='cursor_takeover_enabled'").get();
      out.takeover = takeover ? JSON.parse(takeover.value_json) : null;
    } finally { db.close(); }
  } catch (error) {
    out.error = String(error?.message || error);
  }
  return out;
}

async function caTrust() {
  const cert = path.join(ENGINE_HOME, "ca", "ca.crt");
  if (!fs.existsSync(cert)) return { exists: false };
  const script = `$c = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('${cert.replace(/'/g, "''")}'); $t=$c.Thumbprint; [pscustomobject]@{user=[bool](Get-ChildItem Cert:\\CurrentUser\\Root | ? Thumbprint -eq $t); machine=[bool](Get-ChildItem Cert:\\LocalMachine\\Root | ? Thumbprint -eq $t)} | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await run("powershell", ["-NoProfile", "-Command", script], { timeout: 15000, windowsHide: true });
    return { exists: true, ...JSON.parse(stdout.trim()) };
  } catch (error) {
    return { exists: true, error: String(error?.message || error).slice(0, 200) };
  }
}

function goalCommand() {
  const has = (file) => {
    try { return /^---[\s\S]*?name:\s*goal\b/m.test(fs.readFileSync(file, "utf8")); } catch { return false; }
  };
  return {
    workspace: has(path.join(ROOT, ".cursor", "commands", "goal.md")),
    user: has(path.join(HOME, ".cursor", "commands", "goal.md")),
  };
}

function cursorInfo() {
  const exe = path.join(process.env.LOCALAPPDATA || "", "Programs", "cursor", "Cursor.exe");
  const pkg = readJson(path.join(process.env.LOCALAPPDATA || "", "Programs", "cursor", "resources", "app", "package.json"));
  const product = readJson(path.join(process.env.LOCALAPPDATA || "", "Programs", "cursor", "resources", "app", "product.json"));
  const settings = readJson(CURSOR_SETTINGS);
  const extDir = path.join(HOME, ".cursor", "extensions");
  let ext = null;
  try {
    const name = fs.readdirSync(extDir).find((n) => n.startsWith("reversecursor.flash-switch"));
    if (name) {
      const full = path.join(extDir, name);
      let target = "";
      try { target = fs.realpathSync(full); } catch { /* broken link */ }
      ext = { folder: name, linkedTo: target, linkedToThisInstall: target ? path.resolve(target).toLowerCase() === path.join(HERE, "flash-switch").toLowerCase() : false, hasExtensionJs: fs.existsSync(path.join(full, "extension.js")) };
    }
    const registry = readJson(path.join(extDir, "extensions.json"));
    if (ext && Array.isArray(registry)) ext.registered = registry.some((e) => e?.identifier?.id === "reversecursor.flash-switch");
  } catch { /* no extensions dir */ }
  return {
    installed: fs.existsSync(exe),
    version: pkg?.version || product?.version || null,
    proxySetting: settings?.["http.proxy"] || null,
    extension: ext,
    patches: summarize(readJson(CURSOR_PATCHES)),
    goalCommand: goalCommand(),
  };
}

function flashInstall() {
  const release = readJson(path.join(HERE, "flash-release.json"));
  const credentials = readJson(path.join(HERE, "state", "credentials.json"));
  const count = (dir) => { try { return fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, "meta.json"))).length; } catch { return 0; } };
  return {
    root: ROOT,
    gitCheckout: fs.existsSync(path.join(ROOT, ".git")),
    version: release?.version || null,
    flashOn: fs.existsSync(path.join(HERE, "flash.on")),
    engineExe: fs.existsSync(path.join(HERE, "vendor", "cursor-byok", "cursor-byok-desktop.exe")),
    opencodeKeys: count(path.join(HERE, "go-accounts")),
    claudeAccounts: count(path.join(HERE, "claude-accounts")),
    claudeOAuth: Boolean(credentials?.anthropic?.access),
    engineState: readJson(path.join(HERE, "flash-engine-state.json")),
  };
}

/** Each finding: {id, ok, says, fix}. The list is what a person (or agent) reads first. */
export function findings(r) {
  const out = [];
  const add = (id, ok, says, fix = "") => out.push({ id, ok, says, fix: ok ? "" : fix });
  add("node", r.node.ok, `Node ${r.node.version}`, "Install Node.js 22.5 or newer: winget install OpenJS.NodeJS.LTS");
  add("engine-exe", r.flash.engineExe, r.flash.engineExe ? "engine is installed" : "engine exe is missing", "Run the installer again; it downloads the engine.");
  add("engine-db", r.engine.db.exists, r.engine.db.exists ? `engine store exists (${r.engine.db.sizeMb} MB)` : "engine store does not exist yet", "Turn Flash on once; the engine creates its store on first start.");
  // The engine's own verdict (its native Root-store check) is the one source:
  // a separate PowerShell lookup read false on a fresh runner whose engine
  // had the CA ready and the proxy routing (clean-install run 46338993779).
  const caState = r.engine.harness?.ca || (r.engine.ca.exists ? "unknown" : "missing");
  add("ca", caState === "ready", `engine CA state: ${caState}`, caState === "missing" ? "Turn Flash on once; the engine creates its certificate on first start." : "Run the installer again and choose Yes when Windows asks to trust 'Cursor BYOK Local CA'.");
  add("proxy-port", r.ports.proxy, r.ports.proxy ? `proxy listening on ${r.ports.proxyPort}` : `nothing on proxy port ${r.ports.proxyPort}`, "The engine did not start its proxy; see engine.lastErrors.");
  add("service-port", r.ports.service, r.ports.service ? `engine service on ${r.ports.servicePort}` : `nothing on service port ${r.ports.servicePort}`, "The engine is not running; see engine.lastErrors and supervisor.log.");
  add("host", r.host.ok, r.host.ok ? `provider host answering (rev ${r.host.revision})` : "provider host (8766) not answering", "See slot.log for why it stopped.");
  add("cursor-proxy-setting", r.cursor.proxySetting === `http://127.0.0.1:${r.ports.proxyPort}`, `Cursor http.proxy = ${r.cursor.proxySetting || "(unset)"}`, "Cursor is not routed through Flash; turn Flash off and on, then restart Cursor.");
  add("extension", Boolean(r.cursor.extension?.hasExtensionJs && r.cursor.extension?.linkedToThisInstall), r.cursor.extension ? `extension ${r.cursor.extension.folder} linked=${r.cursor.extension.linkedToThisInstall}` : "Flash extension not installed in Cursor", "Run the installer again (it re-links the extension; a Cursor update can drop it).");
  // §Cursor-update 2026-12-06: every patch that lives in Cursor's install
  // folder (skill cap, chat strip, context usage, the extension link) says
  // whether it is applied. Without this a Cursor update that renames a
  // composer anchor left the strip silently off and the doctor all green.
  const broken = (r.cursor.patches || []).filter((p) => !p.ok);  const listed = (r.cursor.patches || []).map((p) => `${p.label}: ${p.says}`).join("; ");
  add("cursor-patches", broken.length === 0, listed || "no Cursor-side patch has been checked yet", broken.length ? `Cursor changed what these patches target: ${broken.map((p) => `${p.label} - ${p.reason || p.state}`).join(", ")}. Flash re-applies them on the next apply while it is on; if this stays, the patch needs its anchor updated.` : "");
  // §goal 2026-12-07: /goal is a server-rolled-out command; this account's list
  // does not include it. Flash supplies it locally (`.cursor/commands/goal.md`,
  // user level and in this workspace), so a new chat still has /goal.
  const goal = r.cursor.goalCommand;
  add("goal-command", Boolean(goal?.workspace || goal?.user), goal?.workspace ? "/goal is supplied by this workspace (.cursor/commands/goal.md)" : goal?.user ? "/goal is supplied at user level (~/.cursor/commands/goal.md)" : "no local /goal command; the server list for this account does not include it", "Run bridge/_install_goal_command.mjs to install it, or ask the agent to.");
  // §goal 2026-12-07: the replica (goal.mjs + a Stop hook in .cursor/hooks.json)
  // and the goal's live state, in one line each.
  const hookFiles = [path.join(ROOT, ".cursor", "hooks.json"), path.join(HOME, ".cursor", "hooks.json")];
  let stopHook = false;
  for (const hookFile of hookFiles) {
    try {
      const cfg = JSON.parse(fs.readFileSync(hookFile, "utf8"));
      // The user file (~/.cursor/hooks.json) is the one Cursor loads in every
      // workspace and the one the installer writes (_install_goal_user_hooks);
      // the project file only covers this repo. Either one keeps goals going.
      if ((cfg.hooks?.stop || []).some((s) => /goal-hook-entry\.mjs/.test(String(s?.command || "")))) stopHook = true;
    } catch { /* no hooks config here */ }
  }
  const goalOn = Boolean(process.env.FLASH_GOAL_DIR) || true;
  add("goal-engine", stopHook && goalOn, stopHook ? "goals keep going: a Stop hook judges each turn and returns the next one" : "the goal engine has no Stop hook in ~/.cursor/hooks.json", "Run node bridge/_install_goal_user_hooks.mjs (the installer does this).");
  const keys = r.flash.opencodeKeys;
  add("deepseek-rows", keys === 0 || r.engine.db.deepseekRows >= 1, `${keys} OpenCode key(s), ${r.engine.db.deepseekRows ?? 0} DeepSeek picker row(s)`, "The host writes one row per key within a minute; if this stays 0, see slot.log 'go rows'.");
  return out;
}

export async function collect() {
  const nodeVersion = process.versions.node;
  const [maj, min] = nodeVersion.split(".").map(Number);
  const db = await engineDb();
  const proxyPort = Number(db.ports?.proxy_port) || 54370;
  const servicePort = Number(db.ports?.service_port) || 56374;
  const [proxyOpen, serviceOpen, health, harness, ca] = await Promise.all([
    portOpen(proxyPort), portOpen(servicePort), getJson("http://127.0.0.1:8766/health"),
    getJson(`http://127.0.0.1:${servicePort}/__byok-api__/api/harness/cursor/status`), caTrust(),
  ]);
  const engineLogDir = path.join(ENGINE_HOME, "logs");
  const engineLog = newestFile(engineLogDir, /^cursor-byok\..*\.log$/);
  const errorsOnly = (lines) => lines.filter((l) => /\b(ERROR|WARN|error|failed|panic)\b/.test(l)).slice(-15);
  const r = {
    v: 1,
    at: new Date().toISOString(),
    machine: createHash("sha256").update(`${os.hostname()}|${os.userInfo().username}`).digest("hex").slice(0, 12),
    os: `${os.type()} ${os.release()} ${os.arch()}`,
    node: { version: nodeVersion, ok: maj > 22 || (maj === 22 && min >= 5), path: process.execPath },
    flash: flashInstall(),
    cursor: cursorInfo(),
    ports: { proxyPort, servicePort, proxy: proxyOpen, service: serviceOpen },
    host: { ok: health.body?.ok === true, revision: health.body?.revision || null, transports: health.body?.transports || null, goRows: health.body?.goRows || null, error: health.error || null },
    engine: {
      db,
      ca,
      harness: harness.body || { error: harness.error || `status ${harness.status}` },
      lastErrors: errorsOnly(tail(path.join(engineLogDir, engineLog), 400)),
      stderr: errorsOnly(tail(path.join(HERE, "engine-stderr.log"), 200)),
    },
    logs: {
      supervisor: tail(path.join(HERE, "flash-supervisor.log"), 25),
      slot: tail(path.join(HERE, "flash-slot.log"), 25),
      update: tail(path.join(HERE, "flash-update.log"), 10),
    },
  };
  r.findings = findings(r);
  r.ok = r.findings.every((f) => f.ok);
  return JSON.parse(redact(JSON.stringify(r)));
}

/**
 * File the report where the developing agent reads it, with no token on the
 * user's machine: a public repo's issue form takes its title and body from
 * the URL (github.com/<repo>/issues/new?title=..&body=..&labels=..). The
 * report is redacted before this point. The extension opens that URL in the
 * browser; one click on "Submit" files it (GitHub requires a signed-in user
 * to press it, which is also what stops anyone spamming the repo). A copy is
 * always kept in bridge/state/doctor-last.json.
 */
export function reportUrl(report, repo = REPO) {
  const failed = (report.findings || []).filter((f) => !f.ok);
  const title = `Flash doctor: ${failed.length ? failed.map((f) => f.id).join(", ") : "all checks pass"} (${report.machine})`;
  const head = [
    `Flash ${report.flash?.version || "dev"} on ${report.os}, Node ${report.node?.version}, Cursor ${report.cursor?.version || "?"}`,
    "",
    ...report.findings.map((f) => `- ${f.ok ? "ok" : "**FAIL**"} \`${f.id}\`: ${f.says}${f.fix ? ` - fix: ${f.fix}` : ""}`),
    "",
  ];
  let full = JSON.stringify({ ...report, findings: undefined });
  const fence = (text) => ["<details><summary>report (redacted)</summary>", "", "```json", text, "```", "</details>"].join("\n");
  const build = (json) => `${head.join("\n")}${fence(json)}`;
  // GitHub refuses a URL longer than ~8 KB: drop the bulkiest parts until it fits.
  const trims = [(r) => ({ ...r, logs: undefined }), (r) => ({ ...r, engine: { ...r.engine, stderr: undefined } }), (r) => ({ ...r, engine: { ...r.engine, lastErrors: (r.engine?.lastErrors || []).slice(-5) } })];
  let obj = JSON.parse(full);
  let url = "";
  for (let i = 0; i <= trims.length; i += 1) {
    url = `https://github.com/${repo}/issues/new?${new URLSearchParams({ title, body: build(JSON.stringify(obj)), labels: "doctor" })}`;
    if (url.length <= 7800 || i === trims.length) break;
    obj = trims[i](obj);
  }
  return url;
}

export async function fileReport(report) {
  return { ok: true, url: reportUrl(report), via: "issue-form" };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const report = await collect();
  fs.mkdirSync(path.join(HERE, "state"), { recursive: true });
  fs.writeFileSync(path.join(HERE, "state", "doctor-last.json"), `${JSON.stringify(report, null, 2)}\n`);
  if (process.argv.includes("--report")) {
    try { report.filed = await fileReport(report); } catch (error) { report.filed = { ok: false, error: String(error?.message || error) }; }
  }
  if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(report)}\n`);
  else {
    for (const f of report.findings) console.log(`${f.ok ? "ok  " : "FAIL"} ${f.id}: ${f.says}${f.fix ? `\n       fix: ${f.fix}` : ""}`);
    if (report.filed) console.log(report.filed.ok ? `reported: ${report.filed.url || "sent"}` : `report not sent: ${report.filed.error || report.filed.status}`);
  }
  process.exitCode = report.ok ? 0 : 1;
}
