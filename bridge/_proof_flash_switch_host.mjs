/**
 * @proof-kind offline
 *
 * The Flash switch, run against a fake extension host.
 *
 * What this proves, in the order the owner meets it:
 *   1. The pill says Flash or Flash off, and one tooltip.
 *   2. Opening a window queues `ensure`. A click on off while ensure is still
 *      running makes off wait, and no ensure starts after the flag is gone.
 *   3. A second click is not swallowed by the first (the old `switching`
 *      return 0), and the last click wins.
 *   4. A script that never exits is answered after the deadline, so the
 *      switch still works afterwards.
 *   5. Two refreshes that finish out of order paint the newer answer last.
 *   6. A refresh still in flight when the panel closes never paints the panel
 *      that replaced it.
 *   7. A control server that says nothing, is not running, or answers
 *      something that is not JSON gives a sentence, not a hang or
 *      "Unexpected token".
 *   8. Add key does not restart the slot the owner's reply is running on.
 *
 * No real PowerShell, no port, no window. Nothing here can start or stop the
 * engine: `spawn`, `net`, and `fetch` are fakes owned by this file.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FLASH_RUN_TIMEOUT_MS = "400";
process.env.FLASH_CONTROL_TIMEOUT_MS = "300";
// §69f: default to a large auto-refresh so tests 5-6 (out-of-order paint)
// are not disturbed. Test 9 bumps this down for its own panel.
process.env.FLASH_PANEL_REFRESH_MS = "10000";
// §69h: the status-bar usage poll is on its own cadence. Leave it long by
// default too so earlier tests do not get spurious control fetches; test 11
// calls `refreshUsage()` directly instead of waiting on the timer.
process.env.FLASH_STATUS_REFRESH_MS = "60000";

const require = createRequire(import.meta.url);
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// --- fake bridge folder ---------------------------------------------------
const bridgeDir = mkdtempSync(join(tmpdir(), "flash-switch-host-"));
writeFileSync(join(bridgeDir, "flash.ps1"), "# stub; never started by this file\n");
const flag = join(bridgeDir, "flash.on");
const setOn = (on) => {
  if (on) {
    if (!existsSync(flag)) writeFileSync(flag, "");
    return;
  }
  if (existsSync(flag)) rmSync(flag);
};

// --- fake spawn -----------------------------------------------------------
const spawned = [];
const actions = () => spawned.map((child) => child.action);
const DOCTOR = join(bridgeDir, "flash-doctor.mjs");
writeFileSync(DOCTOR, "// stub; never started by this file\n");
let doctorRuns = 0;
function fakeSpawn(command, args) {
  const child = new EventEmitter();
  if (args.includes(DOCTOR)) {
    doctorRuns += 1;
    child.stdout = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit("data", JSON.stringify({ findings: [{ ok: false, says: "The provider host is not answering", fix: "Press Start again" }] }));
      child.emit("exit", 0);
    });
    return child;
  }
  child.command = command;
  child.action = args[args.length - 1];
  child.killed = false;
  child.kill = () => { child.killed = true; };
  spawned.push(child);
  return child;
}
const fakeChildProcess = { spawn: fakeSpawn };

// --- fake net (no engine is listening in this check) ----------------------
const fakeNet = {
  connect() {
    const socket = new EventEmitter();
    socket.destroy = () => { socket.destroyed = true; };
    socket.setTimeout = () => {};
    setImmediate(() => socket.emit("error", new Error("refused")));
    return socket;
  },
};

// --- fake vscode ----------------------------------------------------------
const warnings = [];
const commands = new Map();
const panels = [];
let statusItem = null;

function makePanel() {
  const disposeHandlers = [];
  const messageHandlers = [];
  const viewStateHandlers = [];
  const htmls = [];
  const state = { html: "" };
  const panel = {
    visible: true,
    webview: {
      onDidReceiveMessage(fn) {
        messageHandlers.push(fn);
        return { dispose() {} };
      },
    },
    onDidDispose(fn) {
      disposeHandlers.push(fn);
      return { dispose() {} };
    },
    // §69f: openPanel re-polls when the user flips back to the tab. The fake
    // records the handler so the test can simulate hide / show.
    onDidChangeViewState(fn) {
      viewStateHandlers.push(fn);
      return { dispose() {} };
    },
    setVisible(v) {
      this.visible = v;
      for (const fn of viewStateHandlers) fn({ webviewPanel: this });
    },
    reveal() {},
    dispose() {
      for (const fn of disposeHandlers) fn();
    },
    async post(message) {
      await Promise.all(messageHandlers.map((fn) => fn(message)));
    },
    htmls,
  };
  Object.defineProperty(panel.webview, "html", {
    get: () => state.html,
    set: (value) => {
      state.html = value;
      htmls.push(value);
    },
  });
  return panel;
}

const fakeVscode = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  ViewColumn: { Active: -1 },
  ThemeColor: class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  },
  // §69h: the pill hover uses a MarkdownString tooltip. The fake records
  // every append so the proof can assert content without a real webview.
  MarkdownString: class MarkdownString {
    constructor(value, supportThemeIcons) {
      this.value = value ?? "";
      this.supportThemeIcons = !!supportThemeIcons;
      this.isTrusted = false;
    }
    appendMarkdown(s) { this.value += String(s); return this; }
    appendCodeblock(s, lang) { this.value += `\n\`\`\`${lang || ""}\n${s}\n\`\`\`\n`; return this; }
    appendText(s) { this.value += String(s); return this; }
  },
  workspace: {
    getConfiguration: () => ({
      get: (key) => (key === "bridge" ? bridgeDir : ""),
    }),
  },
  window: {
    createStatusBarItem() {
      statusItem = {
        text: "",
        tooltip: "",
        backgroundColor: undefined,
        shown: 0,
        show() {
          this.shown += 1;
        },
      };
      return statusItem;
    },
    showWarningMessage(text) {
      warnings.push(text);
    },
    createWebviewPanel() {
      const panel = makePanel();
      panels.push(panel);
      return panel;
    },
  },
  commands: {
    registerCommand(name, fn) {
      commands.set(name, fn);
      return { dispose() {} };
    },
  },
};

// --- fake fetch -----------------------------------------------------------
const controlLog = [];
let controlPlan = () => ({ body: controlDoc("LIVE") });

function controlDoc(label) {
  return {
    active: "a1",
    accounts: [{ id: "a1", label, plan: "Free", usage: { fiveHour: 9, week: 3 }, enabled: true }],
    go: [],
    routing: { claude: "order", go: "order" },
    login: { phase: "idle", detail: "" },
  };
}

function response({ ok = true, status = 200, body = {} }) {
  return {
    ok,
    status,
    json: async () => {
      if (body === "not-json") throw new SyntaxError("Unexpected token < in JSON");
      return body;
    },
  };
}

function hang(init) {
  return new Promise((resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
      return;
    }
    signal.addEventListener("abort", () => {
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
    });
  });
}

globalThis.fetch = async (url, init) => {
  const target = String(url);
  if (target.includes(":8766/health")) {
    return response({ body: { model: "deepseek-v4.1-flash" } });
  }
  if (target.includes(":8771")) {
    const method = init?.method || "GET";
    // §69o — startOpenPollLoop long-polls /control/open-wait indefinitely
    // in activate(). In prod the server holds this up to 25 s. In the
    // test we hang by default so the loop doesn't spin on {open:undefined}
    // and race the test's assertion ordering. Tests that want to signal
    // "open" set controlPlan to return { body: { open: true } } themselves.
    if (target.includes("/control/open-wait")) {
      const plan = controlPlan(target, init);
      if (plan && plan.openWaitResolve) return response({ body: plan.openWaitResolve });
      return hang(init);
    }
    controlLog.push(method);
    const plan = controlPlan(target, init);
    if (plan.never) return hang(init);
    if (plan.reject) throw plan.reject;
    if (plan.after) await tick(plan.after);
    return response(plan);
  }
  throw new TypeError("fetch failed");
};

// --- load the extension with the fake host -------------------------------
const load = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === "vscode") return fakeVscode;
  if (request === "child_process") return fakeChildProcess;
  if (request === "net") return fakeNet;
  return load.call(this, request, parent, isMain);
};
let extension;
let control;
try {
  extension = require("./flash-switch/extension.js");
  control = require("./flash-switch/control.js");
} finally {
  Module._load = load;
}

const results = {};
const command = (name) => commands.get(name);

// 1. the pill -------------------------------------------------------------
setOn(true);
// §69p: the real extension persists the last-good control payload to
// context.globalState so a fresh Cursor open paints the panel from cache
// in the same frame — no red banner during engine spin-up. The fake
// provides a get/update pair; the extension's try/catch defensively
// tolerates the field being absent, but giving it to the shim lets us
// drive the "cache populated vs empty" cases in test 10.
const persisted = new Map();
const context = {
  subscriptions: [],
  globalState: {
    get(key) { return persisted.get(key); },
    update(key, value) { persisted.set(key, value); return Promise.resolve(); },
  },
};
extension.activate(context);
assert.equal(statusItem.text, "$(zap) Flash");
// §69h: tooltip became a MarkdownString with the Claude-style usage layout.
// Before any usage fetch resolves, it falls back to "no enabled accounts".
assert.ok(statusItem.tooltip && typeof statusItem.tooltip === "object", "tooltip is a MarkdownString");
assert.match(statusItem.tooltip.value, /Flash — Usage/);
assert.equal(statusItem.backgroundColor.id, "statusBarItem.warningBackground");
results.pill = statusItem.text;

// 2. ensure on startup, then a click on off -------------------------------
await tick(60);
assert.deepEqual(actions(), ["ensure"], "opening the window starts one ensure");
const offClick = command("flash.toggle")();
await tick(40);
assert.equal(existsSync(flag), false, "the off click clears the flag at once");
assert.deepEqual(actions(), ["ensure"], "off waits for the ensure that is already running");
spawned[0].emit("exit", 0);
await tick(40);
assert.deepEqual(actions(), ["ensure", "off"], "off runs after ensure, and no ensure runs behind it");
spawned[1].emit("exit", 0);
await offClick;
assert.deepEqual(actions(), ["ensure", "off"], "no second ensure started after the flag was removed");
assert.equal(statusItem.text, "$(zap) Flash off");
results.ensureThenOff = actions().join(",");

// 3. a second click is not swallowed --------------------------------------
setOn(false);
const onClick = command("flash.toggle")();
await tick(40);
assert.equal(actions().at(-1), "on");
assert.equal(existsSync(flag), true);
const offAgain = command("flash.toggle")();
assert.equal(existsSync(flag), false, "the second click takes effect immediately, not after the first run");
spawned.at(-1).emit("exit", 0);
await tick(40);
assert.equal(actions().at(-1), "off", "the off click ran after the on run it interrupted");
spawned.at(-1).emit("exit", 0);
await Promise.all([onClick, offAgain]);
assert.equal(existsSync(flag), false);
results.lastClickWins = actions().slice(-2).join(",");

// 4. a script that never exits still answers ------------------------------
setOn(false);
const checksBefore = doctorRuns;
const warningsBefore = warnings.length;
const hung = command("flash.toggle")();
await tick(40);
const hungRun = spawned.at(-1);
assert.equal(hungRun.action, "on");
await tick(500);
assert.equal(hungRun.killed, true, "the hung script is stopped at the deadline");
const hungCode = await hung;
assert.equal(hungCode, 1);
// §89: a start that failed does NOT turn the switch off (deleting flash.on
// here is what made Flash "turn itself off" and took the chat engine down).
// The extension asks the script what is up (`status`), keeps the owner's
// switch, and says what is not running, on the pill and in a warning.
assert.equal(actions().at(-1), "status", "after a failed start the script is asked for the state");
await tick();
assert.equal(doctorRuns - checksBefore, 1, "a failed start runs Flash's own checks");
assert.deepEqual(warnings.slice(warningsBefore), ["Flash is not ready: The provider host is not answering. Press Start again"], "the owner is told it is not running and why");
assert.ok(!warnings.includes("Flash did not switch."), "the old reason-less toast is gone");
assert.equal(existsSync(flag), true, "a failed start leaves the switch where the owner put it");
assert.match(statusItem.text, /Flash not running/, "the pill says Flash is not running");
const afterHang = command("flash.toggle")();
await tick(40);
assert.equal(actions().at(-1), "off", "the switch answers the next click");
spawned.at(-1).emit("exit", 0);
await afterHang;
assert.equal(existsSync(flag), false);
results.hungRunAnswered = true;

// 5. two refreshes, the older answer must not paint -----------------------
let labelSeq = 0;
let slowNextGet = false;
controlPlan = (target, init) => {
  if (init?.method === "POST") return { body: {} };
  labelSeq += 1;
  const label = `M${labelSeq}`;
  return { body: controlDoc(label), after: slowNextGet ? 120 : 0 };
};

setOn(true);
await command("flash.controls")();
const panel = panels[0];
assert.ok(panel.htmls.length >= 1);
// §67e: the panel paint carries the skill-patch status line.
assert.ok(panel.htmls.at(-1).includes("Skill patch:"), "panel shows the skill patch line");
results.skillPatchLine = /Skill patch: [^<]*/.exec(panel.htmls.at(-1))?.[0];

slowNextGet = true;
const slowMessage = panel.post({ type: "routing", kind: "claude", mode: "off" });
await tick(10);
slowNextGet = false;
await panel.post({ type: "routing", kind: "go", mode: "smart" });
const newest = `M${labelSeq}`;
await tick(200);
await slowMessage;
assert.equal(panel.htmls.at(-1).includes(newest), true, "the newest answer painted last");
assert.equal(panel.htmls.at(-1).includes("M4"), true, `last paint was ${newest}`);
results.outOfOrderPaint = newest;

// 6. a refresh that outlives its panel must not paint the next one --------
let staleLabel = "";
let capture = false;
controlPlan = (target, init) => {
  if (init?.method === "POST") return { body: {} };
  labelSeq += 1;
  const label = `D${labelSeq}`;
  if (capture) {
    staleLabel = label;
    capture = false;
    return { body: controlDoc(label), after: 150 };
  }
  return { body: controlDoc(label) };
};

capture = true;
const staleMessage = panel.post({ type: "routing", kind: "claude", mode: "smart" });
await tick(40);
assert.ok(staleLabel, "the slow answer is in flight");
panel.dispose();
await command("flash.controls")();
await tick(250);
await staleMessage;
assert.equal(panels.length, 2, "the panel was reopened");
assert.equal(panels[1].htmls.some((html) => html.includes(staleLabel)), false, "the closed panel's answer never painted the new panel");
assert.ok(panels[1].htmls.length >= 1);
results.staleAfterDispose = staleLabel;

// 7. control errors are sentences ----------------------------------------
controlPlan = () => ({ never: true });
const startedAt = Date.now();
await assert.rejects(control.getControl(), /did not answer/);
const waited = Date.now() - startedAt;
assert.ok(waited >= 250 && waited < 2000, `deadline was ${waited}ms`);

controlPlan = () => ({ reject: new TypeError("fetch failed") });
await assert.rejects(control.getControl(), /not running/);

controlPlan = () => ({ body: "not-json" });
await assert.rejects(control.getControl(), /without a readable reply/);

controlPlan = () => ({ ok: false, status: 400, body: { error: "Paste the OpenCode Go key." } });
await assert.rejects(control.getControl(), /Paste the OpenCode Go key/);
await assert.rejects(control.postControl("/control/go-add", {}), /Paste the OpenCode Go key/);

controlPlan = () => ({ ok: false, status: 500, body: "not-json" });
await assert.rejects(control.postControl("/control/go-add", {}), /Flash control failed \(500\)/);
results.controlErrors = ["did not answer", "not running", "without a readable reply", "500"];

// 8. Add key: saved through the control server, and NO host restart -------
// Owner 2026-12-14: "it just swallows that information and it disappears".
// The restart killed the page's own control server mid-click, so the panel
// painted "Flash controls are not running" and never showed the new row. The
// provider host derives the DeepSeek row from the saved key by itself.
let restarts = 0;
const sent = [];
const deps = {
  postControl: async (p, body) => { sent.push({ p, body }); return {}; },
  restartSlot: async () => { restarts += 1; },
};
await control.applyMessage({ type: "go-add", label: "OpenCode", key: "a-key-of-enough-length" }, deps);
await control.applyMessage({ type: "go-key", key: "a-key-of-enough-length" }, deps);
assert.equal(restarts, 0, "adding a key must not restart the host the page is talking to");
assert.deepEqual(sent.map((s) => s.p), ["/control/go-add", "/control/go-key"]);
await assert.rejects(control.applyMessage({ type: "go-add", label: "x", key: "" }, deps), /Paste the OpenCode key/);
assert.equal(sent.length, 2, "an empty key is refused before anything is sent");
await control.applyMessage({ type: "go-forget", id: "go2" }, deps);
assert.deepEqual(sent.at(-1), { p: "/control/go-forget", body: { id: "go2" } });
results.addKeyRestarts = restarts;

// a payload that is not a list must not take the panel down
const odd = control.panelHtml({ on: true, control: { accounts: {}, go: 3 }, error: "", nonce: "n" });
assert.match(odd, /Turn Flash off/);
assert.match(odd, /Claude accounts/);
results.malformedPayload = "renders";

// 9. §69f auto-refresh: the open panel re-polls `/control?fresh=1` --------
// Rebuild the control plan to serve a plain GET with a label so we can
// count distinct refreshes.
controlPlan = (target, init) => {
  if (init?.method === "POST") return { body: {} };
  labelSeq += 1;
  return { body: controlDoc(`R${labelSeq}`), _url: target };
};
// Crank the auto-refresh down. openPanel reads the env on startPolling(),
// so this takes effect on the NEXT panel opened. Dispose the panel left
// open by tests 5-6 first (its own timer was set to 10 s and would not
// fire within this check).
if (panels.at(-1)) panels.at(-1).dispose();
process.env.FLASH_PANEL_REFRESH_MS = "80";
// Open a fresh panel. Remember how many GETs happen during the initial
// paint so we can compare to what the timer produces.
const before = controlLog.length;
setOn(true);
await command("flash.controls")();
// Opening does one normal GET + one `?fresh=1` priming GET.
await tick(30);
const afterOpen = controlLog.length;
assert.ok(afterOpen - before >= 1, "open panel fires an initial /control fetch");

// Wait long enough for ~3 timer ticks at REFRESH_MS=80.
const live = panels.at(-1);
const openCount = controlLog.length;
await tick(260);
const ticksSeen = controlLog.length - openCount;
assert.ok(ticksSeen >= 2, `auto-refresh fired ${ticksSeen} times in 260 ms (expected ≥2)`);
// Grab the last few fetch URLs to prove they used ?fresh=1. Our fake fetch
// only records method strings; patch `fetch` to also log the URL for this
// block by calling getControl directly via the panel-driven path: inspect
// the control-fetch wrapper by snooping one more cycle.
let sawFreshUrl = false;
const freshSniff = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/control?fresh=1")) sawFreshUrl = true;
  return freshSniff(url, init);
};
await tick(200);
globalThis.fetch = freshSniff;
assert.ok(sawFreshUrl, "auto-refresh requests the uncached /control?fresh=1 path");

// Hiding the panel (user switched tabs) must pause the polling so it is not
// hitting Claude for data nobody is looking at.
const pausedBaseline = controlLog.length;
live.setVisible(false);
await tick(240);
const pausedDelta = controlLog.length - pausedBaseline;
assert.equal(pausedDelta, 0, `hidden panel did not fetch (got ${pausedDelta})`);
// Un-hiding fires one immediate fresh refresh and resumes the timer.
live.setVisible(true);
await tick(40);
const resumedDelta = controlLog.length - pausedBaseline;
assert.ok(resumedDelta >= 1, "showing the panel again fires a fresh refresh");

// Closing the panel must stop the poll — no fetch happens after dispose.
const closeBaseline = controlLog.length;
live.dispose();
await tick(260);
const closedDelta = controlLog.length - closeBaseline;
assert.equal(closedDelta, 0, `closed panel did not fetch (got ${closedDelta})`);
results.autoRefresh = { initial: afterOpen - before, ticks: ticksSeen, freshUrl: sawFreshUrl, pausedWhenHidden: pausedDelta === 0, stoppedAfterDispose: closedDelta === 0 };

// 10. §69g boot-time race, §69p stale-cache swap-in
// -----------------------------------------------------------------------
// Two sub-cases, both triggered when the control server is down at the
// moment `flash.controls` is invoked:
//
//   (a) COLD cache — no `lastGoodControl` yet (fresh install, or Cursor
//       boot before the pill's background poll has succeeded once). The
//       red banner is the only honest thing to show. The boot-retry loop
//       swaps it for live data once the server answers.
//
//   (b) WARM cache — any subsequent open after at least one successful
//       fetch. §69p 2026-11-06 — owner: *"the flash controls page
//       randomly 'disconnects' and shows a red error, I don't like
//       that"*. We paint the last-good snapshot silently, no banner,
//       and still keep retrying so the stale number is replaced the
//       moment the server answers.
process.env.FLASH_PANEL_BOOT_RETRY_MS = "20";
process.env.FLASH_PANEL_BOOT_RETRIES = "40";

// --- (a) cold cache ---------------------------------------------------
// `cacheControl` has been called by earlier successful refreshes in this
// proof run — wipe it to simulate a truly fresh install. Both the
// in-memory variable and the persisted globalState entry have to go.
persisted.clear();
// Flip to the down-server plan FIRST, then reactivate. activate() fires
// a refreshUsage() that touches /control; if we reactivate before
// controlPlan is "down", the initial fetch succeeds and re-seeds the
// cache from the previous test's healthy controlPlan — defeating the
// point of the cold-cache case.
let serverUp = false;
controlPlan = (target, init) => {
  if (init?.method === "POST") return { body: {} };
  if (!serverUp) return { reject: Object.assign(new Error("fetch failed ECONNREFUSED 127.0.0.1:8771"), { name: "TypeError" }) };
  labelSeq += 1;
  return { body: controlDoc(`BOOT${labelSeq}`) };
};
// The in-memory `lastGoodControl` is activate-scoped; the only way to
// reset it from outside is to reactivate. Dispose the current statusbar
// item + queued subscriptions and re-run activate. With controlPlan
// already serving ECONNREFUSED, the activation's refreshUsage() leaves
// lastGoodControl null.
for (const sub of context.subscriptions.splice(0)) {
  try { sub.dispose?.(); } catch { /* best effort */ }
}
statusItem = null;
commands.clear();
extension.activate(context);
// Give the activation's async refreshUsage a tick to settle — otherwise
// it can race the panel-open fetch and arrive after cacheControl should
// still be empty.
await tick(30);
setOn(true);
await command("flash.controls")();
await tick(30);
const bootPanel = panels.at(-1);
// Red banner painted on first try while server is down AND cache is cold.
assert.match(bootPanel.htmls.at(-1), /not running|not reachable/,
  "§69g cold cache: red banner painted when no snapshot exists");
// Bring the server up partway through the retry loop.
await tick(120);
serverUp = true;
// Wait for a retry tick to land (retry cadence is 20 ms).
await tick(120);
const bootHtml = bootPanel.htmls.at(-1);
// §89: judged on the page's visible text (the status card), not on the whole
// document: the script and CSS are not what the owner reads.
const visible = (html) => String(html).replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
assert.doesNotMatch(visible(bootHtml), /not running|not reachable|not answering/,
  `§69g cold cache: boot-retry replaces banner with live data; page says: ${visible(bootHtml).slice(0, 160)}`);
assert.match(bootHtml, /BOOT/, "§69g cold cache: live data labelled BOOT");
bootPanel.dispose();

// --- (b) warm cache ---------------------------------------------------
// Server went down AFTER we had fresh data. Reopen the panel while the
// server is still down. Expected: no banner, the last-good BOOT payload
// paints immediately, and when the server comes back up again the retry
// loop swaps in the newer numbers without ever flashing red.
serverUp = false;
// Snapshot the html count so we can later look at only the htmls that
// came after the server was brought back up and count a real swap-in.
const htmlsBeforeWarm = [];
await command("flash.controls")();
await tick(30);
const warmPanel = panels.at(-1);
const warmFirstHtml = warmPanel.htmls.at(-1);
assert.doesNotMatch(warmFirstHtml, /not running|not reachable/,
  "§69p warm cache: no red banner when the last-good snapshot can carry the panel");
// The warm snapshot should be the most recent successful payload — the
// last BOOTn label cacheControl saved in cold-cache test (a).
assert.match(warmFirstHtml, /BOOT/,
  "§69p warm cache: stale-but-real snapshot paints immediately");
const warmStaleHtmlCount = warmPanel.htmls.length;
// Now serve fresh data on the retry tick and verify the panel swaps in
// the newer BOOT payload (labelSeq bumps inside controlPlan so the
// bytes will differ even though the label still starts with BOOT).
serverUp = true;
await tick(200);
assert.ok(warmPanel.htmls.length > warmStaleHtmlCount,
  "§69p warm cache: panel repaints on the retry tick after server comes back");
const warmFreshHtml = warmPanel.htmls.at(-1);
assert.notEqual(warmFreshHtml, warmFirstHtml,
  "§69p warm cache: fresh html differs from the stale paint");
assert.match(warmFreshHtml, /BOOT/,
  "§69p warm cache: fresh payload is live BOOT data");
assert.doesNotMatch(warmFreshHtml, /not running|not reachable/,
  "§69p warm cache: never painted the red banner during the swap");
// And across the whole paint history for this warm open, red banner
// never appeared — the owner's "randomly disconnects and shows red" is
// gone whenever cache exists.
for (let i = warmStaleHtmlCount - 1; i < warmPanel.htmls.length; i += 1) {
  assert.doesNotMatch(warmPanel.htmls[i], /not running|not reachable/,
    `§69p warm cache: paint #${i} did not flash the red banner`);
}
warmPanel.dispose();

results.bootRetry = {
  coldCacheShowsBanner: true,
  recoveredWithoutWaitingForPoll: true,
  warmCacheHidesBanner: true,
  warmCacheSwapsInFreshData: true,
};

// 11. §69h glanceable pill: status bar shows live numbers + Claude-style
// MarkdownString tooltip. The owner should never need to Ctrl+Shift+P just
// to read usage. Drive refreshUsage() directly with a plan that returns
// two accounts and assert the pill text, color, and tooltip content.
const internals = extension._statusInternals;
controlPlan = (target, init) => {
  if (init?.method === "POST") return { body: {} };
  return {
    body: {
      active: "a1",
      accounts: [
        {
          id: "a1",
          label: "Blooup",
          plan: "max 5x",
          enabled: true,
          usage: {
            fiveHour: 12,
            week: 96,
            fiveHourResetsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
            weekResetsAt: new Date(Date.now() + 26 * 3600_000).toISOString(),
          },
        },
        {
          id: "g1",
          label: "OpenCode",
          enabled: true,
          usage: { rolling: 1, week: 16, month: 46 },
        },
      ],
      go: [],
      routing: { claude: "order", go: "order" },
      login: { phase: "idle", detail: "" },
    },
  };
};
setOn(true);
await internals.refreshUsage();
assert.equal(internals.statusText(), "$(zap) 12% · 96%w", `pill text was "${internals.statusText()}"`);
// 96% worst → red background.
assert.equal(internals.statusBackground()?.id, "statusBarItem.errorBackground");
const md = internals.buildTooltip();
assert.ok(md.isTrusted, "tooltip is a trusted MarkdownString");
assert.ok(md.supportThemeIcons, "tooltip renders theme icons");
assert.match(md.value, /Flash — Usage/);
assert.match(md.value, /\*\*Blooup\*\* · max 5x/);
assert.match(md.value, /\*\*OpenCode\*\*/);
assert.match(md.value, /Current session/);
assert.match(md.value, /This week/);
assert.match(md.value, /This month/);
// Bars use █ / ░ unicode blocks sized to 20 wide; 96% = 19 filled.
assert.match(md.value, /█{19}░ {1,} ?96%/);
// 12% session → 2 filled.
assert.match(md.value, /█{2}░{18} {1,} ?12%/);
// Active account carries the filled-circle theme icon.
assert.match(md.value, /\*\*Blooup\*\*[^\n]*\$\(circle-filled\)/);
// Worst-case drop to 50% → amber not red.
controlPlan = (target, init) => init?.method === "POST"
  ? { body: {} }
  : { body: { active: "a1", accounts: [{ id: "a1", label: "X", enabled: true, usage: { fiveHour: 50, week: 40 } }], go: [], routing: { claude: "order", go: "order" }, login: { phase: "idle" } } };
await internals.refreshUsage();
assert.equal(internals.statusBackground()?.id, "statusBarItem.warningBackground");
// Flash off → pill reverts to "Flash off" and no background.
setOn(false);
await internals.refreshUsage();
assert.equal(internals.statusText(), "$(zap) Flash off");
assert.equal(internals.statusBackground(), undefined);
results.glance = {
  pillShowsNumbers: true,
  tooltipIsClaudeStyle: true,
  colorScalesWithWorst: true,
  offClearsNumbers: true,
};

// 12. §69n hot-provider switch — the renderer-side IIFE POSTs the active
// provider to /control/hot, the pill reads it back and swaps its numbers.
// Owner, 2026-11-06 06:43: *"if i change a model that's opencode for example,
// it will hot update to that provider limits and same with the flash
// extension for it's 1-liner but on hover, it should show both in its
// ascii thing"*. This test drives refreshUsage() with `hot: "go"` and
// asserts the 1-liner flips, the tooltip renders BOTH Claude + OpenCode
// ASCII bars, and the OpenCode section leads because it is hot.
setOn(true);
const CLAUDE = {
  id: "a1",
  label: "Blooup",
  plan: "max 5x",
  enabled: true,
  usage: {
    fiveHour: 12,
    week: 96,
    fiveHourResetsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    weekResetsAt: new Date(Date.now() + 26 * 3600_000).toISOString(),
  },
};
const GO1 = {
  id: "go1",
  label: "OpenCode",
  enabled: true,
  selected: true,
  usage: {
    fiveHour: 1,
    week: 17,
    month: 46,
    fiveHourResetsAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
    weekResetsAt: new Date(Date.now() + 60 * 3600_000).toISOString(),
  },
};
controlPlan = (target, init) => init?.method === "POST"
  ? { body: {} }
  : {
    body: {
      active: "a1",
      accounts: [CLAUDE],
      go: [GO1],
      hot: "go",
      routing: { claude: "order", go: "order" },
      login: { phase: "idle" },
    },
  };
await internals.refreshUsage();
// 1-liner follows hot=go → OpenCode numbers + "oc" tag so the owner's
// glance knows which provider the number refers to.
assert.equal(internals.statusText(), "$(zap) oc 1% · 17%w",
  `§69n pill oc text was "${internals.statusText()}"`);
const md2 = internals.buildTooltip();
assert.match(md2.value, /#### OpenCode \$\(circle-filled\)/,
  "§69n hot=go → OpenCode section carries the hot marker");
assert.match(md2.value, /#### Claude(?!\s*\$\(circle-filled\))/,
  "§69n hot=go → Claude section is present but NOT marked hot");
// OpenCode section leads (hot provider first).
const ocIdx = md2.value.indexOf("#### OpenCode");
const clIdx = md2.value.indexOf("#### Claude");
assert.ok(ocIdx >= 0 && clIdx >= 0 && ocIdx < clIdx,
  "§69n hot=go → OpenCode section ordered before Claude section");
// Both ASCII bar blocks are present — one per provider.
assert.match(md2.value, /\*\*Blooup\*\*/, "Claude account still rendered");
assert.match(md2.value, /\*\*OpenCode\*\*/, "OpenCode account rendered");
// OpenCode week% is 17 → 3 filled blocks of 20.
assert.match(md2.value, /█{3}░{17} {1,} ?17%/,
  "§69n: OpenCode week bar rendered at 17%");

// Flip hot back to claude: pill reverts to Claude numbers, no "oc" tag,
// Claude section leads.
controlPlan = (target, init) => init?.method === "POST"
  ? { body: {} }
  : {
    body: {
      active: "a1",
      accounts: [CLAUDE],
      go: [GO1],
      hot: "claude",
      routing: { claude: "order", go: "order" },
      login: { phase: "idle" },
    },
  };
await internals.refreshUsage();
assert.equal(internals.statusText(), "$(zap) 12% · 96%w",
  "§69n hot=claude → pill back to Claude numbers, no oc tag");
const md3 = internals.buildTooltip();
const ocIdx2 = md3.value.indexOf("#### OpenCode");
const clIdx2 = md3.value.indexOf("#### Claude");
assert.ok(clIdx2 >= 0 && ocIdx2 > clIdx2,
  "§69n hot=claude → Claude section leads, OpenCode second");

// hot=go but NO go accounts set up → fall back to Claude so the pill
// never blanks on a config gap.
controlPlan = (target, init) => init?.method === "POST"
  ? { body: {} }
  : {
    body: {
      active: "a1",
      accounts: [CLAUDE],
      go: [],
      hot: "go",
      routing: { claude: "order", go: "order" },
      login: { phase: "idle" },
    },
  };
await internals.refreshUsage();
assert.equal(internals.statusText(), "$(zap) 12% · 96%w",
  "§69n hot=go with empty go array → falls back to Claude pill");

results.hotProviderSwitch = {
  pillFlipsOnHotGo: true,
  tooltipRendersBothSections: true,
  hotSectionLeads: true,
  ocTagShown: true,
  fallsBackWhenGoEmpty: true,
};

// 13. §69o — click-opens-Flash-controls long-poll bridge ------------------
// Owner, 2026-11-06 09:17: *"clicking it right now takes u to the cursor
// settings, can u make it open flash controls page if clicked"*. The
// renderer IIFE POSTs /control/open; the extension host's startOpenPollLoop
// long-polls /control/open-wait and runs flash.controls when the server
// resolves {open:true}. The loop is already launched in activate() — this
// block exercises its injectable version directly with a scripted fetch so
// we see: (a) the URL is the loopback open-wait endpoint with a timeout
// query param, (b) {open:true} triggers executeCommand("flash.controls")
// exactly once, (c) {open:false} and network errors never trigger it, and
// (d) signalShouldStop ends the loop cleanly.
{
  const seen = [];
  const executeCommand = async (id) => { seen.push(id); };
  const seenUrls = [];
  let iter = 0;
  let stop = false;
  const fetchImpl = async (url) => {
    seenUrls.push(url);
    iter += 1;
    if (iter === 1) return { ok: true, json: async () => ({ open: true }) };
    if (iter === 2) return { ok: true, json: async () => ({ open: false }) };
    if (iter === 3) throw new Error("ECONNREFUSED");
    stop = true;
    return { ok: true, json: async () => ({ open: false }) };
  };
  await extension._openPollInternals.startOpenPollLoop({
    fetchImpl,
    executeCommand,
    signalShouldStop: () => stop,
    timeoutMs: 10,
    backoffMs: 5,
  });
  assert.ok(seenUrls.every((u) => u.includes("/control/open-wait?timeout=")),
    "§69o: every poll hits /control/open-wait with a ?timeout query");
  assert.ok(seenUrls.every((u) => u.startsWith("http://127.0.0.1:8771/")),
    "§69o: polls stay on loopback");
  assert.deepEqual(seen, ["flash.controls"],
    "§69o: exactly one flash.controls across {open:true, open:false, error, open:false}");
  assert.ok(iter >= 4, "§69o: loop iterates through error without crashing");

  results.openClickBridge = {
    executesFlashControlsOnOpenTrue: true,
    ignoresOpenFalse: true,
    backsOffOnNetworkError: true,
    pollsLoopbackOpenWait: true,
    iterationsObserved: iter,
  };
}

// the switch never went near the engine
assert.equal(spawned.every((child) => child.command === "powershell"), true);
for (const subscription of context.subscriptions) {
  if (subscription && typeof subscription.dispose === "function") subscription.dispose();
}
assert.equal(controlLog.length > 0, true);
results.powershellRuns = actions().join(",");

console.log(JSON.stringify(results, null, 2));
process.exit(0);
