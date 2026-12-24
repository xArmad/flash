#!/usr/bin/env node
/**
 * The clean-machine check: what a brand-new Windows laptop does, from the
 * public one-liner to a working DeepSeek row, with nothing of the owner's.
 * GitHub runs it on a fresh runner after every release
 * (.github/workflows/clean-install.yml); the result is a doctor report.
 *
 *   node bridge/_e2e_clean_install.mjs --install-dir <dir>
 *
 * Steps checked, in the owner's order (2026-11-29):
 *   E1 the installer finishes with Node already present (the runner has it)
 *   E2 the engine starts on a machine that never had it: store, CA, ports
 *   E3 the CA is trusted for the user without admin, the proxy listens on 54370
 *   E4 Cursor's settings.json points at the proxy
 *   E5 four OpenCode keys added through the panel API become four DeepSeek rows
 *   E6 selecting an account never touches ~/.pi (no ENOENT, no file created)
 *   E7 the doctor reports every check ok
 *   E8 /goal and /judge are installed, look in the folder Flash is in, and a chat
 *      can be given its own judge there
 * Keys here are fake: the rows are written from them; no request goes out.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const arg = (name) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : ""; };
const installDir = path.resolve(arg("--install-dir") || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "Flash"));
const bridge = path.join(installDir, "bridge");
const results = [];
const check = async (id, name, fn) => {
  try { const detail = await fn(); results.push({ id, ok: true, name, detail: detail || "" }); console.log(`PASS ${id} ${name}${detail ? ` - ${detail}` : ""}`); }
  catch (error) { results.push({ id, ok: false, name, detail: String(error?.message || error) }); console.log(`FAIL ${id} ${name} - ${error?.message || error}`); }
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(1000); }
  throw new Error(`${label} (waited ${Math.round(ms / 1000)} s${last instanceof Error ? `: ${last.message}` : ""})`);
}
async function post(pathname, body) {
  const r = await fetch(`http://127.0.0.1:8771${pathname}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${pathname} -> ${r.status} ${text.slice(0, 200)}`);
  return JSON.parse(text || "{}");
}
const piAuth = path.join(os.homedir(), ".pi", "agent", "auth.json");

await check("E1", "the one-liner installer finished", async () => {
  assert(fs.existsSync(path.join(bridge, "flash-update.mjs")), `no install at ${installDir}`);
  assert(fs.existsSync(path.join(bridge, "vendor", "cursor-byok", "cursor-byok-desktop.exe")), "engine exe missing");
  return installDir;
});

await check("E2", "the engine created its store and CA on first start", async () => {
  const home = path.join(os.homedir(), ".cursor-byok-v3");
  await waitFor(() => fs.existsSync(path.join(home, "cursor-byok.db")) && fs.existsSync(path.join(home, "ca", "ca.crt")), 90_000, "no engine store/CA");
  return home;
});

await check("E3", "CA trusted for the user and the proxy listening on 54370", async () => {
  // The engine's own verdict: an elevated install trusts in the machine store,
  // a normal one in the user store; the engine checks both.
  const { DatabaseSync } = await import("node:sqlite");
  const d = new DatabaseSync(path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db"), { readOnly: true });
  const port = (() => { try { return JSON.parse(d.prepare("select value_json from service_settings where setting_key='network_ports'").get().value_json).service_port; } finally { d.close(); } })();
  const status = await waitFor(async () => { const r = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/harness/cursor/status`, { signal: AbortSignal.timeout(5000) }); const j = await r.json(); return j.ca === "ready" ? j : null; }, 60_000, "engine CA not ready");
  assert(status.integration === "enabled", `takeover is ${status.integration}`);
  await waitFor(async () => {
    const net = await import("node:net");
    return await new Promise((resolve) => { const s = net.connect(54370, "127.0.0.1"); s.once("connect", () => { s.destroy(); resolve(true); }); s.once("error", () => resolve(false)); });
  }, 90_000, "nothing listening on 54370");
  return "trusted, listening";
});

await check("E4", "Cursor settings.json points at the proxy", async () => {
  const settings = path.join(process.env.APPDATA || "", "Cursor", "User", "settings.json");
  const doc = await waitFor(() => { try { return JSON.parse(fs.readFileSync(settings, "utf8")); } catch { return null; } }, 60_000, `no ${settings}`);
  assert(doc["http.proxy"] === "http://127.0.0.1:54370", `http.proxy is ${doc["http.proxy"]}`);
  return doc["http.proxy"];
});

await check("E5", "four OpenCode keys become one DeepSeek picker row plus three hidden backups", async () => {
  await waitFor(async () => (await fetch("http://127.0.0.1:8766/health", { signal: AbortSignal.timeout(3000) })).ok, 90_000, "provider host not answering");
  for (let i = 1; i <= 4; i += 1) await post("/control/go-add", { label: `Go ${i}`, key: `e2e-fake-opencode-key-${i}-${"x".repeat(24)}` });
  const { DatabaseSync } = await import("node:sqlite");
  const db = path.join(os.homedir(), ".cursor-byok-v3", "cursor-byok.db");
  // Since 2026-12-08 the picker shows ONE row per model; every other account is
  // a hidden row with its own key that the engine still routes to (go-model-rows
  // desiredGoRows). This check asserted four visible rows, and the one-liner
  // failed on line 1 before it ever ran, so the stale count went unseen.
  const rows = await waitFor(() => {
    const d = new DatabaseSync(db, { readOnly: true });
    try {
      const r = d.prepare("select sum(hidden=0) as shown, sum(hidden=1) as carriers from model_configs where model_id='deepseek-v4.1-flash' and base_url like '%opencode.ai%' and length(api_key) > 0").get();
      return Number(r.shown) + Number(r.carriers) >= 4 ? r : null;
    } finally { d.close(); }
  }, 90_000, "DeepSeek rows did not appear");
  assert(Number(rows.shown) === 1, `the picker shows ${rows.shown} DeepSeek rows, expected exactly one`);
  assert(Number(rows.carriers) === 3, `${rows.carriers} hidden backup rows, expected three`);
  return "1 visible, 3 hidden backups";
});

await check("E6", "selecting an account never needs ~/.pi", async () => {
  const before = fs.existsSync(piAuth);
  const control = await (await fetch("http://127.0.0.1:8771/control", { signal: AbortSignal.timeout(15_000) })).json();
  const go = control.go || [];
  assert(go.length >= 4, `panel lists ${go.length} OpenCode accounts`);
  await post("/control/go-use", { id: go[1].id });
  assert(fs.existsSync(piAuth) === before, "~/.pi/agent/auth.json was created");
  return `selected ${go[1].label}; ~/.pi present=${before}`;
});

await check("E7", "the doctor reports every check ok", async () => {
  const out = spawnSync(process.execPath, ["--no-warnings", path.join(bridge, "flash-doctor.mjs"), "--json"], { encoding: "utf8", timeout: 120_000 });
  const report = JSON.parse(out.stdout.trim().split(/\r?\n/).pop());
  fs.writeFileSync(path.join(os.tmpdir(), "flash-clean-doctor.json"), JSON.stringify(report, null, 2));
  // A runner has no Cursor app: no extension to install and no files to patch.
  const needCursor = report.cursor.version ? [] : ["extension", "cursor-patches"];
  const real = report.findings.filter((f) => !f.ok && !needCursor.includes(f.id));
  assert(real.length === 0, real.map((f) => `${f.id}: ${f.says}`).join("; "));
  return "ok";
});

await check("E8", "/goal and /judge find this install, and a chat can have its own judge", async () => {
  for (const [name, script] of [["goal", "goal.mjs"], ["judge", "goal-judge.mjs"]]) {
    const text = fs.readFileSync(path.join(os.homedir(), ".cursor", "commands", `${name}.md`), "utf8");
    assert(text.includes("%LOCALAPPDATA%\\Flash"), `/${name} never looks in %LOCALAPPDATA%\\Flash`);
    assert(fs.existsSync(path.join(bridge, script)), `${script} is not installed`);
  }
  assert(fs.existsSync(path.join(os.homedir(), ".cursor", "commands", "self-review.md")), "/self-review is not installed");
  const judge = (...args) => spawnSync(process.execPath, ["--no-warnings", path.join(bridge, "goal-judge.mjs"), ...args], { encoding: "utf8", timeout: 60_000 });
  const set = judge("chat", "claude", "--chat", "e2e-chat");
  assert(set.status === 0, `setting a chat judge failed: ${set.stdout}${set.stderr}`);
  const chats = JSON.parse(judge("chats").stdout);
  assert(chats.length === 1 && chats[0].chat === "e2e-chat", `chats says ${JSON.stringify(chats)}`);
  return "both installed";
});

const passed = results.filter((r) => r.ok).length;
console.log(`clean install: ${passed}/${results.length} passed`);
fs.writeFileSync(path.join(os.tmpdir(), "flash-clean-install.json"), JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
process.exitCode = passed === results.length ? 0 : 1;
