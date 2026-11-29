import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaceGoKey } from "./claude-accounts.mjs";

const dir = mkdtempSync(join(tmpdir(), "go-key-"));
const authPath = join(dir, "auth.json");
writeFileSync(authPath, JSON.stringify({
  "opencode-go": { type: "api_key", key: "old-key-value" },
  anthropic: { type: "api_key", key: "desktop-session" },
  deepseek: { type: "api_key", key: "leave-this" },
}, null, 2));
const result = replaceGoKey("new-personal-key", authPath);
assert.equal(result.replaced, true);
const after = JSON.parse(readFileSync(authPath, "utf8"));
assert.equal(after["opencode-go"].key, "new-personal-key");
assert.equal(after.anthropic.key, "desktop-session");
assert.equal(after.deepseek.key, "leave-this");
assert.throws(() => replaceGoKey("short", authPath));

const control = await fetch("http://127.0.0.1:8771/control").then((response) => response.json());
const dumped = JSON.stringify(control);
assert.equal(dumped.includes("sessionKey"), false);
assert.equal(dumped.includes("sk-"), false);
assert.equal(typeof control.desktop.displayName, "string");
assert.ok(control.desktop.displayName.length > 0);
assert.equal(typeof control.desktop.plan, "string");
assert.equal(control.goKey, true);

// §68: this proof runs against the LIVE control server. It used to leave
// a new saved row behind and the active account set to "desktop" on every
// run, which is how the owner's panel collected duplicate Blooup rows. It
// now records what it found and puts it back, whatever happens.
const beforeActive = control.active;
const beforeIds = new Set(control.accounts.map((account) => account.id));
const post = (path, body) => fetch(`http://127.0.0.1:8771${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
}).then((response) => response.json());
let savedId = "";
async function putBack() {
  if (savedId && !beforeIds.has(savedId)) await post("/control/forget", { id: savedId }).catch(() => {});
  await post("/control/use", { id: beforeActive }).catch(() => {});
}
process.on("uncaughtException", async (error) => { await putBack(); console.error(error); process.exit(1); });
process.on("unhandledRejection", async (error) => { await putBack(); console.error(error); process.exit(1); });

const saved = await fetch("http://127.0.0.1:8771/control/save", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ label: control.desktop.displayName }),
}).then((response) => response.json());
assert.equal(saved.label, control.desktop.displayName);
assert.equal(typeof saved.id, "string");
savedId = saved.id;

const used = await fetch("http://127.0.0.1:8771/control/use", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: saved.id }),
}).then((response) => response.json());
assert.equal(used.active, saved.id);

const chat = await fetch("http://127.0.0.1:8771/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "claude-haiku-5-5",
    max_tokens: 16,
    messages: [{ role: "user", content: "Reply with the single word pong." }],
  }),
});
const raw = await chat.text();
assert.equal(chat.status, 200);
assert.match(raw, /pong/);

const back = await fetch("http://127.0.0.1:8771/control/use", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "desktop" }),
}).then((response) => response.json());
assert.equal(back.active, "desktop");

const listed = await fetch("http://127.0.0.1:8771/control").then((response) => response.json());
assert.equal(listed.active, "desktop");
assert.ok(listed.accounts.some((account) => account.id === saved.id));
await putBack();
const restored = await fetch("http://127.0.0.1:8771/control").then((response) => response.json());
assert.equal(restored.active, beforeActive, "active account put back");
assert.deepEqual(new Set(restored.accounts.map((account) => account.id)), beforeIds, "no extra saved row left behind");
console.log(JSON.stringify({
  restoredActive: restored.active,
  savedReusedExisting: beforeIds.has(saved.id),
  desktop: listed.desktop.displayName,
  plan: listed.desktop.plan,
  saved: listed.accounts.map((account) => ({ id: account.id, label: account.label, plan: account.plan })),
  active: listed.active,
  goKeyReplacedInTempFile: true,
}));
