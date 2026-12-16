const vscode = require("vscode");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");

// If anything below fails to load (a missing file, a syntax error, a
// library that moved), VS Code reports only "activating extension failed"
// and nothing on disk says which line. Write the real error next to the
// other patch state, and into the Flash output channel, then rethrow so
// Cursor still shows its own message. (Seen live on 3.33.23: no activation
// line and no reason; this is the reason.)
function flashLoadError(err) {
  const message = err && err.stack ? err.stack : String(err);
  try {
    const here = path.dirname(__filename);
    const stateDir = path.join(here, "..", "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "extension-load-error.txt"), message + "\n", "utf8");
  } catch { /* never mask the original error */ }
  try {
    const channel = vscode.window && typeof vscode.window.createOutputChannel === "function"
      ? vscode.window.createOutputChannel("Flash")
      : null;
    if (channel) { channel.appendLine(message); channel.show(true); }
  } catch { /* the channel is optional */ }
}

const { getControl, postControl, panelHtml, applyMessage, ensureOutcome, skillCapStatus, supervisorStatus, cursorPatchRecord } = (() => {
  try {
    return require("./control");
  } catch (err) {
    flashLoadError(err);
    throw err;
  }
})();

// Judge controls (the "Flash: Choose Goal Judge" command). Loaded the same way,
// so a broken optional module reports itself instead of taking the extension down.
let judge = null;
try {
  judge = require("./judge");
} catch (err) {
  flashLoadError(err);
}

// The extension folder is a junction to <install>\bridge\flash-switch, so its
// parent is the bridge on every machine; the old fixed path stays as a fallback.
const OWN_BRIDGE = (() => { try { return path.resolve(fs.realpathSync(__dirname), ".."); } catch { return ""; } })();
const FALLBACK_BRIDGE = OWN_BRIDGE && fs.existsSync(path.join(OWN_BRIDGE, "flash.ps1"))
  ? OWN_BRIDGE
  : path.join(require("os").homedir(), "Documents", "reversecursor", "bridge");

function bridgeDir() {
  const configured = vscode.workspace.getConfiguration("flash").get("bridge");
  if (configured && fs.existsSync(path.join(configured, "flash.ps1"))) return configured;
  if (fs.existsSync(path.join(FALLBACK_BRIDGE, "flash.ps1"))) return FALLBACK_BRIDGE;
  return configured || FALLBACK_BRIDGE;
}

function flagPath() {
  return path.join(bridgeDir(), "flash.on");
}

function isOn() {
  return fs.existsSync(flagPath());
}

let engineState = "unknown";
// §89: why the engine is not running (shown on the page's status card)
let engineReason = "";

// §69h 2026-11-05 — owner: *"Couldn't there be a better way to access the
// controls? […] I don't want to keep having my claude desktop app open just
// to look at my usage"*. The pill used to say only `⚡ Flash`, so every
// usage check meant `Ctrl+Shift+P` → "flash controls" → read → close. A real
// glance should cost **zero clicks**: the live numbers live on the pill
// itself, and hovering it shows the Claude-desktop-style breakdown in a
// MarkdownString tooltip. The panel is kept for drill-down (flip, sign-in,
// forget, Go keys) — it is no longer the primary read path.
//
// The data comes from the same control server `/control` endpoint the panel
// uses (`127.0.0.1:8771`). It is NOT asked with `?fresh=1` here: the pill is
// a tight-loop poller at `STATUS_REFRESH_MS` (default 15 s) and the
// control-server cache already protects Anthropic's /usage from being hit
// more than once per 60 s. Cache fall-through means a slow /usage never
// makes the pill blank — it keeps showing yesterday's numbers with the
// _Updated Ns ago_ footer telling the truth.
const STATUS_REFRESH_MS = Number(process.env.FLASH_STATUS_REFRESH_MS) || 15000;

// §69o 2026-11-06 — the chat-strip IIFE in the renderer POSTs to
// /control/open when the owner clicks it. The extension host is the only
// side that can call vscode.commands.executeCommand('flash.controls'), so
// it long-polls the matching GET endpoint and executes the command when
// the server resolves a waiter. 25 s matches the server's internal timeout
// so one request-response pair lines up with one sleep cycle.
const OPEN_POLL_TIMEOUT_MS = Number(process.env.FLASH_OPEN_POLL_TIMEOUT_MS) || 25000;

// Shared across the open-poll loop so a shutdown can end the next sleep.
// Returned as a disposable from startOpenPollLoop so unit tests can stop
// it without mutating module state.
async function startOpenPollLoop({
  fetchImpl = globalThis.fetch,
  executeCommand = (id) => vscode.commands.executeCommand(id),
  signalShouldStop = () => false,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  // Overridable so the host proof can watch iterations without waiting
  // for real network backoff.
  backoffMs = 2000,
  timeoutMs = OPEN_POLL_TIMEOUT_MS,
} = {}) {
  while (!signalShouldStop()) {
    let openRequested = false;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs + 5000);
      const r = await fetchImpl(
        `http://127.0.0.1:8771/control/open-wait?timeout=${timeoutMs}`,
        { signal: ctrl.signal, cache: "no-store" },
      );
      clearTimeout(t);
      if (r && r.ok) {
        const data = await r.json().catch(() => ({ open: false }));
        openRequested = Boolean(data && data.open);
      }
    } catch {
      // Network error (server down, aborted, DNS, …). Back off before the
      // next poll so a stopped control server does not spin the CPU. The
      // 2 s wait matches the extension's existing re-attach cadence.
      await sleep(backoffMs);
      continue;
    }
    if (openRequested) {
      try { await executeCommand("flash.controls"); } catch { /* ignored */ }
    }
  }
}

// §69n 2026-11-06 — `go` (OpenCode) accounts and the `hot` provider now
// ride on the cache too. `hot` comes from the renderer's IIFE which
// detects the composer's model picker and POSTs to /control/hot. The
// pill reads it back here to keep its 1-liner in sync with the chat.
let usageCache = { at: 0, active: null, accounts: [], go: [], hot: null, error: null };

function fetchUsageOnce(fetchImpl = globalThis.fetch) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  return fetchImpl("http://127.0.0.1:8771/control", { signal: ctrl.signal })
    .then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .finally(() => clearTimeout(timer));
}

// §69p: `onFresh` is an optional callback invoked with the raw /control
// payload on a successful fetch. activate() uses it to feed its
// `lastGoodControl` cache so the panel can paint instantly on next open
// without a second network trip. The cache is a side-effect only — it
// never changes the pill's usageCache behaviour.
async function refreshUsage(fetchImpl = globalThis.fetch, onFresh = null) {
  if (!isOn()) {
    // Flash off — clear so stale amber bars do not linger on the tooltip.
    usageCache = { at: Date.now(), active: null, accounts: [], go: [], hot: null, error: null };
    return;
  }
  try {
    const data = await fetchUsageOnce(fetchImpl);
    const accounts = Array.isArray(data?.accounts) ? data.accounts.filter((a) => a && a.enabled !== false) : [];
    const go = Array.isArray(data?.go) ? data.go.filter((a) => a && a.enabled !== false) : [];
    const hot = data?.hot === "claude" || data?.hot === "go" ? data.hot : null;
    usageCache = { at: Date.now(), active: data?.active || null, accounts, go, hot, error: null };
    if (onFresh) { try { onFresh(data); } catch { /* never breaks the pill */ } }
  } catch (err) {
    // Keep last-known accounts so the pill never blanks mid-chat. The error
    // only surfaces if the cache is still empty (first run before the server
    // was up).
    usageCache = { ...usageCache, at: Date.now(), error: err instanceof Error ? err.message : String(err) };
  }
}

function pctFields(usage) {
  const u = usage || {};
  const session = Number.isFinite(Number(u.fiveHour))
    ? Number(u.fiveHour)
    : Number.isFinite(Number(u.rolling))
      ? Number(u.rolling)
      : null;
  const week = Number.isFinite(Number(u.week)) ? Number(u.week) : null;
  const month = Number.isFinite(Number(u.month)) ? Number(u.month) : null;
  return { session, week, month };
}

function worstPercent(accounts) {
  let worst = 0;
  for (const a of accounts) {
    const u = a?.usage || {};
    for (const key of ["fiveHour", "rolling", "week", "month"]) {
      const v = Number(u[key]);
      if (Number.isFinite(v) && v > worst) worst = v;
    }
  }
  return worst;
}

// §69n 2026-11-06 — provider-aware pill picker. The chat-footer IIFE
// reads the composer's model button and tells /control which provider
// the next request will spend on; the pill mirrors that so one glance
// at the status bar always matches the number *for the model about to
// run*. When `cache.hot` is "go" but there is no live go account, we
// fall back to Claude so the pill never blanks on a config gap.
function activePair(cache) {
  const hot = cache.hot || "claude";
  if (hot === "go") {
    const gos = cache.go || [];
    if (gos.length) {
      const chosen = gos.find((a) => a.selected) || gos[0];
      return { ...pctFields(chosen.usage), provider: "go" };
    }
  }
  const list = cache.accounts || [];
  if (!list.length) return null;
  const active = list.find((a) => a.id === cache.active) || list.find((a) => a.selected) || list[0];
  if (!active) return null;
  // §86: a Console API key has no session/week window; it has a bill. The
  // pill shows what it cost today, the tooltip the month and the room left.
  if (active.kind === "api") {
    return { session: null, week: null, provider: "claude", api: true, spend: active.spend || null, room: active.apiRoom || null, label: active.label || "" };
  }
  return { ...pctFields(active.usage), provider: "claude" };
}

function formatPct(v) {
  return v == null ? "–" : `${Math.round(v)}%`;
}

// §86: USD with the precision the size calls for: $0.0042, $0.37, $12.40
function formatUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "–";
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return n === 0 ? "$0" : `$${n.toFixed(4)}`;
}

// Claude Desktop style: 20-wide bar in monospace so lines align inside the
// MarkdownString code block. Filled = █, empty = ░ so the contrast survives
// dark and light themes.
const BAR_WIDTH = 20;
function bar(pct) {
  const n = Math.max(0, Math.min(BAR_WIDTH, Math.round((Number(pct) / 100) * BAR_WIDTH)));
  return "█".repeat(n) + "░".repeat(BAR_WIDTH - n);
}

function formatReset(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const timeOpts = { hour: "numeric", minute: "2-digit" };
    const dateOpts = { weekday: "short", hour: "numeric", minute: "2-digit" };
    return `resets ${d.toLocaleString([], sameDay ? timeOpts : dateOpts)}`;
  } catch {
    return "";
  }
}

const TOOLTIP_WINDOWS = [
  { key: "fiveHour", resetKey: "fiveHourResetsAt", label: "Current session" },
  { key: "rolling",  resetKey: "rollingResetsAt",  label: "Current session" },
  { key: "week",     resetKey: "weekResetsAt",     label: "This week" },
  { key: "month",    resetKey: "monthResetsAt",    label: "This month" },
];

function usageBlock(usage) {
  const u = usage || {};
  const rows = [];
  for (const w of TOOLTIP_WINDOWS) {
    const v = Number(u[w.key]);
    if (!Number.isFinite(v)) continue;
    const reset = formatReset(u[w.resetKey]);
    const tail = reset ? `  ·  ${reset}` : "";
    rows.push(`${w.label.padEnd(16, " ")} ${bar(v)} ${String(Math.round(v)).padStart(3)}%${tail}`);
  }
  return rows.join("\n");
}

// §86: the Console key's block: spend today / this month, requests today, and
// the per-minute room Anthropic reported last (requests, input, output tokens).
function apiBlock(account) {
  const s = account?.spend || {};
  const r = account?.apiRoom || {};
  const rows = [];
  rows.push(`${"Spent today".padEnd(16, " ")} ${formatUsd(s.usdToday ?? 0)}${Number(s.requestsToday) ? `  ·  ${s.requestsToday} requests` : ""}`);
  rows.push(`${"This month".padEnd(16, " ")} ${formatUsd(s.usdMonth ?? 0)}`);
  const room = (label, remaining, limit) => {
    if (!Number.isFinite(Number(limit)) || Number(limit) <= 0) return;
    const left = Number.isFinite(Number(remaining)) ? Number(remaining) : null;
    const pct = left == null ? null : Math.round(((Number(limit) - left) / Number(limit)) * 100);
    rows.push(`${label.padEnd(16, " ")} ${pct == null ? "" : `${bar(pct)} ${String(pct).padStart(3)}%`}  ${left == null ? "" : `${left.toLocaleString()} of ${Number(limit).toLocaleString()} left`}`.trimEnd());
  };
  room("Requests/min", r.requestsRemaining, r.requestsLimit);
  room("Input tok/min", r.inputTokensRemaining, r.inputTokensLimit);
  room("Output tok/min", r.outputTokensRemaining, r.outputTokensLimit);
  if (account?.exhaustedUntil) rows.push(`${"Cooling".padEnd(16, " ")} ${formatReset(account.exhaustedUntil) || "until re-selected"}`);
  return rows.join("\n");
}

function buildTooltip() {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = true;
  md.supportThemeIcons = true;
  md.appendMarkdown("### $(zap) Flash — Usage\n\n");
  if (!isOn()) {
    md.appendMarkdown("_Flash is off. Click to open controls._");
    return md;
  }
  const hasClaude = usageCache.accounts.length > 0;
  const hasGo = (usageCache.go || []).length > 0;
  const hot = usageCache.hot || "claude";
  if (!hasClaude && !hasGo) {
    md.appendMarkdown(usageCache.error
      ? `_${usageCache.error.replace(/[*_`]/g, "")}_\n\n`
      : "_No enabled accounts._\n\n");
  } else {
    // §69n: render BOTH provider sections when either side has accounts.
    // Order: whichever provider is "hot" (what the next chat will spend
    // on) goes first so the owner's eye lands on it at hover time.
    const sections = [];
    if (hasClaude) sections.push({ kind: "claude", title: "Claude", list: usageCache.accounts });
    if (hasGo) sections.push({ kind: "go", title: "OpenCode", list: usageCache.go });
    sections.sort((a, b) => (a.kind === hot ? -1 : b.kind === hot ? 1 : 0));

    for (const sec of sections) {
      if (sections.length > 1) {
        const hotMark = sec.kind === hot ? " $(circle-filled)" : "";
        md.appendMarkdown(`#### ${sec.title}${hotMark}\n\n`);
      }
      for (const a of sec.list) {
        const name = String(a.label || a.id || "Account").replace(/[*_`]/g, "");
        const plan = a.plan ? ` · ${String(a.plan).replace(/[*_`]/g, "")}` : "";
        const isActive = sec.kind === "claude"
          ? a.id === usageCache.active
          : Boolean(a.selected);
        const activeMark = isActive ? " $(circle-filled)" : "";
        md.appendMarkdown(`**${name}**${plan}${activeMark}\n\n`);
        // §86: an API key shows its bill and room, not a session/week bar
        const block = a.kind === "api" ? apiBlock(a) : usageBlock(a.usage);
        if (block) md.appendCodeblock(block, "");
        md.appendMarkdown("\n");
      }
    }
  }
  const ageS = Math.max(0, Math.round((Date.now() - (usageCache.at || Date.now())) / 1000));
  md.appendMarkdown(`---\n_Updated ${ageS}s ago · click to open Flash controls_`);
  return md;
}

function statusText() {
  if (!isOn()) return "$(zap) Flash off";
  // §89: the pill itself says when Flash is on but not serving (it used to
  // keep showing usage numbers; only the tooltip knew)
  if (engineState === "error" || engineState === "manual") return "$(warning) Flash not running";
  if (engineState === "busy") return "$(zap) Flash starting";
  const pair = activePair(usageCache);
  // §86: the API key's pill reads "$0.37 today" (what this key cost so far today)
  if (pair?.api) return `$(zap) api ${formatUsd(pair.spend?.usdToday ?? 0)} today`;
  if (!pair || (pair.session == null && pair.week == null)) return "$(zap) Flash";
  // §69n: when the composer is set to an OpenCode-routed model the pill
  // shows OpenCode's numbers. A leading `oc` tag disambiguates the glance
  // — otherwise a 17%/0% that only moves when you flip models would read
  // as broken. Claude mode stays untagged (default read path).
  const tag = pair.provider === "go" ? "oc " : "";
  return `$(zap) ${tag}${formatPct(pair.session)} · ${formatPct(pair.week)}w`;
}

function statusBackground() {
  if (!isOn()) return undefined;
  // §74: color from the provider whose numbers the pill shows (activePair).
  // It used to read the Claude accounts only, so an OpenCode account at 95%
  // painted amber next to its own red-level numbers.
  const pair = activePair(usageCache);
  const worst = worstPercent(pair?.provider === "go" ? (usageCache.go || []) : (usageCache.accounts || []));
  // Red when the account closest to the cap is above 90%. Amber otherwise
  // (the "Flash is on" baseline — kept so the pill still looks different
  // from the rest of the status bar).
  return new vscode.ThemeColor(
    worst > 90 ? "statusBarItem.errorBackground" : "statusBarItem.warningBackground",
  );
}

function paint(item) {
  const on = isOn();
  item.text = statusText();
  if (!on) {
    item.tooltip = buildTooltip();
  } else if (engineState === "busy") {
    item.tooltip = "Flash is starting. Another engine operation holds the lock.";
  } else if (engineState === "manual") {
    item.tooltip = "Flash needs manual recovery. Open Flash controls.";
  } else if (engineState === "error") {
    item.tooltip = "Flash did not become ready. Open Flash controls.";
  } else {
    item.tooltip = buildTooltip();
  }
  item.backgroundColor = statusBackground();
  item.show();
}

// The owner toggled Flash from the command palette and the bottom pill
// vanished until the script returned. The spinner was that gap. Paint the
// flag state before powershell starts, and never replace the zap with a spinner.
function setFlag(turnOn) {
  const flag = flagPath();
  if (turnOn) {
    fs.writeFileSync(flag, "");
    return;
  }
  try { fs.unlinkSync(flag); } catch { /* already off */ }
}

// One PowerShell at a time. Opening a window used to start `ensure` while the
// owner could still click the pill, and `off` ran beside it: ensure had already
// read flash.on, so it started a supervisor after off had stopped the pair.
// Off then left a fresh proxy behind with the switch saying off. Queuing also
// means a second ensure waits for the first instead of starting a second
// supervisor.
let engineChain = Promise.resolve();

function queueEngine(task) {
  const next = engineChain.then(task, task);
  engineChain = next.then(() => {}, () => {});
  return next;
}

/**
 * §89: why Flash is on but not running, in the owner's words, from what
 * `flash.ps1 status` reports and the last line the failed script printed.
 */
function startFailureReason(status, output) {
  const lines = String(output || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("{") && !l.startsWith("*"));
  const said = lines.length ? lines[lines.length - 1] : "";
  if (status?.deadHold) return "Flash stopped itself after repeated crashes. Press Start again to clear that and retry.";
  if (/foreign process/i.test(said)) return `Another program is using Flash's ports (${said.replace(/^.*foreign process:\s*/i, "")}). Close it, then press Start again.`;
  const missing = [];
  if (status && !status.supervisor) missing.push("the supervisor is not running");
  if (status && status.slot === false) missing.push("the provider host (port 8766) is not answering");
  if (status && status.proxyPort === false) missing.push("the Cursor proxy (port 54370) is not answering");
  if (status && status.servicePort === false) missing.push("the proxy's service port is not answering");
  if (status?.busy) return "Another start or stop is still running. This page updates when it finishes.";
  if (missing.length) return `It did not come up: ${missing.join("; ")}.`;
  return said || "The start script did not finish.";
}

async function switchFlash(turnOn, item, refresh) {
  setFlag(turnOn);
  engineReason = "";
  if (turnOn) engineState = "busy";
  paint(item);
  if (refresh) refresh().catch(() => {});
  let code = 0;
  try {
    code = await queueEngine(async () => {
      // A click that landed while another script was running owns the switch
      // now; this one would only undo it.
      if (isOn() !== turnOn) return 0;
      const { code: result, output } = await runCapture(turnOn ? "on" : "off");
      if (!turnOn) {
        engineState = "off";
        return result;
      }
      if (result === 0) {
        engineState = "ready";
        return 0;
      }
      // §89: a start that failed or ran long does NOT turn the switch off.
      // Deleting flash.on here is what made Flash "turn itself off": the
      // supervisor (which keeps healing while the flag exists) lost its
      // reason to run, port 8766 went away and every prompt failed, with one
      // toast ("Flash did not switch.") as the only trace. The switch stays
      // where the owner put it; the page says what is not running and offers
      // Start again. Ask the script what is actually up before deciding.
      const { result: status } = await runJson("status");
      const healthy = status && status.supervisor && status.slot && status.proxyPort && status.servicePort;
      if (healthy) {
        engineState = "ready";
        return 0;
      }
      engineState = result === 75 || status?.busy ? "busy" : "error";
      engineReason = startFailureReason(status, output);
      return result;
    });
    if (code !== 0 && engineState === "error") void autoDiagnose();
    return code;
  } finally {
    paint(item);
    if (refresh) await refresh();
  }
}

// A hung script used to hold the switch flag for the rest of the session, so
// every later click on the pill did nothing. A timeout answers the click.
// §89: 200 s. `flash.ps1 on` itself waits up to 120 s for the engine lock; at
// 120 s here a queued start was killed at the moment it would have begun.
const RUN_TIMEOUT_MS = Number(process.env.FLASH_RUN_TIMEOUT_MS) || 200000;

function runCapture(action) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    let output = "";
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    const timer = setTimeout(() => {
      // §74d: kill the whole tree. child.kill() stopped only PowerShell, and
      // a timed-out `on` went on bringing Flash up while the UI said it failed.
      try {
        if (process.platform === "win32" && child?.pid) {
          spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        } else {
          child.kill();
        }
      } catch { /* already gone */ }
      finish(1);
    }, RUN_TIMEOUT_MS);
    try {
      child = spawn(
        "powershell",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(bridgeDir(), "flash.ps1"), action],
        { windowsHide: true },
      );
    } catch {
      finish(1);
      return;
    }
    child.stdout?.on("data", (chunk) => { output += String(chunk); });
    child.stderr?.on("data", (chunk) => { output += String(chunk); });
    child.on("exit", (code) => finish(code ?? 1));
    child.on("error", () => finish(1));
  });
}

async function run(action) {
  return (await runCapture(action)).code;
}

function lastJson(output) {
  const lines = String(output || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // keep looking for the last JSON line
    }
  }
  return null;
}

async function runJson(action) {
  const { code, output } = await runCapture(action);
  return { code, output, result: lastJson(output) };
}

async function ensureWithRetry(attempts = 3) {
  let last = { code: 75, result: { state: "busy" }, outcome: "busy" };
  for (let attempt = 0; attempt <= attempts; attempt += 1) {
    const { code, result } = await runJson("ensure");
    const outcome = ensureOutcome(code, result);
    last = { code, result, outcome };
    if (outcome !== "busy") return last;
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return last;
}

function restartSlot() {
  return run("restart-slot");
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(40);
    socket.on("connect", () => finish(true));
    socket.on("timeout", () => finish(false));
    socket.on("error", () => finish(false));
  });
}

// Opening a window used to start PowerShell even when the engine was already
// up. The pill is already painted. PowerShell only runs when a port is down
// or the slot is no longer serving DeepSeek.
async function slotHealthy() {
  if (!(await portOpen(8766)) || !(await portOpen(54370))) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 400);
  try {
    const response = await fetch("http://127.0.0.1:8766/health", { signal: ctrl.signal });
    if (!response.ok) return false;
    const body = await response.json();
    return body?.ok === true && body?.occupant === "provider-host";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// §69i 2026-11-05 — owner wanted usage visible next to the chat input so
// alt-tab to Claude Desktop stops being the shortest path. Status-bar pill
// (A+E) plus the inline strip above the composer (H). Only the pill ships
// from the extension itself; H needs a workbench DOM slot that only exists
// after `patch-chat-usage-strip.mjs` has edited
// `workbench.desktop.main.js`. Run that patcher silently at activate so a
// fresh Cursor install (or a Cursor update that overwrote the bundle)
// re-acquires the slot by the next window restart. Failure is swallowed:
// the pill still works on its own, the strip just does not appear until
// the owner runs the patcher by hand.
// §74: `then` runs after this patcher exits (or at once if it cannot start),
// so the two workbench patchers never rewrite the bundle at the same time
// (they also take workbench-lock.mjs, which covers several windows).
// §69s 2026-11-07 — second workbench patch: the Context Usage popover
// hijack that overlays Anthropic's real input-token limit inside Cursor's
// own tray. Owner (2026-11-06 23:23 local): *"i've never seen it fill up
// at all [...] it's basically fake and something is going on"*. Same
// "silent at activate" slot, so Cursor updates that overwrite the bundle
// re-acquire it on the next window restart. Each patch removes only its own
// line on --revert (cursor-patch-lib.mjs), so one never touches the other.
//
// §74d: one runner for every workbench patcher (there were two copies), run
// one after another: `then` fires when this patcher exits (or at once if it
// cannot start), so two patchers never rewrite the bundle together.
// `extraArgs` lets the same strip patcher run against Cursor 3.30's separate
// agent/glass bundle (--glass) after the IDE bundle.
function runPatchSilently(scriptName, extraArgs = [], then = () => {}) {
  let next = then;
  const once = () => { const run = next; next = () => {}; try { run(); } catch { /* never throws */ } };
  try {
    const script = path.join(bridgeDir(), scriptName);
    if (!fs.existsSync(script)) return once();
    const child = spawn(process.execPath, [script, "--apply", "--json", ...extraArgs], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.unref();
    child.on("error", once);
    child.on("exit", once);
  } catch { once(); /* never throws into activate() */ }
}

const WORKBENCH_PATCHERS = Object.freeze([
  { script: "patch-chat-usage-strip.mjs", args: [] },
  { script: "patch-chat-usage-strip.mjs", args: ["--glass"] },
  { script: "patch-context-usage.mjs", args: [] },
  // §250: a subagent's tab takes the effort its model slug names.
  { script: "patch-child-effort.mjs", args: [] },
  { script: "patch-child-effort.mjs", args: ["--glass"] },
]);

function runWorkbenchPatchers(patchers = WORKBENCH_PATCHERS) {
  if (!patchers.length) return;
  const [first, ...rest] = patchers;
  runPatchSilently(first.script, first.args, () => runWorkbenchPatchers(rest));
}

// §69p 2026-11-06 — persist the last-good /control payload across
// Cursor restarts so the webview paints real data in the same frame the
// user clicks the pill, instead of waiting on the engine to spin up (3 s
// cold, up to REPLY_MS=15 s if the control server is slow). The key is
// versioned so a future schema change can bump it without poisoning
// existing installs.
const LAST_GOOD_CONTROL_KEY = "flash.lastGoodControl.v1";

// §128 2026-11-13 — Cursor's extension host is the helper that grew to
// ~3 GB in 3.13.10. Reloading the whole window reclaims it, but also rebuilds
// every renderer and drops the current chat surface. Cursor 3.30 exposes the
// narrower workbench.action.restartExtensionHost; the rest of these actions
// are the supported diagnostics for picking the right reclaim level.
const RECLAIM_COMMAND = "flash.reclaim";
const REPORT_COMMAND = "flash.report";

// The doctor (bridge/flash-doctor.mjs) collects every check that decides
// whether Flash works here and, with --report, files it where the developing
// agent reads it. Runs after a failed start (once per hour at most) and on
// "Flash: Report a Problem". Never throws into the caller.
let lastAutoReport = 0;
function runDoctor({ report = false, spawnImpl = spawn, nodePath = "node" } = {}) {
  return new Promise((resolve) => {
    const script = path.join(bridgeDir(), "flash-doctor.mjs");
    if (!fs.existsSync(script)) return resolve(null);
    let out = "";
    let child;
    try {
      child = spawnImpl(nodePath, ["--no-warnings", script, "--json", ...(report ? ["--report"] : [])], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch { return resolve(null); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(null); }, 90_000);
    child.stdout.on("data", (b) => { out += String(b); });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("exit", () => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/).pop() || "";
      try { resolve(JSON.parse(line)); } catch { resolve(null); }
    });
  });
}

/** The first failing finding, in words the toast can show. */
function doctorSummary(report) {
  const failed = (report?.findings || []).filter((f) => !f.ok);
  if (!failed.length) return "";
  const first = failed[0];
  return `${first.says}${first.fix ? `. ${first.fix}` : ""}${failed.length > 1 ? ` (+${failed.length - 1} more)` : ""}`;
}

async function autoDiagnose({ run = runDoctor, now = Date.now(), ui = vscode.window, openUrl = (u) => vscode.env.openExternal(vscode.Uri.parse(u)) } = {}) {
  const report = now - lastAutoReport > 60 * 60_000;
  if (report) lastAutoReport = now;
  const result = await run({ report });
  const summary = doctorSummary(result);
  if (!summary) return result;
  const pick = await ui.showWarningMessage(`Flash is not ready: ${summary}`, ...(result?.filed?.url ? ["Send report"] : []));
  if (pick === "Send report" && result?.filed?.url) await openUrl(result.filed.url);
  return result;
}
const UPDATE_COMMAND = "flash.update";
const UPDATE_INTERVAL_MS = Number(process.env.FLASH_UPDATE_INTERVAL_MS) || 6 * 60 * 60_000;
const UPDATE_FIRST_DELAY_MS = 90_000;

// Runs bridge/flash-update.mjs and returns its JSON line. The updater skips a
// git checkout itself, so the owner's working tree is never overwritten.
function runUpdater(args, { spawnImpl = spawn, nodePath = "node" } = {}) {
  return new Promise((resolve) => {
    const script = path.join(bridgeDir(), "flash-update.mjs");
    if (!fs.existsSync(script)) return resolve({ ok: false, error: "flash-update.mjs is missing" });
    let out = "";
    let child;
    try {
      child = spawnImpl(nodePath, [script, ...args, "--json"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      return resolve({ ok: false, error: String(error && error.message || error) });
    }
    child.stdout.on("data", (b) => { out += String(b); });
    child.on("error", (error) => resolve({ ok: false, error: String(error && error.message || error) }));
    child.on("exit", () => {
      const line = out.trim().split(/\r?\n/).pop() || "";
      try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: line || "no answer from the updater" }); }
    });
  });
}

async function updateNow({ interactive = false, run = runUpdater, ui = vscode.window, executeCommand = runCommand } = {}) {
  const result = await run(["--apply"]);
  if (result.skipped) {
    if (interactive) ui.showInformationMessage(`Flash: ${result.skipped}.`);
    return result;
  }
  if (!result.ok) {
    if (interactive) ui.showWarningMessage(`Flash update failed: ${result.error || "unknown error"}`);
    return result;
  }
  if (result.applied) {
    const what = result.started && result.started.length ? ` It reloads ${result.started.join(" and ")} once no chat is running.` : "";
    if (result.reloadWindow) {
      const pick = await ui.showInformationMessage(`Flash updated to ${result.current}.${what} Reload the window to load the new controls.`, "Reload Window");
      if (pick === "Reload Window") await executeCommand("workbench.action.reloadWindow");
    } else {
      ui.showInformationMessage(`Flash updated to ${result.current}.${what}`);
    }
  } else if (interactive) {
    ui.showInformationMessage(`Flash ${result.latest} is up to date.`);
  }
  return result;
}

function startUpdateLoop({ update = updateNow, firstDelayMs = UPDATE_FIRST_DELAY_MS, intervalMs = UPDATE_INTERVAL_MS } = {}) {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    Promise.resolve().then(() => update({ interactive: false })).catch(() => {}).finally(() => { busy = false; });
  };
  const first = setTimeout(tick, firstDelayMs);
  const every = setInterval(tick, intervalMs);
  return { dispose: () => { clearTimeout(first); clearInterval(every); } };
}
const MEMORY_GUARD_INTERVAL_MS = 60_000;
const MEMORY_GUARD_THRESHOLD_MB = 2048;
const MEMORY_GUARD_COOLDOWN_MS = 30 * 60_000;
const showWarning = (...args) => vscode.window.showWarningMessage(...args);
const runCommand = (id) => vscode.commands.executeCommand(id);

function extensionHostRssMb(memory = process.memoryUsage()) {
  const rss = Number(memory && memory.rss);
  return Number.isFinite(rss) && rss > 0 ? Math.round(rss / (1024 * 1024)) : 0;
}

async function reclaimCursorRam(options = {}) {
  const showQuickPick = options.showQuickPick || ((items, opts) => vscode.window.showQuickPick(items, opts));
  const showWarningMessage = options.showWarningMessage || showWarning;
  const executeCommand = options.executeCommand || runCommand;
  const rssMb = extensionHostRssMb();
  const actions = {
    restart: "workbench.action.restartExtensionHost",
    reload: "workbench.action.reloadWindow",
    explorer: "workbench.action.openProcessExplorer",
  };
  const items = [
    {
      action: "restart",
      label: "$(refresh) Restart Extension Host",
      description: "Reclaim the leaking helper without reloading the window",
      detail: "Stops local agents in this window; open files and chat history stay.",
    },
    {
      action: "reload",
      label: "$(window) Reload Window",
      description: "Reclaim the renderer and extension host",
      detail: "Cursor reopens this workspace; running local agents stop.",
    },
    {
      action: "explorer",
      label: "$(pulse) Open Process Explorer",
      description: "See which Cursor process is using RAM",
    },
  ];
  const picked = await showQuickPick(items, {
    title: "Flash: Reclaim Cursor RAM",
    placeHolder: rssMb
      ? `This window's extension host is using ${rssMb} MB. Choose a reclaim action.`
      : "Choose a reclaim action.",
  });
  if (!picked || !actions[picked.action]) return { action: null };
  if (picked.action === "restart" || picked.action === "reload") {
    const confirmLabel = picked.action === "reload" ? "Reload Window" : "Restart Extension Host";
    const confirmed = await showWarningMessage(
      picked.action === "reload"
        ? "Reload this Cursor window? Running local agents in it will stop."
        : "Restart this window's extension host? Running local agents in it will stop.",
      { modal: true },
      confirmLabel,
    );
    if (confirmed !== confirmLabel) return { action: "cancelled" };
  }
  try {
    await executeCommand(actions[picked.action]);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    await showWarningMessage(`Cursor did not run ${actions[picked.action]}: ${text}`);
    return { action: "error", error: text };
  }
  return { action: picked.action };
}

// A 2 GB extension host is already far outside the normal range. Prompt, but
// never restart the host under a running agent without the owner clicking the
// action; Cursor has no public per-window busy oracle for its own agents.
function startMemoryGuard(options = {}) {
  const intervalMs = Number(options.intervalMs) || MEMORY_GUARD_INTERVAL_MS;
  const thresholdMb = Number(options.thresholdMb) || MEMORY_GUARD_THRESHOLD_MB;
  const memory = options.memory || (() => process.memoryUsage());
  const showWarningMessage = options.showWarningMessage || showWarning;
  const executeCommand = options.executeCommand || runCommand;
  let lastWarnedAt = 0;
  let disposed = false;
  const check = () => {
    if (disposed) return;
    const rssMb = extensionHostRssMb(memory());
    if (rssMb < thresholdMb) return;
    const now = Date.now();
    if (lastWarnedAt && now - lastWarnedAt < MEMORY_GUARD_COOLDOWN_MS) return;
    lastWarnedAt = now;
    void (async () => {
      const choice = await showWarningMessage(
        `Flash: this Cursor window's extension host is using ${rssMb} MB. Restart it to reclaim memory?`,
        "Restart Extension Host",
        "Later",
      );
      if (choice !== "Restart Extension Host" || disposed) return;
      try { await executeCommand("workbench.action.restartExtensionHost"); } catch { /* best-effort */ }
    })().catch(() => {});
  };
  const timer = setInterval(check, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  check();
  return {
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

function activate(context) {
  try {
    fs.rmSync(path.join(__dirname, "..", "state", "extension-load-error.txt"), { force: true });
  } catch { /* best-effort */ }
  runWorkbenchPatchers();
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
  item.command = "flash.controls";
  paint(item);
  item.show();
  // §69p: load last session's snapshot now so refreshUsage() and the first
  // panel open can both read from it before any network round-trip. Silently
  // ignore read/write failures — the cache is always secondary to a live
  // fetch and losing it just means the owner sees the old "cold start" red
  // banner once instead of a warm panel. Never a hard error.
  let lastGoodControl = null;
  try {
    const persisted = context.globalState.get(LAST_GOOD_CONTROL_KEY);
    if (persisted && typeof persisted === "object") lastGoodControl = persisted;
  } catch { /* globalState unavailable in test shim */ }
  function cacheControl(data) {
    if (!data || typeof data !== "object") return;
    // §89: an answer from the controls proves the engine is up. A "not
    // running" or "starting" verdict left by an earlier start script ends
    // here, by itself (the supervisor heals the engine without this window
    // knowing); every successful /control read comes through this function.
    if (engineState === "busy" || engineState === "error" || engineState === "manual") {
      engineState = "ready";
      engineReason = "";
    }
    lastGoodControl = data;
    try { context.globalState.update(LAST_GOOD_CONTROL_KEY, data); } catch { /* best-effort */ }
  }
  const timer = setInterval(() => paint(item), 2000);
  // §69h: pull live usage so the pill (and its hover tooltip) are the
  // primary read path for "how much do I have left?". The interval runs
  // even when Flash is off — refreshUsage() is a no-op in that case — so
  // flipping Flash on starts showing numbers within one STATUS_REFRESH_MS
  // tick without re-arming the timer.
  const usagePoll = setInterval(() => {
    refreshUsage(globalThis.fetch, cacheControl).finally(() => paint(item));
  }, STATUS_REFRESH_MS);
  refreshUsage(globalThis.fetch, cacheControl).finally(() => paint(item));
  const memoryGuard = startMemoryGuard();
  // §69o: hold a long-poll on /control/open-wait. When the renderer click
  // signals open, we run flash.controls. Stop flag is disposed with the
  // extension.
  let openPollStopped = false;
  // §74d: an escape from the loop is logged, not an unhandled rejection in
  // the extension host.
  startOpenPollLoop({ signalShouldStop: () => openPollStopped }).catch((error) => {
    console.error(`flash open-poll loop stopped: ${error instanceof Error ? error.message : error}`);
  });
  context.subscriptions.push({ dispose: () => { openPollStopped = true; } });
  if (isOn()) {
    queueEngine(async () => {
      if (!isOn()) return 0;
      if (await slotHealthy()) {
        engineState = "ready";
        paint(item);
        return 0;
      }
      // The owner may have turned Flash off while the health check ran.
      if (!isOn()) return 0;
      const outcome = await ensureWithRetry();
      engineState = outcome.outcome === "ready" ? "ready" : outcome.outcome;
      // §89: the page's status card carries the reason and a Start again button
      engineReason = outcome.outcome === "manual"
        ? "Flash stopped itself after repeated crashes. Press Start again to clear that and retry."
        : outcome.outcome === "error" ? startFailureReason(outcome.result, "") : "";
      if (outcome.outcome === "manual") {
        vscode.window.showWarningMessage("Flash needs manual recovery. Run flash.ps1 on from a plain PowerShell window.");
      } else if (outcome.outcome === "error") {
        void autoDiagnose();
      }
      paint(item);
      return outcome.code;
    });
  }
  let panel;
  let notice = null; // §89: {kind: "ok"|"warn", text} drawn at the top of the page
  let refreshing = Promise.resolve();
  // Two refreshes can be in flight at once. The older answer used to paint
  // last and put the panel back the way it was before the click.
  let latestRefresh = 0;
  // §69p: distinguishes "refresh() succeeded with fresh server data" from
  // "refresh() painted the stale last-good cache after the fetch failed".
  // The boot-retry loop below keeps trying when stale so the user sees
  // live numbers as soon as the engine answers.
  let lastRefreshStale = false;
  // §69f 2026-11-05 — owner: *"It has been 13 hours and it's static so it's
  // not updating live if i leave it open.. that's an issue"*. The panel used
  // to paint once on open and after a user click, then sit forever on that
  // snapshot. `pollTimer` ticks every REFRESH_MS while the panel is open and
  // asks the control server for a fresh `/control?fresh=1`. Cleared on
  // dispose so a closed panel does not keep a timer alive.
  let pollTimer = null;

  function draw(control, error) {
    const target = panel;
    if (!target) return;
    const nonce = crypto.randomBytes(16).toString("hex");
    try {
      let skillCap = null;
      try { skillCap = skillCapStatus(); } catch { /* the line is left out */ }
      let supervisor = null;
      try { supervisor = supervisorStatus(bridgeDir()); } catch { /* the line is left out */ }
      // §89: the engine's state and the last click's outcome are part of the page
      target.webview.html = panelHtml({ on: isOn(), control, error, nonce, skillCap, supervisor, engine: { state: isOn() ? engineState : "off", reason: engineReason }, notice, cursorPatches: cursorPatchRecord(bridgeDir()) });
    } catch {
      // The panel closed while the data was loading.
    }
  }

  async function refresh(opts = {}) {
    const ticket = (latestRefresh += 1);
    // The panel that asked for this data. A dispose and a new panel during the
    // await leaves `panel` truthy, so the identity has to be kept, not just
    // tested for null.
    const target = panel;
    if (!target) return false;
    let control = null;
    let error = "";
    if (isOn()) {
      try {
        // §69f: the auto-refresh asks for `?fresh=1` so the control server
        // re-reads Claude's /usage instead of serving its own cache. User-
        // driven refreshes can stay on the default path.
        control = opts.fresh
          ? await getControl(globalThis.fetch, "/control?fresh=1")
          : await getControl();
        cacheControl(control);
      } catch (error_) {
        error = error_ instanceof Error ? error_.message : "Flash controls are not reachable.";
      }
    } else {
      error = "Flash is off. Turn it on to change the Claude account or the Go key.";
    }
    // A newer refresh, or a panel that was closed and opened again, owns the
    // webview now.
    if (ticket !== latestRefresh || panel !== target) return !error;
    // §69p: transient poll failure keeps the last-good payload on screen.
    // Owner reported the panel "randomly disconnects" — that was `refresh`
    // wiping the webview to the red banner every time a 15 s timeout hit,
    // a /usage call spiked, or the control server briefly re-read its
    // cache. Red banner is now reserved for the only case that honestly
    // calls for it: we have no payload at all (cold first launch) OR
    // Flash is off (the message is user-facing, not an error).
    // §89: while the engine is known to be down or starting, the list is the
    // last one seen but the status card must say so: no silent stale paint.
    const engineDown = engineState === "error" || engineState === "manual" || engineState === "busy";
    if (isOn() && error && !control && lastGoodControl && !engineDown) {
      draw(lastGoodControl, "");
      lastRefreshStale = true;
      return true;
    }
    lastRefreshStale = false;
    // §89: Flash off = the last-known accounts, locked (panelHtml disables
    // every control when `on` is false), instead of an empty page.
    if (!isOn() && lastGoodControl) {
      draw(lastGoodControl, error);
      return false;
    }
    draw(control || (engineDown ? lastGoodControl : null), error);
    return !error;
  }

  // §89: what the last click did, said in the page. The names come from the
  // list on screen; a secret is never part of a message.
  function labelOf(kind, id) {
    const rows = kind === "go" ? lastGoodControl?.go : lastGoodControl?.accounts;
    const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === id);
    return row?.label || "that account";
  }
  function doneText(message) {
    switch (message?.type) {
      case "use": return `Selected ${labelOf("claude", message.id)}. Your next Claude message uses it.`;
      case "go-use": return `Selected ${labelOf("go", message.id)}. Your next DeepSeek message uses it.`;
      case "enabled": return `${labelOf(message.kind, message.id)} ${message.enabled ? "can now take over as a backup" : "is no longer a backup"}.`;
      case "routing": return "Saved.";
      case "rank": return "Backup order saved.";
      case "forget": return "Account removed from Flash.";
      case "go-forget": return `Removed ${labelOf("go", message.id)} from Flash.`;
      case "claude-api-add": return "API key saved.";
      case "go-add": case "go-key": return "OpenCode key saved.";
      case "claude-models-refresh": return "Model list refreshed.";
      default: return "";
    }
  }
  let noticeTimer = null;
  function setNotice(next) {
    notice = next && next.text ? next : null;
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
    if (!notice) return;
    const mine = notice;
    noticeTimer = setTimeout(() => {
      if (notice !== mine) return;
      notice = null;
      if (panel) refresh().catch(() => {});
    }, notice.kind === "ok" ? 6000 : 20000);
    if (typeof noticeTimer.unref === "function") noticeTimer.unref();
  }

  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  function startPolling() {
    stopPolling();
    // Read the interval at start time so a proof can crank it at runtime
    // without having to re-require the extension module.
    const refreshMs = Number(process.env.FLASH_PANEL_REFRESH_MS) || 30000;
    pollTimer = setInterval(() => {
      // Skip if the panel is gone or the webview is hidden — a hidden panel
      // keeps its webview (retainContextWhenHidden) but there's no point
      // asking the control server for data nobody is looking at.
      if (!panel) { stopPolling(); return; }
      if (panel.visible === false) return;
      refresh({ fresh: true }).catch(() => { /* next tick will try again */ });
    }, refreshMs);
  }

  async function openPanel() {
    if (panel) {
      panel.reveal();
      await refresh();
      return;
    }
    panel = vscode.window.createWebviewPanel("flash.controls", "Flash", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
    });
    // §69p: paint from the persisted cache BEFORE anything awaits. Owner:
    // *"can u make flash load even faster? i want it to be there immediately
    // when cursor is reloaded/opened"*. This is the only point in the open
    // flow where the user is actively staring at an empty webview — making
    // it synchronous closes the perceptible gap entirely. If the cache is
    // stale by a second or two, the auto-refresh at the bottom of openPanel
    // replaces it before the eye catches the number.
    if (lastGoodControl && isOn()) {
      draw(lastGoodControl, "");
    }
    panel.onDidDispose(() => { stopPolling(); panel = null; });
    // Resume polling the moment the panel comes back into view (user clicked
    // the tab again) so the first thing they see is fresh data, not the
    // snapshot from when they last looked. Guarded because the proof's
    // fake panel does not implement onDidChangeViewState.
    if (typeof panel.onDidChangeViewState === "function") {
      panel.onDidChangeViewState((e) => {
        if (e.webviewPanel.visible) refresh({ fresh: true }).catch(() => {});
      });
    }
    panel.webview.onDidReceiveMessage(async (message) => {
      try {
        await applyMessage(message, {
          toggle: async () => {
            await switchFlash(!isOn(), item, refresh);
          },
          // §89: "Start again" on the status card
          retry: async () => {
            await switchFlash(true, item, refresh);
          },
          postControl,
          watchLogin: async () => {
            for (let attempt = 0; attempt < 90; attempt += 1) {
              if (!panel) return;
              await refresh();
              await new Promise((resolve) => setTimeout(resolve, 2000));
              try {
                const control = await getControl();
                if (control.login?.phase !== "waiting") return;
              } catch {
                return;
              }
            }
          },
          restartSlot: async () => {
            const restarted = await queueEngine(restartSlot);
            if (restarted !== 0) vscode.window.showWarningMessage("The key was saved. The running chat did not restart.");
          },
        });
        // An add is done when the list says so, not when the POST returned:
        // the page names the new row, or says plainly that it is missing.
        if (message?.type === "go-add" || message?.type === "go-key") {
          const before = new Set((lastGoodControl?.go || []).map((row) => row.id));
          const fresh = await getControl(globalThis.fetch, "/control?fresh=1");
          cacheControl(fresh);
          const added = (fresh?.go || []).find((row) => !before.has(row.id));
          if (!added) throw new Error("the key was sent but no new OpenCode row is listed. Is this key already saved?");
          setNotice({ kind: "ok", text: `Added ${added.label} (\u00b7\u00b7\u00b7${added.tail}). DeepSeek can use it now.` });
          await refresh();
          return;
        }
        setNotice({ kind: "ok", text: doneText(message) });
      } catch (error_) {
        const text = error_ instanceof Error ? error_.message : String(error_);
        // §89: the reason stays in the page (20 s) as well as the toast
        setNotice({ kind: "warn", text: `That did not work: ${text}` });
        // A dead control server is the one failure the owner can act on from
        // here: offer the fix instead of a bare "not running" toast.
        if (/not running|did not answer/i.test(text)) {
          vscode.window.showWarningMessage(`${text} Your change was not saved.`, "Start Flash").then((pick) => {
            if (pick === "Start Flash") switchFlash(true, item, refresh).catch(() => {});
          });
        } else {
          vscode.window.showWarningMessage(text);
        }
      }
      await refresh();
    });
    context.subscriptions.push(panel);
    const firstOk = await refresh();
    startPolling();
    if (!panel || !isOn()) return;
    // §69g 2026-11-05 — owner: *"it was broken for a bit when I opened it and
    // then its good now..?"*. When Cursor starts with Flash on, activate()
    // queues `ensure` to bring the engine up, but the webview can open before
    // port 8771 is listening. The first fetch gets ECONNREFUSED, the red
    // "controls are not running" banner paints, and the next refresh is 30 s
    // away (the auto-poll cadence). Close that gap: poll every 500 ms for up
    // to ~10 s and paint the moment the control server answers. Skipped when
    // the first paint already succeeded (a healthy open costs one extra
    // `?fresh=1` fetch, same as before).
    const ticket = latestRefresh;
    const retryEveryMs = Number(process.env.FLASH_PANEL_BOOT_RETRY_MS) || 500;
    const retryAttempts = Number(process.env.FLASH_PANEL_BOOT_RETRIES) || 20;
    for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
      if (!panel || !isOn()) return;
      try {
        const fresh = await getControl(globalThis.fetch, "/control?fresh=1");
        cacheControl(fresh); // §89: also ends a stale "not running" verdict
        if (ticket === latestRefresh && panel) draw(fresh, "");
        return;
      } catch {
        // Not up yet. Keep waiting while the panel still needs fresh data —
        // either it painted the red banner (firstOk===false) OR it painted
        // yesterday's cache (firstOk && lastRefreshStale). A healthy open
        // with fresh data (firstOk && !lastRefreshStale) exits after one
        // try so a flaky server does not cost the user 10 s of pointless
        // retries.
        if (firstOk && !lastRefreshStale) return;
        await new Promise((resolve) => setTimeout(resolve, retryEveryMs));
      }
    }
  }

  context.subscriptions.push(
    item,
    { dispose: () => clearInterval(timer) },
    { dispose: () => clearInterval(usagePoll) },
    memoryGuard,
    vscode.commands.registerCommand("flash.controls", () => {
      refreshing = openPanel();
      return refreshing;
    }),
    vscode.commands.registerCommand("flash.judge", () => {
      if (!judge) {
        vscode.window.showWarningMessage("Flash could not load the judge controls; see the Flash output channel.");
        return { ok: false };
      }
      return judge.judgeCommand({
        showQuickPick: (items, opts) => vscode.window.showQuickPick(items, opts),
        showInputBox: (opts) => vscode.window.showInputBox(opts),
        showInformationMessage: (text) => vscode.window.showInformationMessage(text),
        showWarningMessage: (text) => vscode.window.showWarningMessage(text),
      });
    }),
    vscode.commands.registerCommand("flash.toggle", () => switchFlash(!isOn(), item, panel ? refresh : null)),
    vscode.commands.registerCommand(RECLAIM_COMMAND, () => reclaimCursorRam()),
    vscode.commands.registerCommand(UPDATE_COMMAND, () => vscode.window.withProgress(
      // Owner 2026-12-14: "i got no visual response or visual progress so i
      // thought it was broken". The check downloads a manifest and maybe the
      // engine (~70 MB): say so for as long as it runs.
      { location: vscode.ProgressLocation.Notification, title: "Flash: checking for updates and downloading them\u2026", cancellable: false },
      () => updateNow({ interactive: true }),
    )),
    vscode.commands.registerCommand(REPORT_COMMAND, async () => {
      const result = await runDoctor({ report: true });
      const summary = doctorSummary(result);
      if (!result) {
        vscode.window.showWarningMessage("Flash could not run its checks (node or bridge/flash-doctor.mjs is missing).");
        return;
      }
      const pick = await vscode.window.showInformationMessage(
        `${summary ? `Flash found: ${summary}.` : "Every Flash check passed."} Open the report to send it?`,
        "Send report",
      );
      if (pick === "Send report" && result.filed?.url) await vscode.env.openExternal(vscode.Uri.parse(result.filed.url));
    }),
    startUpdateLoop(),
  );
}

function deactivate() {}

// §69h: exported for the host proof so it can assert the pill text, color,
// and tooltip markdown without reaching into module-scoped state.
module.exports = {
  activate,
  deactivate,
  _statusInternals: {
    refreshUsage,
    statusText,
    statusBackground,
    buildTooltip,
    worstPercent,
    activePair,
    get usageCache() { return usageCache; },
  },
  // §69o — exported for the host proof: a test can drive one iteration of
  // the poll loop with a stub fetch and assert executeCommand was called
  // with "flash.controls".
  _openPollInternals: { startOpenPollLoop },
  // §128 — exported for the offline reclaim proof; no activate() needed.
  _reclaimInternals: {
    RECLAIM_COMMAND,
    extensionHostRssMb,
    reclaimCursorRam,
    startMemoryGuard,
  },
  _updateInternals: { UPDATE_COMMAND, runUpdater, updateNow, startUpdateLoop },
  _doctorInternals: { REPORT_COMMAND, runDoctor, doctorSummary, autoDiagnose },
};
