/**
 * Flash controls. The Cursor extension is the only place that calls these.
 */
const CONTROL = "http://127.0.0.1:8771";

// §69q 2026-11-06 — the webview's burn-rate script lives in a sibling
// ES module (burn-rate.mjs) so (a) Node can import it for unit tests
// and (b) the panel's inline <script> can carry the exact same math.
// We read the source at module load, strip the `export {...}` tail so
// the browser's non-module <script> can eval it, and splice it into the
// HTML string. The module uses no imports and only plain function
// declarations, so stripping the one export block leaves a valid
// browser-side snippet. See _proof_burn_rate.mjs for the accuracy
// contract (Theil-Sen beats OLS by 18x on bursty, 900M× on reset).
const _fs = require("node:fs");
const _path = require("node:path");
const BURN_RATE_SOURCE = (() => {
  try {
    const src = _fs.readFileSync(
      _path.join(__dirname, "burn-rate.mjs"),
      "utf8",
    );
    // Strip the trailing `export { ... };` block. The module has exactly
    // one export, at EOF. A single regex is safe here.
    return src.replace(/export\s*\{[\s\S]*?\}\s*;?\s*$/m, "");
  } catch {
    // The file must exist at ship time. Empty string makes the panel
    // fall back to the old OLS path, which is at least non-fatal.
    return "";
  }
})();

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  }[ch]));
}

// The panel used to wait on this fetch with no deadline. When the control
// server accepted the connection and said nothing, the panel never painted and
// the click looked ignored until the window was reopened. The environment
// override exists so the check below can reach the deadline without waiting.
const REPLY_MS = Number(process.env.FLASH_CONTROL_TIMEOUT_MS) || 15000;

function explain(error) {
  const name = error && typeof error === "object" ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "AbortError" || name === "TimeoutError" || /aborted|timeout/i.test(message)) {
    return "Flash controls did not answer. The engine may still be starting.";
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|socket hang up/i.test(message)) {
    return "Flash controls are not running. The engine may have stopped.";
  }
  return message;
}

async function request(fetchImpl, url, init) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), REPLY_MS);
  try {
    return await fetchImpl(url, { ...init, signal: stop.signal });
  } catch (error) {
    throw new Error(explain(error));
  } finally {
    clearTimeout(timer);
  }
}

async function json(response) {
  try {
    return await response.json();
  } catch {
    throw new Error(`Flash controls answered ${response.status} without a readable reply.`);
  }
}

async function getControl(fetchImpl = globalThis.fetch, path = "/control") {
  const response = await request(fetchImpl, `${CONTROL}${path}`);
  const data = await json(response);
  if (!response.ok) throw new Error(data.error || "Flash is not running");
  return data;
}

async function postControl(path, body, fetchImpl = globalThis.fetch) {
  const response = await request(fetchImpl, `${CONTROL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Flash control failed (${response.status}).`);
  return data;
}

// §69 2026-11-05: owner — "the flash controls page is bland and horrible to
// look at and is static fix that and also make the week month and hourly
// usage look like claudes where it has a progression line and has an
// estimation". Each window becomes its own progress bar sitting under the
// account row, coloured green/amber/red, with a reset time when the
// server has one and a live burn-rate estimate the browser computes from a
// short in-memory history (vscode.setState) across repaints. The text-only
// "5h 18% · week 22%" is kept inside the bar label so a screen reader still
// gets the number.
//
// Window shapes seen in the control payload:
//   Claude saved account.usage = { fiveHour, week, fiveHourResetsAt, weekResetsAt }
//   OpenCode account.usage     = { rolling, week, month, rollingResetsAt, weekResetsAt, monthResetsAt }
//   Desktop control.desktopUsage = { fiveHour, week, fiveHourResetsAt, weekResetsAt }
const USAGE_WINDOWS = [
  { key: "fiveHour", resetKey: "fiveHourResetsAt", label: "Current session", short: "5h" },
  { key: "rolling",  resetKey: "rollingResetsAt",  label: "Current session", short: "5h" },
  { key: "week",     resetKey: "weekResetsAt",     label: "This week",       short: "week" },
  { key: "month",    resetKey: "monthResetsAt",    label: "This month",      short: "month" },
];

function usageWindows(usage) {
  if (!usage || typeof usage !== "object") return [];
  const out = [];
  for (const win of USAGE_WINDOWS) {
    const value = Number(usage[win.key]);
    if (!Number.isFinite(value)) continue;
    out.push({ ...win, value: Math.max(0, Math.min(100, Math.round(value))), resetsAt: usage[win.resetKey] || null });
  }
  return out;
}

function usageSummaryText(account) {
  const windows = usageWindows(account?.usage);
  if (!windows.length) return Number.isFinite(account?.used) ? `${account.used}% used` : "usage unknown";
  return windows.map((w) => `${w.short} ${w.value}%`).join(" · ");
}

// §69e 2026-11-05 — owner: *"add this (last screenshot), it can be like a
// 'flip' to view it"*. Claude's Settings → Usage lets you expand the
// "This week" bar into a per-product split (Claude Code / Chats / Cowork /
// Other). The data arrives on `account.usage.weekBreakdown`
// (see claude-desktop.mjs usageFromAccount). The meter renders two faces
// on a CSS 3D flip; the back shows one thin bar per product summing to the
// week total. The flip toggle is a plain button inside the meter head; it
// does not write anywhere (no /control call, no state file), so it can
// never collide with routing like the §69c chip-radio did (owner rule
// hop 7). Only the "This week" meter gets the flip — the session window
// has no breakdown to show.
function breakdownBarsHtml(breakdown) {
  if (!Array.isArray(breakdown) || !breakdown.length) return "";
  const rows = breakdown.map((row) => {
    const pct = Math.max(0, Math.min(100, Number(row.percent) || 0));
    const tier = pct >= 85 ? "high" : pct >= 50 ? "mid" : "low";
    return `<div class="bd-row">
        <div class="bd-head"><span class="bd-label">${escapeHtml(row.label)}</span><span class="bd-value">${pct}%</span></div>
        <div class="bar"><div class="fill ${tier}" style="width:${pct}%"></div></div>
      </div>`;
  }).join("");
  return `<div class="bd-rows">${rows}</div>`;
}

// §69q: the exact 0..1 fraction behind each displayed integer percent.
// Falls back to the integer / 100 so a pre-§69q server (or an OpenCode
// account that still ships integer-only usage) still feeds the regression.
function exactFor(usage, win) {
  if (!usage) return null;
  if (win.key === "fiveHour" || win.key === "rolling") {
    const exact = Number(usage.fiveHourExact ?? usage.rollingExact);
    if (Number.isFinite(exact)) return Math.max(0, Math.min(1, exact));
  }
  if (win.key === "week") {
    const exact = Number(usage.weekExact);
    if (Number.isFinite(exact)) return Math.max(0, Math.min(1, exact));
  }
  if (win.key === "month") {
    const exact = Number(usage.monthExact);
    if (Number.isFinite(exact)) return Math.max(0, Math.min(1, exact));
  }
  return Number.isFinite(win.value) ? Math.max(0, Math.min(1, win.value / 100)) : null;
}

// §69r 2026-11-06 — emit the account's persisted usage history as a
// data attribute on the first meter of each account. The webview merges
// this into its in-memory ring on load so a cold panel open already has
// samples for the Theil-Sen regression. Only the first meter carries the
// payload (same history for every window of an account — the window-
// specific column is picked out client-side), avoiding 3 × duplication
// in the HTML.
//
// Shape matches `appendUsageHistory` in claude-accounts.mjs:
//   [[tMs, fiveHourExact|null, weekExact|null], ...]
// Column to pick:
//   fiveHour / rolling → index 1
//   week               → index 2
//   month              → absent (OpenCode-only; falls through to empty)
function historyAttrFor(account, win) {
  // Only emit on the FIRST window (fiveHour / rolling). Other windows
  // get an empty string — the client falls back to its own ring there.
  if (win.key !== "fiveHour" && win.key !== "rolling") return "";
  const hist = account?.usageHistory;
  if (!Array.isArray(hist) || !hist.length) return "";
  // Keep payload small: trim to the last 200 samples (plenty for a 60-
  // or 15-min horizon) and round to 4 decimal places.
  const trimmed = hist.slice(-200).map((s) => {
    const t = Math.round(Number(s[0]) || 0);
    const five = s[1] == null ? null : Math.round(Number(s[1]) * 10000) / 10000;
    const week = s[2] == null ? null : Math.round(Number(s[2]) * 10000) / 10000;
    return [t, five, week];
  });
  return JSON.stringify(trimmed);
}

function meterBarHtml(account, uid) {
  const windows = usageWindows(account?.usage);
  if (!windows.length) return "";
  const breakdown = Array.isArray(account?.usage?.weekBreakdown) ? account.usage.weekBreakdown : null;
  const parts = windows.map((w) => {
    // §69/§69b: tier colour mirrors Claude's own meter — green under 50%,
    // amber 50–85%, red above. Claude's Settings → Usage page puts the
    // label-left / "4% used"-right head above the bar, with the reset
    // subtitle directly under the label. The ETA line is client-filled
    // on paint; empty until there is enough history.
    const tier = w.value >= 85 ? "high" : w.value >= 50 ? "mid" : "low";
    const reset = w.resetsAt
      ? `<span class="reset" data-reset="${escapeHtml(w.resetsAt)}">Resets ${escapeHtml(w.resetsAt)}</span>`
      : "";
    const hasBreakdown = w.key === "week" && breakdown && breakdown.length;
    const flipToggle = hasBreakdown
      ? `<button class="flip-toggle" type="button" data-flip="${escapeHtml(uid)}:${w.key}" aria-pressed="false" title="Show this week by product">By product ▸</button>`
      : "";
    const frontFace = `<div class="meter-face front">
          <div class="meter-head">
            <div class="meter-text">
              <div class="meter-label">${escapeHtml(w.label)}</div>
              <div class="meter-sub">${reset}${flipToggle ? " " + flipToggle : ""}</div>
            </div>
            <div class="meter-value" data-exact="${exactFor(account?.usage, w) ?? ""}">${w.value}% used</div>
          </div>
          <div class="bar"><div class="fill ${tier}" style="width:${w.value}%"></div></div>
          <div class="eta-row"><span class="eta" data-key="${w.key}"></span></div>
        </div>`;
    const backFace = hasBreakdown ? `<div class="meter-face back">
          <div class="meter-head">
            <div class="meter-text">
              <div class="meter-label">This week by product</div>
              <div class="meter-sub"><button class="flip-toggle" type="button" data-flip="${escapeHtml(uid)}:${w.key}" aria-pressed="true" title="Back to the week bar">◂ Back</button></div>
            </div>
            <div class="meter-value">${w.value}% used</div>
          </div>
          ${breakdownBarsHtml(breakdown)}
        </div>` : "";
    const flipCls = hasBreakdown ? " has-flip" : "";
    // §69r: carry the server's usage history onto the first meter so the
    // webview can seed its burn-rate regression on open. Empty string on
    // the others — avoids duplicating the payload per window.
    const histAttr = historyAttrFor(account, w);
    const histAttrHtml = histAttr ? ` data-hist="${escapeHtml(histAttr)}"` : "";
    return `<div class="meter${flipCls}" data-uid="${escapeHtml(uid)}" data-key="${w.key}"${histAttrHtml}>
        <div class="meter-flip">${frontFace}${backFace}</div>
      </div>`;
  }).join("");
  return `<div class="meters" data-uid="${escapeHtml(uid)}">${parts}</div>`;
}

// §69b: the pace headline that sits at the top of each account block,
// mirroring Claude's "Heads up. At this pace you'll run out this afternoon,
// before the 7:00 PM reset." The actual sentence is computed on the client
// once history + reset time are both known; the placeholder keeps the
// space so the page does not jump on first paint.
function paceHeadlineHtml(uid) {
  return `<div class="pace" data-uid="${escapeHtml(uid)}"></div>`;
}

// §67e (owner, 2026-11-05 01:56 local: "i just want a status like on the
// flash controls"). One line in the panel for the skill-description patch
// that Flash keeps applied (§67, §67d). Read straight from disk each time the
// panel paints: the patch marker in Cursor's agent file, the watcher's pid
// file, and the reason file the watcher writes when an apply fails. No
// popups, no toasts.
const SKILL_CAP_REASONS = {
  "signature-not-found": "a Cursor update changed the code the patch looks for",
  "signature-ambiguous": "a Cursor update left two versions of the code the patch looks for",
  "signature-count": "a Cursor update has the code the patch looks for in more than one place",
  "cursor-locking-file": "Windows would not let Flash write Cursor's file; it retries on the next change",
  "target-missing": "Cursor's agent file is not where the patch expects it",
};

let skillCapPatchCache = { stamp: "", patch: "missing" };

/**
 * §74d: is the running supervisor older than its code on disk? Same hash as
 * bridge/supervisor-rev.mjs (file list in supervisor-code.json, line endings
 * ignored). "unknown" = a supervisor started before §74d (no rev file).
 */
function supervisorStatus(bridgeRoot, fsImpl = require("fs"), pathImpl = require("path"), cryptoImpl = require("crypto")) {
  let pid = 0;
  try { pid = Number(fsImpl.readFileSync(pathImpl.join(bridgeRoot, "flash-supervisor.pid"), "utf8").trim()) || 0; } catch { /* none */ }
  let alive = false;
  if (pid > 0) {
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e?.code === "EPERM"; }
  }
  if (!alive) return { running: false };
  let files = [];
  try { files = JSON.parse(fsImpl.readFileSync(pathImpl.join(bridgeRoot, "supervisor-code.json"), "utf8")).files || []; } catch { return { running: true, state: "unknown" }; }
  const hash = cryptoImpl.createHash("sha256");
  for (const name of files) {
    let text = "<missing>";
    try { text = fsImpl.readFileSync(pathImpl.join(bridgeRoot, String(name)), "utf8"); } catch { /* missing */ }
    hash.update(`${name}\n${text.replace(/\r\n/g, "\n")}\n`);
  }
  const onDisk = hash.digest("hex").slice(0, 16);
  let rev = null;
  try { rev = JSON.parse(fsImpl.readFileSync(pathImpl.join(bridgeRoot, "flash-supervisor.rev.json"), "utf8")); } catch { /* pre-§74d supervisor */ }
  if (!rev || Number(rev.pid) !== pid) return { running: true, state: "unknown", pid };
  return { running: true, state: rev.codeHash === onDisk ? "current" : "stale", pid, startedAt: rev.startedAt };
}

function supervisorLine(status) {
  if (!status || !status.running || status.state === "current") return "";
  const text = status.state === "stale"
    ? "Flash is running older code than the files on disk. Turn Flash off and on to load it."
    : "Flash was started before it recorded its code version, so newer fixes may not be loaded. Turn Flash off and on once.";
  return `<p class="skillcap warn">${escapeHtml(text)}</p>`;
}

/**
 * `resources\app` of the Cursor build that runs. Cursor 3.33.34 updated itself
 * into `Programs\cursor\_\` and runs from there while `Programs\cursor\resources`
 * kept the old 3.33.23 build (measured 2026-12-16), so a fixed path reads a
 * copy nothing loads. Same rule as `cursor-patch-lib.mjs` `cursorAppRoot`,
 * without its process query (this runs in the extension host every 30 s):
 * the higher `package.json` version wins.
 */
function cursorAppRoot(env = process.env, fsImpl = require("fs"), pathImpl = require("path")) {
  if (env.FLASH_CURSOR_APP) return env.FLASH_CURSOR_APP;
  const base = pathImpl.join(env.LOCALAPPDATA || "", "Programs", "cursor");
  const version = (app) => {
    try { return String(JSON.parse(fsImpl.readFileSync(pathImpl.join(app, "package.json"), "utf8")).version || "0"); } catch { return null; }
  };
  const newer = (a, b) => {
    const x = a.split(".").map(Number);
    const y = b.split(".").map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    return false;
  };
  let best = null;
  const candidates = [pathImpl.join(base, "_", "resources", "app"), pathImpl.join(base, "resources", "app")];
  for (const app of candidates) {
    const v = version(app);
    if (v !== null && (!best || newer(v, best.v))) best = { app, v };
  }
  if (best) return best.app;
  // No package.json to compare: the first layout that exists.
  return candidates.find((app) => fsImpl.existsSync(app)) || pathImpl.join(base, "resources", "app");
}

function skillCapStatus(env = process.env, fsImpl = require("fs"), pathImpl = require("path")) {
  const target = pathImpl.join(cursorAppRoot(env, fsImpl, pathImpl), "extensions", "cursor-agent-exec", "dist", "main.js");
  const stateDir = pathImpl.join(env.PROGRAMDATA || "C:\\ProgramData", "reversecursor");  // §74d: the 9.8 MB bundle is read only when its size+mtime changed since the
  // last paint (this ran synchronously in the extension host every 30 s).
  let patch = "missing";
  let stamp = "";
  try {
    const st = fsImpl.statSync(target);
    stamp = `${target}|${st.size}:${st.mtimeMs}`;
  } catch { /* missing */ }
  if (stamp && stamp === skillCapPatchCache.stamp) {
    patch = skillCapPatchCache.patch;
  } else if (stamp) {
    try {
      const src = fsImpl.readFileSync(target, "utf8");
      // By shape, not by one build's minified name (3.30.8 called it `Nv`,
      // 3.33.34 calls it `Hx`): the same rule as skill-cap-shape.mjs.
      const caps = [...src.matchAll(/function\s*[A-Za-z_$][\w$]*\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*return\s*(?:\(\s*0\s*,\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)*[A-Za-z_$][\w$]*\s*\)\s*\(\s*\1\s*,\s*(1536|9e15)\s*\)|\1\s*\.\s*(?:slice|substring)\s*\(\s*0\s*,\s*(1536|9e15)\s*\))\s*;?\s*\}/g)]
        .map((m) => m[2] || m[3]);
      if (caps.length === 1) patch = caps[0] === "9e15" ? "on" : "off";
      else patch = "unknown";
      skillCapPatchCache = { stamp, patch };
    } catch { /* missing */ }
  }
  let watcherPid = 0;
  try { watcherPid = Number(fsImpl.readFileSync(pathImpl.join(stateDir, "skill-cap-watcher.pid"), "utf8").trim()) || 0; } catch { /* none */ }
  let watching = false;
  if (watcherPid > 0) {
    try { process.kill(watcherPid, 0); watching = true; } catch (e) { watching = e?.code === "EPERM"; }
  }
  let reason = "";
  try { reason = JSON.parse(fsImpl.readFileSync(pathImpl.join(stateDir, "skill-cap-watcher.reason.json"), "utf8")).error || ""; } catch { /* none */ }
  return { patch, watching, watcherPid, reason };
}

/**
 * The record every Cursor-side patcher writes (bridge/state/cursor-patches.json),
 * read for the panel. Missing file = nothing recorded yet, which the footer
 * shows as nothing rather than four false alarms on a fresh install.
 */
function cursorPatchRecord(bridgeRoot, fsImpl = require("fs"), pathImpl = require("path")) {
  try {
    return JSON.parse(fsImpl.readFileSync(pathImpl.join(bridgeRoot, "state", "cursor-patches.json"), "utf8"));
  } catch {
    return null;
  }
}

function skillCapLine(status) {
  if (!status) return "";
  const why = status.reason ? (SKILL_CAP_REASONS[status.reason] || status.reason) : "";
  let text;
  let warn = false;
  if (status.patch === "on") {
    text = status.watching
      ? "On. Full-length skill descriptions; Flash re-applies it after Cursor updates."
      : "On, but not being watched. Flash restarts the watcher while Flash is on.";
    warn = !status.watching;
  } else {
    warn = true;
    const head = status.patch === "missing" ? "Off. Cursor's agent file was not found." : "Off. Skill descriptions are cut at 1536 characters.";
    text = why ? `${head} Reason: ${why}.` : head;
  }
  return `<p class="skillcap${warn ? " warn" : ""}">Skill patch: ${escapeHtml(text)}</p>`;
}

/**
 * §Cursor-update 2026-12-06 — one line per Cursor-side patch (skill cap, chat
 * strip, context usage, the extension link), read from the record each
 * patcher writes (bridge/state/cursor-patches.json). Before this the panel
 * showed only the skill cap, so a Cursor update that renamed the composer
 * anchor left the strip silently absent with every line green. Only problems
 * get a line here; when all four are healthy the footer stays quiet.
 */
function cursorPatchLines(record) {
  if (!record || !record.patches) return "";
  return Object.values(record.patches)
    .filter((p) => p && p.ok === false)
    .map((p) => {
      const label = p.label || p.id;
      const why = p.reason ? ` (${p.reason})` : "";
      const fix = p.id === "extension"
        ? " Flash repairs it while it is on; turn Flash off and on, or restart Cursor."
        : " Flash re-applies it on the next apply while it is on; if this stays, Cursor changed the code it targets.";
      return `<p class="skillcap warn">${escapeHtml(label)}: ${escapeHtml(p.says || "off")}${escapeHtml(why)}.${escapeHtml(fix)}</p>`;
    })
    .join("");
}

function routingTab(kind, value, locked = false) {
  // §69b: Claude's Settings surfaces use plain text tabs with an underline
  // on the selected one, not coloured pills. Match that here — the choices
  // read like words first, with the active one anchored.
  const choices = [
    { id: "off", label: "Off" },
    { id: "order", label: "In order" },
    { id: "smart", label: "Smart" },
  ];
  return choices
    .map((c) => `<label class="tab ${value === c.id ? "on" : ""}"><input type="radio" name="route-${kind}" value="${c.id}" ${value === c.id ? "checked" : ""}${locked ? " disabled" : ""}/>${c.label}</label>`)
    .join("");
}

function planTag(plan) {
  if (!plan) return "";
  return `<span class="plan-tag">${escapeHtml(plan)}</span>`;
}

// §69d 2026-11-05 — owner: *"if i select 'chat (backup' it won't let me
// unselect it? and selecting it, does it actually do anything? and if it
// doesn't do anything, why does it look selectable? it should js be
// informational"*.
//
// The §69c chips were conflating two meanings: (a) "this account has
// both login methods available" (information) and (b) "pick which
// method to route through next" (control). A radio cannot deselect, so
// the first click stuck. And having a per-method radio next to the
// account's own radio was two controls doing nearly the same job
// (owner rule hop 7: "a second control appears").
//
// New shape: method tags are plain <span>s. They say what methods are
// available for this account. The only control stays at the row
// header — one radio per account, writing `active.json = account.id`
// through /control/use. The routing policy (which actual method to use
// when the account is picked) is the Flash supervisor's job, not the
// panel's.
const METHOD_LABELS = {
  chat: { label: "Chat (backup)", title: "Website session cookies — the backup path used by the Messages API." },
  code: { label: "Claude Code",   title: "Desktop OAuth in auth.json — used by Claude Code." },
  // §84: a third kind of row, not a third control. It is picked with the same
  // radio as an account and handed off by the same "When a limit is hit" tabs.
  api:  { label: "API key",       title: "Anthropic Console API key — billed per token, selected like any account." },
};
function methodTags(methods) {
  if (!Array.isArray(methods) || !methods.length) return "";
  return methods
    .map((m) => METHOD_LABELS[m])
    .filter(Boolean)
    .map((m) => `<span class="method-tag" title="${escapeHtml(m.title)}">${escapeHtml(m.label)}</span>`)
    .join("");
}

function accountBlock(kind, account, { active, showMeters, pick = "", locked = false, servingLabel = "" }) {
  // Live-only rows (id === "desktop") omit the routing checkbox + the
  // Up/Down controls because the OAuth is not stored on disk — there is
  // nothing for rank or forget to act on.
  const isLive = Boolean(account.isLive) || account.id === "desktop";
  const methods = Array.isArray(account.methods) && account.methods.length ? account.methods : (isLive ? ["code"] : ["chat"]);
  // "Active" lights the row when the current active id matches ANY of
  // the row's method ids — so a merged row with methods=[chat,code]
  // lights up whether active=savedId (Chat was picked) or
  // active="desktop" (Claude Code OAuth is current). This way the
  // active indicator tracks the account, not the method.
  const rowActiveIds = methods.map((m) => (m === "code" ? "desktop" : account.id));
  const isActive = kind === "claude"
    ? rowActiveIds.includes(active)
    : Boolean(account.selected);
  const extras = [account.displayName, account.tail ? `···${account.tail}` : ""]
    .filter((part) => part && part !== account.label);
  const uid = `${kind}:${account.id}`;
  const signedOutNote = account.signedOut
    ? `<div class="signed-out">Signed out — Sign in to renew</div>`
    : "";
  const sub = extras.length ? `<div class="sub">${escapeHtml(extras.join(" · "))}</div>` : "";
  // §84: an API-key row has no subscription window, so no meters and no pace
  // estimate. What it can say is when its own limit ends (exhaustedUntil).
  const api = account.kind === "api";
  const onMeters = showMeters && !api && !account.signedOut;
  const pace = onMeters ? paceHeadlineHtml(uid) : "";
  const meters = onMeters ? meterBarHtml(account, uid) : "";
  const limitEnds = Date.parse(String(account.exhaustedUntil || ""));
  const apiNote = api && Number.isFinite(limitEnds) && limitEnds > Date.now()
    ? `<div class="signed-out">At its limit until ${escapeHtml(new Date(limitEnds).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))} — out of credit? Buy credits in the Anthropic Console, then pick this row again.</div>`
    : "";
  // §86: a Console key is pay-as-you-go: what it cost today / this month and
  // the per-minute room Anthropic reported last. Owner: "maybe make it show
  // how much $ is left?" — Anthropic exposes no balance to the API, so the
  // panel shows the spend and the room; the balance itself is in the Console.
  const apiSpend = api ? apiSpendHtml(account) : "";
  // §89: `locked` = Flash is off: the list is shown, nothing in it can be changed.
  const dis = locked ? "disabled" : "";
  // §89: the "may take over" box sits OUTSIDE the row's label and has its own
  // words. Inside the label (where it was) it was the label's first control, so
  // a click on the account's NAME unticked it and switched the account off
  // instead of selecting it (reproduced in the browser: the page posted
  // {type:"enabled", enabled:false} and the radio did not move).
  const enableBox = isLive
    ? ""
    : `<label class="backup" title="When another account hits its limit, its turns may move to this one."><input type="checkbox" data-kind="${kind}" data-enabled="${escapeHtml(account.id)}" ${account.enabled === false ? "" : "checked"} ${dis}/>Backup</label>`;
  const rankButtons = isLive
    ? ""
    : `<button class="icon" data-kind="${kind}" data-rank="up" data-id="${escapeHtml(account.id)}" title="Earlier in the backup order" aria-label="Move up" ${dis}>↑</button>
       <button class="icon" data-kind="${kind}" data-rank="down" data-id="${escapeHtml(account.id)}" title="Later in the backup order" aria-label="Move down" ${dis}>↓</button>`;
  // §89: removal is per row and asks twice (the script turns the first click
  // into "Click again to remove"). The page-level "Forget selected" acted on
  // whichever radio was ticked, next to "Sign in". Owner 2026-12-14: "i want
  // to delete accounts that i don't want in there but i don't see an option to
  // do that" — OpenCode rows had no Remove at all; they get the same one.
  const removeButton = !isLive
    ? `<button class="link danger" data-forget="${escapeHtml(account.id)}" data-kind="${kind}" title="Delete this saved account from Flash" ${dis}>Remove</button>`
    : "";
  // §69d: one radio per row. §89: it shows the owner's PICK (`pick`), not the
  // account serving this minute (`active`): a limit moves the turn for a while,
  // and a radio that followed it read as "my click was undone".
  const name = kind === "claude" ? "account" : "go-account";
  const isPick = kind === "claude" ? rowActiveIds.includes(pick || active) : Boolean(account.selected);
  const limited = Number.isFinite(limitEnds) && limitEnds > Date.now();
  const until = limited ? new Date(limitEnds).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : "";
  const badges = [
    isActive ? `<span class="badge on" title="Turns are answered from this account right now">In use</span>` : "",
    isPick && !isActive ? `<span class="badge pick" title="The account you selected. Turns come back to it when its limit ends.">Your pick</span>` : "",
    account.enabled === false ? `<span class="badge off" title="Never used as a backup. It still answers when you select it.">Not a backup</span>` : "",
  ].join("");
  // one sentence about the row's state, in the row (the subscription row used
  // to say nothing when it was at its limit: only a bar at 100%)
  let stateLine = "";
  if (!api && limited) {
    stateLine = `<div class="acct-state warn">At its limit until ${escapeHtml(until)}.${isPick && !isActive && servingLabel ? ` Until then Claude answers from ${escapeHtml(servingLabel)}; it comes back here by itself.` : ""}</div>`;
  } else if (api && limited && account.limitReason === "unfunded") {
    stateLine = `<div class="acct-state warn">Anthropic says this key is out of credit. Flash asks again every 5 minutes and brings it back by itself; to top up, open the Anthropic Console, Plans &amp; Billing.</div>`;
  }
  return `<article class="acct ${isActive ? "active" : ""} ${isPick ? "picked" : ""} ${account.enabled === false ? "disabled" : ""}" data-uid="${escapeHtml(uid)}">
    <div class="acct-head">
      <label class="pick" title="Select this account">
        <input type="radio" name="${name}" value="${escapeHtml(account.id)}" ${isPick ? "checked" : ""} ${dis} aria-label="Use ${escapeHtml(account.label)}"/>
        <span class="acct-label">${escapeHtml(account.label)}</span>
      </label>
      <span class="acct-tags">
        ${badges}
        ${planTag(account.plan)}
        ${kind === "claude" ? methodTags(methods) : ""}
      </span>
      <div class="acct-actions">${enableBox}${rankButtons}${removeButton}</div>
    </div>
    ${sub}
    ${signedOutNote}
    ${stateLine}
    ${stateLine ? "" : apiNote}
    ${apiSpend}
    ${pace}
    ${meters}
  </article>`;
}

// §86: the Claude models Flash offers, as Anthropic last listed them
// (claude-models.mjs snapshot on /control.claudeModels). One source, refreshed
// by the slot every six hours and by this button on demand; the picker rows,
// the engine's models.json and this list all follow it. Owner: "the new model fable
// 5.2 isn't in our list, why are u not updating so we dont miss stuff like this".
function claudeModelsHtml(snapshot, locked = false) {
  const models = Array.isArray(snapshot?.models) ? snapshot.models : [];
  const at = snapshot?.at ? new Date(snapshot.at) : null;
  const when = at && !Number.isNaN(at.getTime()) ? at.toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : "never";
  const rows = models.map((m) => {
    const name = escapeHtml(String(m.displayName || m.id).replace(/^Claude\s+/, ""));
    const ctx = Number(m.contextWindow) >= 1_000_000 ? "1M" : Number(m.contextWindow) ? `${Math.round(Number(m.contextWindow) / 1000)}K` : "";
    const price = m.cost && Number.isFinite(Number(m.cost.input)) ? `$${Number(m.cost.input)} / $${Number(m.cost.output)} per MTok` : "";
    return `<li><strong>${name}</strong> <span class="sub">${escapeHtml(m.id)}${ctx ? ` · ${ctx} context` : ""}${price ? ` · ${price}` : ""}</span></li>`;
  }).join("");
  return `<details class="models">
    <summary>Claude models in the picker: ${models.length} <span class="sub">(Anthropic's list, fetched ${escapeHtml(when)})</span> <button id="claude-models-refresh" class="icon"${locked ? " disabled" : ""} title="Fetch Anthropic's current model list and update the picker">↻ Refresh</button></summary>
    ${rows ? `<ul class="model-list">${rows}</ul>` : `<p class="muted">Not fetched yet. Refresh to pull Anthropic's list.</p>`}
  </details>`;
}

// Freebuff Desktop transport usage (freebuff-accounts.mjs telemetry snapshot
// on /control.freebuff): freebucks, free session windows and the last 7 days
// of real token usage that Freebuff itself reports for this account.
function freebuffHtml(snapshot, locked = false) {
  const button = `<div class="row"><button id="freebuff-refresh" ${locked ? "disabled" : ""}>Refresh Freebuff usage</button></div>`;
  if (!snapshot) return `<p class="muted">No Freebuff usage read yet. Press Refresh to read the Freebuff Desktop account (freebucks, free sessions, 7-day usage).</p>${button}`;
  const s = snapshot.session || null;
  if (!s) return `<p class="muted">Freebuff usage is not available yet${snapshot.error ? `: ${escapeHtml(String(snapshot.error))}` : "."}</p>${button}`;
  const w = s.windows || {};
  const u = snapshot.usage || null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString("en-US") : "0");
  const lines = [];
  if (snapshot.email) lines.push(`Account: <strong>${escapeHtml(String(snapshot.email))}</strong>${s.tier ? ` · tier ${escapeHtml(String(s.tier))}` : ""}.`);
  if (s.balance !== null && s.balance !== undefined) {
    lines.push(`Freebucks: <strong>${escapeHtml(String(s.balance))}</strong> balance · today ${escapeHtml(String(s.dailySpent ?? 0))}/${escapeHtml(String(s.dailyLimit ?? 0))} spent${s.dailyRemaining !== null && s.dailyRemaining !== undefined ? ` (${escapeHtml(String(s.dailyRemaining))} left)` : ""}.`);
  }
  if (w.dayLimit !== null && w.dayLimit !== undefined) {
    lines.push(`Free sessions: today ${escapeHtml(String(w.dayUsed ?? 0))}/${escapeHtml(String(w.dayLimit))} · 7 days ${escapeHtml(String(w.weekUsed ?? 0))}/${escapeHtml(String(w.weekLimit))} · month ${escapeHtml(String(w.monthUsed ?? 0))}/${escapeHtml(String(w.monthLimit))}.`);
  }
  if (u && u.recent) {
    lines.push(`Last ${escapeHtml(String(u.recent.days))} days: ${num(u.recent.messages)} messages · ${num(u.recent.totalTokens)} tokens (${num(u.recent.inputTokens)} in, ${num(u.recent.cacheReadTokens)} cache read, ${num(u.recent.outputTokens)} out).`);
  }
  const models = (u && Array.isArray(u.sessionsByModel) ? u.sessionsByModel : []).filter((row) => row.model).slice(0, 5);
  if (models.length) lines.push(`Sessions by model: ${models.map((row) => `${escapeHtml(String(row.model))} (${escapeHtml(String(row.sessions))})`).join(" · ")}.`);
  const err = snapshot.error ? `<p class="muted">Last Freebuff read error: ${escapeHtml(String(snapshot.error))}</p>` : "";
  const when = snapshot.at ? ` · read ${escapeHtml(String(snapshot.at))}` : "";
  return `<p class="subtitle">Live from the Freebuff Desktop account through the loopback transport${when}.</p>
    <p>${lines.join("<br/>")}</p>${err}
    ${button}`;
}

// §86: USD with the precision the size calls for.
function fmtUsd(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "–";
  return n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`;
}

function apiSpendHtml(account) {
  const s = account.spend || {};
  const r = account.apiRoom || {};
  // the same bar vocabulary as the subscription meters (.bar/.fill, mid/high ramps)
  const roomRow = (label, remaining, limit) => {
    const lim = Number(limit); const left = Number(remaining);
    if (!Number.isFinite(lim) || lim <= 0 || !Number.isFinite(left)) return "";
    const pct = Math.max(0, Math.min(100, Math.round(((lim - left) / lim) * 100)));
    const ramp = pct >= 85 ? " high" : pct >= 60 ? " mid" : "";
    return `<div class="room-row"><div class="meter-head"><span class="meter-label">${escapeHtml(label)}</span><span class="meter-value">${escapeHtml(left.toLocaleString())} of ${escapeHtml(lim.toLocaleString())} left</span></div><div class="bar"><div class="fill${ramp}" style="width:${pct}%"></div></div></div>`;
  };
  const byModel = Object.entries(s.byModel || {}).sort((a, b) => b[1] - a[1]).slice(0, 4)
    .map(([id, usd]) => `${escapeHtml(String(id).replace(/^claude-/, ""))} ${fmtUsd(usd)}`).join(" · ");
  return `<div class="api-spend">
    <div class="spend-row"><span class="spend-label">Spent today</span><strong>${fmtUsd(s.usdToday ?? 0)}</strong>${Number(s.requestsToday) ? `<span class="sub"> · ${Number(s.requestsToday)} requests</span>` : ""}</div>
    <div class="spend-row"><span class="spend-label">This month</span><strong>${fmtUsd(s.usdMonth ?? 0)}</strong>${byModel ? `<span class="sub"> · ${byModel}</span>` : ""}</div>
    ${roomRow("Requests / min", r.requestsRemaining, r.requestsLimit)}
    ${roomRow("Input tokens / min", r.inputTokensRemaining, r.inputTokensLimit)}
    ${roomRow("Output tokens / min", r.outputTokensRemaining, r.outputTokensLimit)}
    <div class="sub">Balance is not exposed by the API: see Anthropic Console → Plans &amp; Billing.</div>
  </div>`;
}

/**
 * §89: what the owner needs to know before anything else, in sentences: is
 * Flash on, is it actually running, which account answers Claude right now and
 * why (when that is not the account they picked), and what to press when it is
 * not running. Before §89 the page opened on a title and one button.
 *
 * `engine` = { state: "ready"|"busy"|"error"|"off"|"unknown", reason }
 * from the extension (the last start's outcome, read from flash.ps1).
 */
function statusCardHtml({ on, control, error, engine, accounts, goAccounts, active, pick }) {
  const state = String(engine?.state || "unknown");
  const reason = String(engine?.reason || "").trim();
  const lines = [];
  let tone = "ok";
  let headline = "";
  let actions = "";
  if (!on) {
    tone = "off";
    headline = "Flash is off.";
    lines.push("Cursor is using its own models. Turn Flash on to answer from your Claude and OpenCode accounts.");
    if (reason) lines.push(`The last start did not finish: ${escapeHtml(reason)}`);
  } else if (state === "busy") {
    tone = "wait";
    headline = "Flash is starting…";
    lines.push("This page updates by itself when it is ready.");
  } else if (state === "error") {
    tone = "bad";
    headline = "Flash is on but not running.";
    lines.push(reason ? escapeHtml(reason) : "The engine did not become ready.");
    actions = `<button id="retry" class="primary">Start again</button>`;
  } else if (!control) {
    tone = "bad";
    headline = "Flash is on, but its controls are not answering.";
    lines.push(escapeHtml(error || "The engine may still be starting."));
    actions = `<button id="retry" class="primary">Start again</button>`;
  } else {
    headline = "Flash is on.";
    const serving = accounts.find((a) => a.selected) || accounts.find((a) => a.id === active) || null;
    const picked = accounts.find((a) => a.id === pick) || null;
    const kindWords = (a) => (a?.kind === "api" ? "API key, pay per token" : "subscription");
    if (serving) {
      lines.push(`Claude answers from <strong>${escapeHtml(serving.label)}</strong> (${kindWords(serving)}).`);
      if (picked && picked.id !== serving.id) {
        const ends = Date.parse(String(picked.exhaustedUntil || ""));
        const when = Number.isFinite(ends) && ends > Date.now()
          ? ` until ${escapeHtml(new Date(ends).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))}`
          : "";
        lines.push(`Your pick, <strong>${escapeHtml(picked.label)}</strong>, is at its limit${when}. Claude goes back to it by itself after that.`);
        tone = "wait";
      }
    } else if (accounts.length) {
      lines.push("No Claude account is selected. Pick one below.");
      tone = "wait";
    } else {
      lines.push("No Claude account yet. Sign in below to add one.");
    }
    const go = goAccounts.find((a) => a.selected) || null;
    if (go) {
      lines.push(Number(go.used) >= 100
        ? `Your OpenCode pick, <strong>${escapeHtml(go.label)}</strong>, is at its limit. DeepSeek goes back to it when that ends.`
        : `DeepSeek answers from <strong>${escapeHtml(go.label)}</strong>.`);
    }
  }
  return `<section id="status" class="status ${tone}" data-engine="${escapeHtml(state)}">
    <div class="status-text">
      <div class="status-head">${headline}</div>
      ${lines.map((l) => `<div class="status-line">${l}</div>`).join("")}
    </div>
    <div class="status-actions">${actions}</div>
  </section>`;
}

function panelHtml({ on, control, error, nonce, skillCap, supervisor, engine = null, notice = null, cursorPatches = null }) {
  const accounts = Array.isArray(control?.accounts) ? control.accounts : [];
  const goAccounts = Array.isArray(control?.go) ? control.go : [];
  const active = control?.active || "";
  const routing = control?.routing || { claude: "order", go: "order" };
  const desktop = control?.desktop;
  const desktopUsage = control?.desktopUsage;
  const login = control?.login;
  const loginLine = login?.detail
    ? `<p class="muted">${escapeHtml(login.detail)}</p>`
    : `<p class="muted">Sign in opens Claude in Chrome. Flash saves the login when it finishes.</p>`;
  // §89: the outcome of the last click, in the page (it used to be a toast
  // that was gone before the page finished redrawing, or nothing at all).
  const noticeHtml = notice?.text
    ? `<div id="notice" class="banner ${notice.kind === "ok" ? "ok" : "warn"}" role="status">${escapeHtml(notice.text)}</div>`
    : "";
  // §89: Flash off = the same list, locked. The page used to hide every
  // section whenever it had any message to show, so the off page was a title
  // and one button.
  const locked = !on;
  const dis = locked ? "disabled" : "";

  // §69c: the server collapses the Desktop login into `accounts` with
  // a `methods` tag, so the panel renders one list and nothing else.
  // `control.desktop` is still in the payload (null in the common case)
  // for older clients; the panel does not read it any more.
  void desktop; void desktopUsage;
  // §88/§89: `selected` is the account serving now; `preferred` marks the
  // owner's pick when routing has moved the turns off it.
  const pick = (accounts.find((a) => a.preferred) || {}).id || active;
  const servingLabel = (accounts.find((a) => a.selected) || accounts.find((a) => a.id === active) || {}).label || "";
  const claudeBlocks = accounts.length
    ? accounts.map((a) => accountBlock("claude", a, { active, pick, locked, servingLabel, showMeters: true })).join("")
    : `<p class="empty">No Claude accounts yet. Sign in to add one.</p>`;
  const goBlocks = goAccounts.length
    ? goAccounts.map((a) => accountBlock("go", a, { active: "", locked, showMeters: true })).join("")
    : `<p class="empty">No OpenCode keys yet.</p>`;

  const powerLabel = on ? "Turn Flash off" : "Turn Flash on";
  const statusCard = statusCardHtml({ on, control, error, engine, accounts, goAccounts, active, pick });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${escapeHtml(nonce)}';"/>
<style>
  /* §69b 2026-11-05 — owner: "make it all (the entire page) like claude
     ui". Claude's Settings → Usage panel is airy and spare: no bordered
     cards between content, hairline rules between sections, section names
     in uppercase muted gray, a "Heads up" headline above the meters,
     meter label on the left with the reset subtitle, "N% used" on the
     right, and a thin horizontal rail below. Buttons are rounded white-on-
     dark with a dark outlined secondary. */
  :root {
    --fg: var(--vscode-foreground);
    --bg: var(--vscode-editor-background);
    --muted: var(--vscode-descriptionForeground);
    --hairline: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
    --panel: var(--vscode-editor-background);
    --surface: color-mix(in srgb, var(--vscode-editor-background) 92%, var(--vscode-foreground) 3%);
    --accent: var(--vscode-focusBorder, #c15f3c);
    --warn: var(--vscode-errorForeground, #e06c75);
    --ok: #4ec07a;
    --mid: #e0a93a;
    --high: #e06250;
    --track: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
    --primary-bg: var(--vscode-foreground);
    --primary-fg: var(--vscode-editor-background);
  }
  * { box-sizing: border-box; }
  html, body { background: var(--bg); color: var(--fg); }
  body {
    font: 13px/1.5 var(--vscode-font-family);
    padding: 24px 28px 48px;
    max-width: 760px;
    margin: 0 auto;
  }
  /* --- header ------------------------------------------------------ */
  header.hero {
    display: flex; justify-content: space-between; align-items: baseline;
    gap: 20px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--hairline);
    margin-bottom: 22px;
  }
  .hero .titleblock h1 {
    margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.2px;
  }
  .hero .titleblock p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
  .hero .power {
    background: var(--primary-bg); color: var(--primary-fg);
    border: 0; border-radius: 999px; padding: 8px 16px;
    font: inherit; font-weight: 500; cursor: pointer; white-space: nowrap;
    transition: filter .15s ease, transform .08s ease;
  }
  .hero .power.off {
    background: transparent; color: var(--fg);
    border: 1px solid var(--hairline);
  }
  .hero .power:hover { filter: brightness(1.12); }
  .hero .power:active { transform: translateY(1px); }

  /* --- sections ---------------------------------------------------- */
  section { padding: 20px 0; border-top: 1px solid var(--hairline); }
  section:first-of-type { border-top: 0; padding-top: 0; }
  section > h2 {
    margin: 0 0 4px; font-size: 11px; font-weight: 600;
    letter-spacing: 0.1em; text-transform: uppercase;
    color: var(--muted);
  }
  section > .subtitle { margin: 0 0 16px; color: var(--muted); font-size: 12.5px; }
  p { margin: 0 0 10px; }
  p.muted, .muted { color: var(--muted); }
  .banner { padding: 12px 14px; border-radius: 10px; background: var(--surface); }
  .banner.warn { color: var(--warn); }
  .empty { color: var(--muted); font-style: italic; padding: 8px 2px; }

  /* --- routing tabs (segmented, underline on selected) ------------- */
  .routing-kinds { display: grid; gap: 14px; }
  .routing-kinds .krow { display: flex; align-items: center; gap: 24px; flex-wrap: wrap; }
  .routing-kinds .kname { min-width: 90px; font-weight: 500; }
  .tabs { display: inline-flex; gap: 2px; background: var(--surface); padding: 3px; border-radius: 10px; }
  .tab {
    display: inline-flex; align-items: center;
    padding: 5px 12px; border-radius: 7px;
    color: var(--muted); cursor: pointer; user-select: none;
    transition: background .15s ease, color .15s ease;
    font-size: 12.5px;
  }
  .tab input { display: none; }
  .tab:hover { color: var(--fg); }
  .tab.on {
    background: var(--panel); color: var(--fg); font-weight: 500;
    box-shadow: 0 1px 0 rgba(0,0,0,0.2);
  }
  .legend { margin-top: 10px; color: var(--muted); font-size: 12px; max-width: 54ch; }

  /* --- action row (buttons like Sign in / Forget) ------------------ */
  .row { display: flex; gap: 10px; align-items: center; margin: 10px 0 20px; flex-wrap: wrap; }
  button, input[type="text"], input[type="password"] { font: inherit; }
  button {
    background: transparent; color: var(--fg);
    border: 1px solid var(--hairline); border-radius: 999px;
    padding: 7px 14px; cursor: pointer; font-size: 12.5px;
    transition: background .15s ease, border-color .15s ease;
  }
  button:hover { background: var(--surface); }
  button.primary {
    background: var(--primary-bg); color: var(--primary-fg);
    border-color: var(--primary-bg);
  }
  button.primary:hover { filter: brightness(1.12); background: var(--primary-bg); }
  button.icon {
    padding: 2px 8px; font-size: 12px; line-height: 1;
    border-radius: 6px;
  }
  button:disabled { opacity: 0.4; cursor: not-allowed; }
  input[type="text"], input[type="password"] {
    background: var(--surface); color: var(--fg);
    border: 1px solid var(--hairline); border-radius: 8px;
    padding: 8px 12px; width: 220px; font-size: 12.5px;
  }
  input[type="text"]:focus, input[type="password"]:focus { outline: 0; border-color: var(--fg); }

  /* --- account block (no card borders, hairlines only) ------------- */
  .accts { display: grid; gap: 0; }
  .acct {
    padding: 18px 0;
    border-top: 1px solid var(--hairline);
  }
  .acct:first-of-type { border-top: 0; padding-top: 4px; }
  .acct.disabled { opacity: 0.5; }
  .acct-head {
    display: flex; justify-content: space-between; align-items: center;
    gap: 10px;
  }
  /* §89: the label is the radio and the name only, and it is a big target */
  .pick { display: inline-flex; gap: 10px; align-items: center; margin: 0; cursor: pointer; padding: 4px 8px 4px 2px; border-radius: 8px; }
  .pick:hover { background: var(--surface); }
  .pick input[type="radio"] { accent-color: var(--accent); width: 16px; height: 16px; margin: 0; cursor: pointer; }
  .acct-label { font-weight: 600; font-size: 14px; }
  .acct-head { flex-wrap: wrap; }
  .acct-tags { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; flex: 1; }
  .badge { font-size: 11px; font-weight: 600; padding: 1px 8px; border-radius: 999px; }
  .badge.on { background: var(--ok, #2e7d32); color: #fff; }
  .badge.pick { border: 1px solid var(--accent); color: var(--accent); }
  .badge.off { border: 1px solid var(--hairline); color: var(--muted); }
  .backup { display: inline-flex; gap: 5px; align-items: center; font-size: 12px; color: var(--muted); cursor: pointer; margin-right: 6px; }
  .backup input { accent-color: var(--fg); width: 13px; height: 13px; margin: 0; }
  .acct-state { font-size: 12.5px; margin-top: 6px; }
  .acct-state.warn { color: var(--warn); }
  .acct.busy { opacity: 0.55; pointer-events: none; }
  button.link { border: 0; background: none; padding: 2px 6px; font-size: 12px; color: var(--muted); text-decoration: underline; }
  button.link.danger:hover, button.link.armed { color: var(--warn); background: none; }
  /* §89: the status card */
  .status { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 14px 16px; border-radius: 12px; background: var(--surface); border-top: 0; border-left: 4px solid var(--ok, #2e7d32); margin: 4px 0 12px; }
  .status.off { border-left-color: var(--muted); }
  .status.wait { border-left-color: var(--warn); }
  .status.bad { border-left-color: #e36363; }
  .status-head { font-weight: 700; font-size: 15px; margin-bottom: 2px; }
  .status-line { font-size: 13px; color: var(--fg); margin-top: 2px; }
  .banner.ok { color: var(--fg); border-left: 4px solid var(--ok, #2e7d32); }
  #notice { margin-bottom: 8px; }
  .add { margin-top: 14px; }
  .add-title { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
  .add .row { margin: 8px 0 6px; }
  .or { color: var(--muted); font-size: 12px; }
  .foot { border-top: 1px solid var(--hairline); padding-top: 12px; color: var(--muted); font-size: 12px; }
  .plan-tag {
    color: var(--muted); font-size: 11.5px; font-weight: 500;
    padding: 1px 8px; border: 1px solid var(--hairline); border-radius: 999px;
  }
  /* §69d method tags — plain informational labels. They tell the owner
     "this account has both Chat and Claude Code available", nothing
     more. The only control on the row is the row radio in the header;
     Flash's routing picks the actual method to use. */
  .method-tag {
    display: inline-block;
    padding: 1px 8px; border-radius: 999px;
    color: var(--muted); font-size: 11px; font-weight: 500;
    background: var(--surface);
    letter-spacing: 0.01em;
    user-select: none;
    cursor: default;
  }
  .method-tag + .method-tag { margin-left: 2px; }
  .sub { color: var(--muted); font-size: 12px; margin-top: 4px; }
  .signed-out { color: var(--warn); font-size: 12.5px; margin-top: 6px; }
  .acct-actions { display: inline-flex; gap: 4px; }

  /* --- pace headline ("Heads up. At this pace…") ------------------- */
  .pace {
    margin-top: 14px;
    font-size: 13.5px; font-weight: 500;
    color: var(--fg);
    min-height: 0;
  }
  .pace:empty { display: none; }
  .pace.warn { color: var(--warn); }

  /* --- meters (Claude-style) --------------------------------------- */
  .meters { margin-top: 14px; display: grid; gap: 18px; }
  .meter { display: grid; gap: 6px; }
  /* §69e flip surface. The front face is the usual bar; the back face is
     the per-product breakdown. We use grid-stacking (not absolute) so the
     taller face sets the meter height — the back has four thin rows and
     is taller than the front, which is why we don't fix a height. The
     rotateY is applied to the inner wrapper only when .flipped is on.
     The non-active face is hidden from assistive tech and from the tab
     order so a flipped meter cannot steal focus into an invisible button. */
  .meter-flip { display: grid; grid-template-areas: "stack"; }
  .meter-face { grid-area: stack; backface-visibility: hidden; transition: opacity .25s ease; }
  .meter-face.back { opacity: 0; pointer-events: none; visibility: hidden; }
  .meter.flipped .meter-face.front { opacity: 0; pointer-events: none; visibility: hidden; }
  .meter.flipped .meter-face.back { opacity: 1; pointer-events: auto; visibility: visible; }
  .flip-toggle {
    background: transparent; border: 0; padding: 0 0 0 6px;
    color: var(--muted); cursor: pointer; font: inherit; font-size: 11.5px;
    line-height: 1; margin-left: 2px;
  }
  .flip-toggle:hover { color: var(--fg); }
  .flip-toggle:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; border-radius: 3px; }
  .bd-rows { display: grid; gap: 8px; margin-top: 6px; }
  .bd-row { display: grid; gap: 3px; }
  .bd-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
  .bd-label { color: var(--fg); font-size: 12px; }
  .bd-value { color: var(--muted); font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .meter-head {
    display: flex; justify-content: space-between; align-items: baseline; gap: 12px;
  }
  .meter-text { min-width: 0; }
  .meter-label { color: var(--fg); font-weight: 500; font-size: 13px; }
  .meter-sub { color: var(--muted); font-size: 11.5px; margin-top: 1px; }
  .meter-value { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bar {
    position: relative; height: 4px; border-radius: 4px;
    background: var(--track); overflow: hidden;
  }
  .fill {
    height: 100%; width: 0;
    border-radius: 4px;
    background: var(--ok);
    transform-origin: left center;
    animation: grow .7s cubic-bezier(.3,.7,.2,1);
    position: relative;
  }
  .fill.mid { background: var(--mid); }
  .fill.high { background: var(--high); }
  /* a very quiet moving sheen — only on >= 85% so the page is calm at rest */
  .fill.high::after, .fill.mid::after {
    content: ""; position: absolute; inset: 0;
    background: linear-gradient(90deg, transparent, rgba(255,255,255,0.18), transparent);
    transform: translateX(-100%);
    animation: sheen 2.2s ease-in-out infinite;
  }
  .fill.high::after { animation-duration: 1.4s; }
  @keyframes grow { from { transform: scaleX(0); } to { transform: scaleX(1); } }
  @keyframes sheen { 0% { transform: translateX(-100%); } 70%, 100% { transform: translateX(120%); } }
  .eta-row { font-size: 11.5px; color: var(--muted); min-height: 1em; }
  .eta.before-reset { color: var(--warn); font-weight: 500; }
  .eta.after-reset { color: var(--muted); }
  /* §86: the Console key's bill and per-minute room, and the model list */
  .api-spend { display: grid; gap: 6px; margin-top: 8px; }
  .spend-row { display: flex; align-items: baseline; gap: 8px; font-size: 13px; }
  .spend-row .spend-label { color: var(--muted); min-width: 92px; }
  .spend-row strong { font-variant-numeric: tabular-nums; }
  .spend-row .sub { margin-top: 0; }
  .room-row { display: grid; gap: 4px; }
  details.models { margin-top: 14px; }
  details.models summary { cursor: pointer; color: var(--fg); font-size: 13px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  details.models summary .sub { margin-top: 0; }
  details.models summary button.icon { margin-left: auto; }
  .model-list { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 4px; font-size: 12.5px; }
  .model-list .sub { display: inline; margin: 0 0 0 6px; }

  .skillcap { color: var(--muted); font-size: 12px; margin: 0 0 16px; }
  .skillcap.warn { color: var(--warn); }
  .warn { color: var(--warn); }
</style>
</head>
<body>
  <header class="hero">
    <div class="titleblock">
  <h1>Flash</h1>
    </div>
    <button id="power" class="power ${on ? "on" : "off"}">${powerLabel}</button>
  </header>

  ${statusCard}
  ${noticeHtml}

  ${!control ? "" : `
  <section id="claude">
  <h2>Claude accounts</h2>
    <p class="subtitle">${locked ? "Turn Flash on to change these." : "Click an account to use it."}</p>
    <div class="accts" id="accounts">${claudeBlocks}</div>
    <div class="add">
      <div class="add-title">Add a Claude account</div>
      <div class="row">
        <button id="signin" class="primary" ${dis}>Sign in with Claude</button>
        <span class="or">or</span>
        <input id="claude-api-label" type="text" placeholder="Name" maxlength="60" ${dis}/>
        <input id="claude-api-key" type="password" placeholder="Anthropic API key sk-ant-…" autocomplete="off" ${dis}/>
        <button id="claude-api-save" ${dis}>Add API key</button>
      </div>
      ${loginLine}
    </div>
    ${claudeModelsHtml(control?.claudeModels, locked)}
  </section>

  <section id="go">
  <h2>OpenCode accounts (DeepSeek)</h2>
    <div class="accts" id="go-accounts">${goBlocks}</div>
    <div class="add">
      <div class="add-title">Add an OpenCode key</div>
      <div class="row">
        <input id="go-label" type="text" placeholder="Name" maxlength="60" ${dis}/>
        <input id="go-key" type="password" placeholder="Personal API key" autocomplete="off" ${dis}/>
        <button id="go-save" class="primary" ${dis}>Add key</button>
      </div>
    </div>
  </section>

  <section id="freebuff">
  <h2>Freebuff (Desktop transport)</h2>
    ${freebuffHtml(control?.freebuff, locked)}
  </section>

  <section id="routing">
  <h2>When an account hits its limit</h2>
    <p class="subtitle">What happens to your next message when the account in use runs out. Only accounts ticked Backup are used.</p>
    <div class="routing-kinds">
      <div class="krow"><span class="kname">Claude</span><div class="tabs">${routingTab("claude", routing.claude || "order", locked)}</div></div>
      <div class="krow"><span class="kname">OpenCode</span><div class="tabs">${routingTab("go", routing.go || "order", locked)}</div></div>
    </div>
    <p class="legend"><strong>Off</strong>: stop and tell me. <strong>In order</strong>: move to the next backup down the list (↑ ↓ set the order). <strong>Smart</strong>: move to the backup with the most room left. Your pick is kept either way: Flash goes back to it when its limit ends.</p>
  </section>`}

  <footer class="foot">
    ${on ? supervisorLine(supervisor) : ""}
    ${skillCapLine(skillCap)}
    ${cursorPatchLines(cursorPatches)}
  </footer>

  <script nonce="${escapeHtml(nonce)}">
    // §69q 2026-11-06 — inline the Theil-Sen burn-rate estimator. The
    // source lives at bridge/flash-switch/burn-rate.mjs so Node unit
    // tests can exercise the exact same code. Accuracy contract is
    // locked in _proof_burn_rate.mjs: 0.001 % steady slope error, 18 ×
    // better than OLS on bursty traces, 900 M × better on reset-
    // contaminated ones, and silence ("Measuring…") on sparse data.
    ${BURN_RATE_SOURCE}

    const vscode = acquireVsCodeApi();
    // §69q: usage-history store now carries exact 0..1 fractions instead
    // of integer percents. Each sample is [t_ms, exact]. The old at/p
    // object shape is migrated on load. Older shapes (p = integer
    // percent) are converted to fractions so a Cursor reload after this
    // ship doesn't discard the pre-69q history — it just becomes
    // less-precise input to the regression.
    const state = vscode.getState() || {};
    const rawHist = state.hist || {};
    const hist = {};
    for (const key in rawHist) {
      const arr = rawHist[key];
      if (!Array.isArray(arr)) continue;
      hist[key] = arr
        .map((s) => {
          if (Array.isArray(s) && s.length >= 2) {
            const t = Number(s[0]); const v = Number(s[1]);
            if (!Number.isFinite(t) || !Number.isFinite(v)) return null;
            return [t, v > 1 ? v / 100 : v];
          }
          if (s && typeof s === "object" && Number.isFinite(s.at)) {
            const v = Number(s.p);
            if (!Number.isFinite(v)) return null;
            return [Number(s.at), v > 1 ? v / 100 : v];
          }
          return null;
        })
        .filter((s) => s !== null);
    }
    // §69f 2026-11-05 — owner: *"It has been 13 hours and it's static so
    // it's not updating live if i leave it open.. that's an issue"*. The
    // extension now auto-refreshes the panel every 30 s, which replaces the
    // webview HTML. Flipped meters and scroll position would reset on every
    // tick, so we persist them in vscode.setState() and restore here. (hist
    // was already surviving the reload the same way.)
    const flipped = state.flipped || {};
    const now = Date.now();
    const MAX = 48;
    const WINDOW_MS = 3 * 60 * 60 * 1000;

    // Restore flipped meters before the click handlers wire up so a user who
    // was looking at the "by product" face keeps looking at it after a tick.
    for (const path in flipped) {
      if (!flipped[path]) continue;
      const [fuid, fkey] = path.split("::");
      const meter = document.querySelector('.meter[data-uid="' + CSS.escape(fuid) + '"][data-key="' + CSS.escape(fkey) + '"]');
      if (meter) meter.classList.add("flipped");
    }
    // Restore scroll silently (instant, no jump animation).
    if (typeof state.scrollY === "number") {
      window.scrollTo(0, state.scrollY);
    }
    // Save scroll on every scroll; cheap, debounced via rAF.
    let scrollRaf = 0;
    window.addEventListener("scroll", () => {
      if (scrollRaf) return;
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0;
        const prev = vscode.getState() || {};
        vscode.setState({ ...prev, scrollY: window.scrollY });
      });
    }, { passive: true });

    // §69b: Claude's pace headline sits above the meters and reads like a
    // sentence, picking the window that will run out first ("Heads up. At
    // this pace you'll run out this afternoon, before the 7:00 PM reset").
    // We track the most-urgent window per account and promote its ETA.
    const paceByUid = {};

    function humanClockPart(d) {
      const h = d.getHours();
      return h < 5 ? "tonight" : h < 12 ? "this morning" : h < 17 ? "this afternoon" : h < 21 ? "this evening" : "tonight";
    }
    function humanReset(d) {
      const sameDay = d.toDateString() === new Date(now).toDateString();
      const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      return sameDay ? "at " + time : d.toLocaleDateString([], { weekday: "short" }) + " " + time;
    }
    // humanDuration is already defined above via the inlined burn-rate
    // source. Reuse it so the webview and the panel-side code agree on
    // the exact same formatting rules (min / h / d thresholds locked by
    // _proof_burn_rate.mjs test 9).

    document.querySelectorAll(".meter").forEach((el) => {
      const uid = el.dataset.uid, key = el.dataset.key;
      const valEl = el.querySelector(".meter-value");
      const val = Number(valEl?.textContent?.replace(/[^0-9.]/g, ""));
      if (!Number.isFinite(val) || !uid || !key) return;
      // §69q: prefer the exact 0..1 fraction the server now ships
      // (data-exact="0.4723"). Fall back to val/100 if a pre-§69q
      // payload left it blank. The regression needs the full precision
      // to recover slow burns (<0.5 %/h); rounded integers wash them
      // into the floor noise. See _proof_burn_rate.mjs test 6.
      const exactAttr = valEl?.dataset?.exact;
      const exactVal = exactAttr && exactAttr.length
        ? Math.max(0, Math.min(1, Number(exactAttr)))
        : val / 100;
      const path = uid + "::" + key;
      // §69r 2026-11-06 — seed the ring from the server's persisted
      // history BEFORE appending this tick, so a brand-new webview open
      // doesn't start from zero. The server ships the same data-hist on
      // the account's first meter (fiveHour / rolling). Week picks column
      // 2, five-hour column 1. Samples already in the in-memory ring win
      // on duplicate timestamps — this is strictly additive.
      const arr = (hist[path] = hist[path] || []);
      // Only read the account-level hist off the first meter we see for
      // each account; subsequent meters inherit via the hist map by uid.
      const histAttr = el.dataset.hist;
      if (histAttr && arr.length < 3) {
        try {
          const seeded = JSON.parse(histAttr);
          if (Array.isArray(seeded)) {
            const col = (key === "fiveHour" || key === "rolling") ? 1 : key === "week" ? 2 : -1;
            if (col > 0) {
              const have = new Set(arr.map((s) => Number(s[0])));
              const merged = arr.slice();
              for (const s of seeded) {
                if (!Array.isArray(s) || s.length < 3) continue;
                const t = Number(s[0]);
                const v = Number(s[col]);
                if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
                if (have.has(t)) continue;
                merged.push([t, Math.max(0, Math.min(1, v))]);
                have.add(t);
              }
              merged.sort((a, b) => a[0] - b[0]);
              hist[path] = merged;
            }
          }
        } catch { /* malformed server payload — ignore, keep local ring */ }
      }
      // Also try the first meter's data-hist for week (same account),
      // since the server puts data-hist ONLY on the fiveHour meter to
      // avoid duplication. Look up the sibling.
      if ((key === "week") && (hist[path] || []).length < 3) {
        const sibling = document.querySelector('.meter[data-uid="' + CSS.escape(uid) + '"][data-hist]');
        const sibAttr = sibling?.dataset?.hist;
        if (sibAttr) {
          try {
            const seeded = JSON.parse(sibAttr);
            if (Array.isArray(seeded)) {
              const have = new Set((hist[path] || []).map((s) => Number(s[0])));
              const merged = (hist[path] || []).slice();
              for (const s of seeded) {
                if (!Array.isArray(s) || s.length < 3) continue;
                const t = Number(s[0]);
                const v = Number(s[2]);
                if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
                if (have.has(t)) continue;
                merged.push([t, Math.max(0, Math.min(1, v))]);
                have.add(t);
              }
              merged.sort((a, b) => a[0] - b[0]);
              hist[path] = merged;
            }
          } catch { /* ignore */ }
        }
      }
      // appendSample handles dedupe, ring-buffer trim, and max-age for us
      // using the same thresholds the Node proof locks (epsilon = 5e-4,
      // 15 s replace window, 24 h max age, 500 sample cap).
      hist[path] = appendSample(hist[path] || [], now, exactVal);

      const etaEl = el.querySelector(".eta");
      const resetEl = el.querySelector(".reset");
      let resetTs = NaN;
      if (resetEl) {
        const iso = resetEl.dataset.reset;
        resetTs = Date.parse(iso);
        if (Number.isFinite(resetTs)) {
          const d = new Date(resetTs);
          resetEl.textContent = "Resets " + humanReset(d);
        }
      }
      let paceLine = "";
      let paceWarn = false;
      let urgency = -1; // higher = more urgent, used to pick the headline window

      if (val >= 99) {
        if (etaEl) { etaEl.textContent = "Window full"; etaEl.className = "eta before-reset"; }
        paceLine = "You're out of room on this window.";
        paceWarn = true;
        urgency = 1e9;
      } else {
        // §69q: Theil-Sen + reset detection + multi-horizon + MAD
        // confidence. The estimator itself decides whether we have
        // enough signal; the UI just renders its verdict. A sparse or
        // noisy sample set returns reason: "insufficient-samples" or
        // "low-confidence" and we print "Measuring burn rate…" rather
        // than inventing a number.
        const burn = computeBurnRate(hist[path], { currentExact: exactVal, now });
        if (burn.reason === "ok") {
          const etaMs = burn.etaMs;
          const runOutAt = now + etaMs;
          const human = humanDuration(etaMs);
          const label = el.querySelector(".meter-label")?.textContent || "this window";
          if (Number.isFinite(resetTs)) {
            if (runOutAt < resetTs) {
              const resetD = new Date(resetTs);
              const when = runOutAt - now < 10 * 3600 * 1000 ? humanClockPart(new Date(runOutAt)) : "in " + human;
              if (etaEl) { etaEl.textContent = "At this pace: full in " + human + ", before reset"; etaEl.className = "eta before-reset"; }
              paceLine = "Heads up. At this pace you'll run out " + when + ", before the " + humanReset(resetD).replace(/^at /, "") + " reset.";
              paceWarn = true;
              urgency = 1 / Math.max(0.0001, etaMs);
            } else {
              if (etaEl) { etaEl.textContent = "You'll stay under this limit until reset."; etaEl.className = "eta after-reset"; }
              if (!paceLine) { paceLine = "At this pace, " + label.toLowerCase() + " resets before you'd run out."; }
            }
          } else {
            if (etaEl) { etaEl.textContent = "At this pace: full in " + human; etaEl.className = "eta"; }
            paceLine = "At this pace, " + label.toLowerCase() + " runs out in " + human + ".";
            urgency = 1 / Math.max(0.0001, etaMs);
          }
        } else if (burn.reason === "flat") {
          // §69r 2026-11-06 — owner: *"wtf is usage is flat on this
          // window supposed to mean? it doesn't give me a rate at all"*.
          // "This window" was ambiguous (sampling vs reset). Rewrite to
          // a plain sentence that answers "why no rate": you aren't
          // burning. The pace headline above the meters stays silent on
          // flat accounts too — the whole row now reads "you're fine".
          if (etaEl) { etaEl.textContent = "Not burning right now."; etaEl.className = "eta after-reset"; }
        } else {
          // "insufficient-samples" or "low-confidence". The estimator
          // refused to publish a number — honest silence beats a fake
          // projection (§69q contract). §69r shortens the wait by two
          // paths: (a) MIN_SPAN_MS dropped from 2 min to 45 s, (b) the
          // server persists usage history to meta.json so a cold panel
          // open seeds its ring from disk and skips the "waiting for
          // samples" phase entirely when prior data exists.
          if (etaEl) { etaEl.textContent = "Measuring…"; etaEl.className = "eta"; }
        }
      }
      // Promote this window's line to the account headline if it is the
      // most urgent one we have seen for this account.
      const prev = paceByUid[uid];
      if (!prev || urgency > prev.urgency) paceByUid[uid] = { line: paceLine, warn: paceWarn, urgency };
    });

    for (const uid in paceByUid) {
      const headline = document.querySelector('.pace[data-uid="' + CSS.escape(uid) + '"]');
      if (!headline) continue;
      const { line, warn } = paceByUid[uid];
      headline.textContent = line || "";
      headline.className = "pace" + (warn ? " warn" : "");
    }
    vscode.setState({ ...state, hist });

    // §69e flip toggles. Each button carries data-flip="<uid>:<key>" that
    // identifies the single meter to flip. We toggle a .flipped class on
    // the meter element; CSS handles the show/hide of the two faces.
    // No vscode.postMessage here on purpose — the flip is UI-only and must
    // not write anywhere (owner rule hop 7: no second control).
    document.querySelectorAll(".flip-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        // data-flip = "<uid-with-colons>:<key>"; the uid itself is
        // "kind:id" so we re-join everything before the last colon to
        // recover it. Splitting on the first colon breaks claude:sXYZ:week
        // into "claude", "sXYZ", "week" and the lookup would fail.
        const raw = String(btn.dataset.flip || "");
        const i = raw.lastIndexOf(":");
        if (i < 0) return;
        const uid = raw.slice(0, i), key = raw.slice(i + 1);
        const meter = document.querySelector('.meter[data-uid="' + CSS.escape(uid) + '"][data-key="' + CSS.escape(key) + '"]');
        if (!meter) return;
        meter.classList.toggle("flipped");
        const isFlipped = meter.classList.contains("flipped");
        meter.querySelectorAll(".flip-toggle").forEach((b) => b.setAttribute("aria-pressed", String(isFlipped)));
        // Persist so the next auto-refresh paint keeps the same face up.
        const prev = vscode.getState() || {};
        const map = { ...(prev.flipped || {}) };
        const path = uid + "::" + key;
        if (isFlipped) map[path] = true; else delete map[path];
        vscode.setState({ ...prev, flipped: map });
      });
    });

    const power = document.getElementById("power");
    // §89: every click answers at once in the page: the button or row shows it
    // is working until the extension redraws with the result (or the reason).
    const working = (el, text) => { if (!el) return; el.disabled = true; if (text) el.textContent = text; };
    const rowBusy = (input) => { const row = input.closest ? input.closest(".acct") : null; if (row) row.classList.add("busy"); };
    if (power) power.addEventListener("click", () => { working(power, power.classList.contains("on") ? "Turning off\u2026" : "Starting\u2026"); vscode.postMessage({ type: "toggle" }); });
    const retry = document.getElementById("retry");
    if (retry) retry.addEventListener("click", () => { working(retry, "Starting\u2026"); vscode.postMessage({ type: "retry" }); });
    const signin = document.getElementById("signin");
    if (signin) signin.addEventListener("click", () => vscode.postMessage({ type: "login" }));
    document.querySelectorAll("input[name=account]").forEach((i) => i.addEventListener("change", () => { rowBusy(i); vscode.postMessage({ type: "use", id: i.value }); }));
    document.querySelectorAll("input[name=go-account]").forEach((i) => i.addEventListener("change", () => { rowBusy(i); vscode.postMessage({ type: "go-use", id: i.value }); }));
    // §89: Remove asks twice; the first click arms the button for four seconds.
    document.querySelectorAll("button[data-forget]").forEach((b) => b.addEventListener("click", () => {
      if (b.dataset.armed === "1") { working(b, "Removing\u2026"); vscode.postMessage({ type: b.dataset.kind === "go" ? "go-forget" : "forget", id: b.dataset.forget }); return; }
      b.dataset.armed = "1"; b.classList.add("armed"); b.textContent = "Click again to remove";
      setTimeout(() => { b.dataset.armed = ""; b.classList.remove("armed"); b.textContent = "Remove"; }, 4000);
    }));
    document.querySelectorAll("input[data-enabled]").forEach((i) => i.addEventListener("change", () => vscode.postMessage({ type: "enabled", kind: i.dataset.kind, id: i.dataset.enabled, enabled: i.checked })));
    document.querySelectorAll("input[name^=route-]").forEach((i) => i.addEventListener("change", () => vscode.postMessage({ type: "routing", kind: i.name.slice(6), mode: i.value })));
    document.querySelectorAll("button[data-rank]").forEach((b) => b.addEventListener("click", () => vscode.postMessage({ type: "rank", kind: b.dataset.kind, id: b.dataset.id, direction: b.dataset.rank })));
    const goSave = document.getElementById("go-save");
    // Owner 2026-12-14: "it just swallows that information and it disappears".
    // The button now says it is working, the key leaves the input at once (it
    // is never re-rendered), and the extension paints the outcome in the page.
    if (goSave) goSave.addEventListener("click", () => {
      const keyEl = document.getElementById("go-key");
      if (!keyEl.value.trim()) { keyEl.focus(); keyEl.placeholder = "Paste the key first"; return; }
      working(goSave, "Adding\u2026");
      vscode.postMessage({ type: "go-add", label: document.getElementById("go-label").value, key: keyEl.value });
      keyEl.value = "";
    });
    // §84: the key input is cleared as soon as it is sent; the panel never
    // re-renders a secret (the server only ever holds the last four characters).
    const claudeApiSave = document.getElementById("claude-api-save");
    if (claudeApiSave) claudeApiSave.addEventListener("click", () => {
      const keyEl = document.getElementById("claude-api-key");
      vscode.postMessage({ type: "claude-api-add", label: document.getElementById("claude-api-label").value, key: keyEl.value });
      keyEl.value = "";
    });
    // §86: pull Anthropic's current model list and update the picker. The button
    // sits inside <summary>; the click must not also toggle the <details>.
    const modelsRefresh = document.getElementById("claude-models-refresh");
    if (modelsRefresh) modelsRefresh.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      modelsRefresh.disabled = true; modelsRefresh.textContent = "Refreshing\u2026";
      vscode.postMessage({ type: "claude-models-refresh" });
    });
    const freebuffRefresh = document.getElementById("freebuff-refresh");
    if (freebuffRefresh) freebuffRefresh.addEventListener("click", () => {
      freebuffRefresh.disabled = true;
      freebuffRefresh.textContent = "Refreshing\u2026";
      vscode.postMessage({ type: "freebuff-refresh" });
    });
  </script>
</body>
</html>`;
}

async function applyMessage(message, deps) {
  if (!message || typeof message.type !== "string") return;
  if (message.type === "toggle") return deps.toggle();
  // §89: "Start again" on the status card (Flash is on but not running)
  if (message.type === "retry") return deps.retry ? deps.retry() : deps.toggle();
  if (message.type === "use") return deps.postControl("/control/use", { id: message.id });
  if (message.type === "login") {
    await deps.postControl("/control/login", {});
    if (deps.watchLogin) await deps.watchLogin();
    return;
  }
  if (message.type === "forget") return deps.postControl("/control/forget", { id: message.id });
  if (message.type === "go-forget") return deps.postControl("/control/go-forget", { id: message.id });
  if (message.type === "go-key" || message.type === "go-add") {
    if (!message.key) throw new Error("Paste the OpenCode key first.");
    // No restart. The provider host turns a saved key into a DeepSeek row by
    // itself (go-accounts changed() -> go-model-rows syncGoRows), and restarting
    // it is what made the page lose its own server mid-click: the panel went to
    // "Flash controls are not running" and the new row never painted (owner,
    // 2026-12-14: "it just swallows that information"). The add is complete
    // when /control lists the row, which the caller checks.
    return deps.postControl(message.type === "go-add" ? "/control/go-add" : "/control/go-key", { label: message.label, key: message.key });
  }
  // §84: a Claude API key is read from disk by the transport on the next
  // request, so adding one needs no slot restart (unlike a Go key, whose
  // shared login file a running worker has already read).
  if (message.type === "claude-api-add") {
    if (!message.key) return;
    return deps.postControl("/control/claude-api-add", { label: message.label, key: message.key });
  }
  if (message.type === "go-use") return deps.postControl("/control/go-use", { id: message.id });
  // §86: refresh the Claude model list from Anthropic (claude-models.mjs)
  if (message.type === "claude-models-refresh") return deps.postControl("/control/claude-models/refresh", {});
  if (message.type === "freebuff-refresh") return deps.postControl("/control/freebuff/refresh", {});
  if (message.type === "routing") return deps.postControl("/control/routing", { kind: message.kind, mode: message.mode });
  if (message.type === "enabled") return deps.postControl("/control/enabled", { kind: message.kind, id: message.id, enabled: message.enabled });
  if (message.type === "rank") return deps.postControl("/control/rank", { kind: message.kind, id: message.id, direction: message.direction });
}

function ensureOutcome(code, result) {
  const state = String(result?.state || "");
  if (code === 75 || state === "busy") return "busy";
  if (state === "off") return "off";
  if (code === 0 && (state === "healthy" || state === "started")) return "ready";
  return "error";
}

module.exports = { getControl, postControl, panelHtml, escapeHtml, applyMessage, ensureOutcome, skillCapStatus, skillCapLine, cursorPatchRecord, cursorPatchLines, supervisorStatus, supervisorLine };
