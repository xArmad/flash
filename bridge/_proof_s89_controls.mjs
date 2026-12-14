/**
 * @proof-kind offline
 * §89 2026-11-10 — the Flash controls page can be operated by its owner.
 *
 * Owner: "tired of calling onto freebuff to 'select an account' for me or
 * 'start up flash for me' just because flash control page and its features
 * are buggy, confusing and unusable".
 *
 * The page is rendered by the real panelHtml and its real inline script is
 * run in a small DOM built from that markup; a click is the browser's rule
 * (a label activates its FIRST labelable control). C1 fails on the page as it
 * was before §89: the row's label wrapped the routing checkbox ahead of the
 * radio, so a click on the account's name switched the account off.
 */
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { panelHtml, applyMessage } = require("./flash-switch/control.js");

const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(true); console.log(`PASS ${name}`); } catch (error) { results.push(false); console.log(`FAIL ${name}: ${error.message}`); }
};
const soon = new Date(Date.now() + 2 * 3600_000).toISOString();
const control = (over = {}) => ({
  active: "key1",
  routing: { claude: "order", go: "order" },
  accounts: [
    { id: "sub1", kind: "chat", label: "Blooup", plan: "max 5x", methods: ["chat", "code"], enabled: true, selected: false, preferred: true, exhaustedUntil: soon, usage: { fiveHour: 100, week: 59 } },
    { id: "key1", kind: "api", label: "Blooup API", tail: "twAA", methods: ["api"], enabled: true, selected: true, preferred: false, spend: { usdToday: 0.4, usdMonth: 1.2, requestsToday: 3, byModel: {} } },
  ],
  go: [{ id: "go1", label: "OpenCode", enabled: true, selected: true, usage: { rolling: 3, week: 10, month: 20 } }],
  ...over,
});
const page = (opts = {}) => panelHtml({ on: true, control: control(), error: "", nonce: "n0", skillCap: null, supervisor: null, ...opts });
const visible = (html) => String(html).replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const rowOf = (html, uid) => (html.match(new RegExp(`<article class="acct[^"]*" data-uid="${uid}">[\\s\\S]*?</article>`)) || [""])[0];

/** The page's script run in a DOM made of the page's own controls. */
function runPage(html) {
  const body = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  const script = (html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i) || [])[1] || "";
  const els = [];
  // labels: remember which controls sit inside each <label>…</label>, in order
  const labels = [];
  for (const m of body.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/gi)) labels.push({ attrs: m[1], inner: m[2], start: m.index });
  for (const m of body.matchAll(/<(input|button)\b([^>]*)>/gi)) {
    const attrs = {};
    for (const a of m[2].matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? "";
    const dataset = {};
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith("data-")) dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
    const label = labels.find((l) => m.index > l.start && m.index < l.start + l.inner.length + l.attrs.length + 16) || null;
    els.push({
      tag: m[1].toLowerCase(), attrs, dataset, id: attrs.id || "", name: attrs.name || "", value: attrs.value || "", type: attrs.type || "",
      checked: "checked" in attrs, disabled: "disabled" in attrs, textContent: "", label, index: m.index, listeners: {},
      placeholder: attrs.placeholder || "", focus() {},
      classList: { add() {}, remove() {}, contains: (c) => (` ${attrs.class || ""} `).includes(` ${c} `) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      closest: () => ({ classList: { add() {} } }),
    });
  }
  const sel = (q) => els.filter((el) => q.split(",").some((p) => {
    const mm = p.trim().match(/^([a-z]*)(?:\[([\w-]+)(?:(\^?=)"?([^"\]]*)"?)?\])?$/i);
    if (!mm) return false;
    const [, tag, attr, op, val] = mm;
    if (tag && el.tag !== tag.toLowerCase()) return false;
    if (attr) {
      if (!(attr in el.attrs)) return false;
      if (op === "=" && el.attrs[attr] !== val) return false;
      if (op === "^=" && !String(el.attrs[attr]).startsWith(val)) return false;
    }
    return true;
  }));
  const posted = [];
  const sandbox = {
    document: { getElementById: (id) => els.find((e) => e.id === id) || null, querySelector: () => null, querySelectorAll: (q) => { try { return sel(q); } catch { return []; } }, addEventListener() {}, body: {}, documentElement: { style: {} } },
    // copied into this realm: the page's objects come from the vm context
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(JSON.parse(JSON.stringify(m))), getState: () => undefined, setState() {} }),
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, console: { log() {}, warn() {}, error() {} },
    Date, Math, JSON, Number, String, Array, Object, isFinite, parseFloat, parseInt, Intl, Map, Set, Promise, Error, RegExp, Boolean, NaN, Infinity, CSS: { escape: (s) => s },
  };
  sandbox.window = sandbox; sandbox.addEventListener = () => {};
  vm.runInNewContext(script, sandbox, { timeout: 5000 });
  /** Click the text of a label: the browser activates the label's first control. */
  const clickLabelOf = (el) => {
    const inside = els.filter((e) => e.label && e.label === el.label && e.tag === "input").sort((a, b) => a.index - b.index);
    const target = inside[0];
    if (!target || target.disabled) return null;
    if (target.type === "radio") target.checked = true; else target.checked = !target.checked;
    for (const fn of target.listeners.change || []) fn({ target });
    return target;
  };
  const click = (el) => { if (el.disabled) return; for (const fn of el.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {} }); };
  return { els, posted, clickLabelOf, click };
}

await check("C1 a click on an account's NAME selects that account (and nothing else is sent)", () => {
  const p = runPage(page());
  const radio = p.els.find((e) => e.name === "account" && e.value === "sub1");
  const target = p.clickLabelOf(radio);
  assert.equal(target?.type, "radio", `the name's label activates a ${target?.type}`);
  assert.deepEqual(p.posted, [{ type: "use", id: "sub1" }]);
});

await check("C2 the radio shows the owner's pick, not the account serving this minute; both are named", () => {
  const html = page();
  const sub = rowOf(html, "claude:sub1"); const key = rowOf(html, "claude:key1");
  assert.match(sub, /name="account" value="sub1" checked/);
  assert.doesNotMatch(key, /name="account" value="key1" checked/);
  assert.match(sub, /class="badge pick"[^>]*>Your pick</);
  assert.match(key, /class="badge on"[^>]*>In use</);
  assert.match(visible(sub), /At its limit until .+\. Until then Claude answers from Blooup API; it comes back here by itself\./);
  const text = visible(html);
  assert.match(text, /Flash is on\. Claude answers from Blooup API \(API key, pay per token\)\. Your pick, Blooup , is at its limit until .+ Claude goes back to it by itself after that\./);
  assert.match(text, /DeepSeek answers from OpenCode/);
});

await check("C3 the backup checkbox has its own label and word; unticking it sends only that", () => {
  const p = runPage(page());
  const box = p.els.find((e) => e.dataset.enabled === "key1");
  assert.ok(box.label && /class="backup"/.test(box.label.attrs) && /Backup/.test(box.label.inner), "labelled Backup");
  p.clickLabelOf(box);
  assert.deepEqual(p.posted, [{ type: "enabled", kind: "claude", id: "key1", enabled: false }]);
});

await check("C4 Remove is per row and asks twice; the page-level 'Forget selected' is gone", () => {
  const html = page();
  assert.doesNotMatch(html, /Forget selected|id="forget"/);
  const p = runPage(html);
  const remove = p.els.find((e) => e.dataset.forget === "key1");
  p.click(remove);
  assert.deepEqual(p.posted, [], "the first click only arms the button");
  assert.equal(remove.textContent, "Click again to remove");
  p.click(remove);
  assert.deepEqual(p.posted, [{ type: "forget", id: "key1" }]);
});

await check("C5 Flash off: the accounts are still listed, every control but the switch is locked, and the card says so", () => {
  const html = panelHtml({ on: false, control: control(), error: "Flash is off.", nonce: "n0", skillCap: null, supervisor: null, engine: { state: "off", reason: "" } });
  assert.match(visible(html), /Flash is off\. Cursor is using its own models\./);
  assert.match(html, /Blooup API/);
  const p = runPage(html);
  const live = p.els.filter((e) => !e.disabled).map((e) => e.id || e.name || e.tag);
  assert.deepEqual(live, ["power"], `only the switch works when off; enabled: ${live.join(",")}`);
  p.click(p.els.find((e) => e.id === "power"));
  assert.deepEqual(p.posted, [{ type: "toggle" }]);
});

await check("C6 on but not running: the card says why and offers Start again; a failed start's reason shows when off", async () => {
  const html = page({ engine: { state: "error", reason: "It did not come up: the chat engine (port 8766) is not answering." } });
  assert.match(visible(html), /Flash is on but not running\. It did not come up: the chat engine \(port 8766\) is not answering\./);
  const p = runPage(html);
  p.click(p.els.find((e) => e.id === "retry"));
  assert.deepEqual(p.posted, [{ type: "retry" }]);
  let retried = 0;
  await applyMessage({ type: "retry" }, { retry: async () => { retried += 1; }, toggle: async () => { throw new Error("retry must not toggle"); } });
  assert.equal(retried, 1);
  assert.match(visible(page({ engine: { state: "busy", reason: "" } })), /Flash is starting/);
  assert.match(visible(panelHtml({ on: true, control: null, error: "Flash controls are not running. The engine may have stopped.", nonce: "n0", engine: { state: "ready" } })), /its controls are not answering\. Flash controls are not running/);
});

await check("C7 the outcome of a click is written in the page (ok and failure), escaped", () => {
  assert.match(page({ notice: { kind: "ok", text: "Selected Blooup. Your next Claude message uses it." } }), /<div id="notice" class="banner ok" role="status">Selected Blooup\. Your next Claude message uses it\.<\/div>/);
  const bad = page({ notice: { kind: "warn", text: "That did not work: <b>no</b>" } });
  assert.match(bad, /<div id="notice" class="banner warn" role="status">That did not work: &lt;b&gt;no&lt;\/b&gt;<\/div>/);
  assert.doesNotMatch(page(), /id="notice"/);
});

await check("C8 an out-of-credit key says it is rechecked and comes back by itself", () => {
  const c = control();
  c.accounts[1] = { ...c.accounts[1], selected: false, exhaustedUntil: soon, limitReason: "unfunded" };
  c.accounts[0] = { ...c.accounts[0], selected: true, preferred: false, exhaustedUntil: null, usage: { fiveHour: 10, week: 59 } };
  c.active = "sub1";
  const key = visible(rowOf(panelHtml({ on: true, control: c, error: "", nonce: "n0" }), "claude:key1"));
  assert.match(key, /Anthropic says this key is out of credit\. Flash asks again every 5 minutes and brings it back by itself/);
});

await check("C9 an OpenCode row has Remove, asks twice, and sends go-forget (owner: 'i don't see an option to do that')", () => {
  const html = page();
  const p = runPage(html);
  const remove = p.els.find((e) => e.dataset.forget === "go1");
  assert.ok(remove, "the OpenCode row has no Remove button");
  p.click(remove);
  assert.deepEqual(p.posted, [], "the first click only arms the button");
  p.click(remove);
  assert.deepEqual(p.posted, [{ type: "go-forget", id: "go1" }]);
});

await check("C10 Add key: the button says it is working, the key leaves the input, an empty key is not sent", () => {
  const p = runPage(page());
  const key = p.els.find((e) => e.id === "go-key");
  const label = p.els.find((e) => e.id === "go-label");
  const save = p.els.find((e) => e.id === "go-save");
  key.value = "";
  p.click(save);
  assert.deepEqual(p.posted, [], "an empty key was sent");
  assert.equal(save.disabled, false, "an empty key must not lock the button");
  label.value = "OpenCode 5";
  key.value = "oc_sk_fake_0123456789";
  p.click(save);
  assert.deepEqual(p.posted, [{ type: "go-add", label: "OpenCode 5", key: "oc_sk_fake_0123456789" }]);
  assert.equal(save.disabled, true, "the button did not show it is working");
  assert.match(save.textContent, /Adding/);
  assert.equal(key.value, "", "the key stayed in the input");
});

console.log(`§89 controls page: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
