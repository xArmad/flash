// @proof-kind live  (talks to the running Flash control service)
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { getControl, postControl, panelHtml, escapeHtml, applyMessage } = require("./flash-switch/control.js");

assert.equal(escapeHtml(`<script>"&'</script>`), "&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;");

const calls = [];
await applyMessage({ type: "use", id: "desktop" }, {
  postControl: async (path, body) => calls.push({ path, body }),
});
await applyMessage({ type: "go-key", key: "" }, {
  postControl: async () => { throw new Error("empty key must not be sent"); },
  restartSlot: async () => { throw new Error("empty key must not restart"); },
}).then(() => { throw new Error("an empty key must be refused"); }, (e) => assert.match(e.message, /Paste the OpenCode key/));
let restarted = false;
await applyMessage({ type: "go-key", key: "new-personal-key" }, {
  postControl: async (path, body) => calls.push({ path, body }),
  restartSlot: async () => { restarted = true; },
});
assert.deepEqual(calls, [
  { path: "/control/use", body: { id: "desktop" } },
  { path: "/control/go-key", body: { label: undefined, key: "new-personal-key" } },
]);
assert.equal(restarted, false, "a saved key no longer restarts the host");

let watched = false;
await applyMessage({ type: "login" }, {
  postControl: async (path, body) => calls.push({ path, body }),
  watchLogin: async () => { watched = true; },
});
assert.equal(watched, true);
assert.deepEqual(calls.at(-1), { path: "/control/login", body: {} });

const live = await getControl();
const html = panelHtml({ on: true, control: live, error: "", nonce: "abc" });
assert.match(html, /Sign in/);
// §69 copy refresh: the login hint reads "opens Claude in Chrome" now.
assert.match(html, /Claude in Chrome/);
assert.match(html, /In order/);
assert.match(html, /Smart/);
assert.match(html, /Add key/);
assert.equal(html.includes("sessionKey"), false);
assert.equal(html.includes("sk-"), false);
assert.match(html, /script-src 'nonce-abc'/);
const picked = live.accounts.find((account) => account.id === live.active) || live.accounts[0];
assert.ok(picked, "a saved Claude sign-in should be listed");
console.log(JSON.stringify({
  panel: `${picked.displayName} · ${picked.plan}`,
  accounts: live.accounts.map((account) => account.label),
  active: live.active,
  login: live.login?.phase || "idle",
  goKey: live.goKey,
  emptyKeyBlocked: true,
}));
