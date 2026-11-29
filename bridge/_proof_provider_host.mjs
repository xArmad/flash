/**
 * @proof-kind offline
 * Provider host fundamentals: the shared turn registry is provider-neutral,
 * tracks one entry per in-flight POST and clears it when the reply closes, and
 * the live module set contains the host and transport instead of the removed
 * Pi engine.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTurnRegistry, trackServer } from "./turn-registry.mjs";
import { HOT_RELOAD_MODULES } from "./hot-reload-modules.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} — ${error?.message || error}`); process.exitCode = 1; }
};

check("registry begins and ends a turn with provider and session", () => {
  const registry = createTurnRegistry();
  const id = registry.begin({ provider: "anthropic", session: "abc" });
  assert.equal(registry.size(), 1);
  assert.deepEqual(registry.snapshot(), [{ provider: "anthropic", session: "abc", reasons: ["turn"], startedAt: registry.snapshot()[0].startedAt }]);
  registry.end(id);
  assert.equal(registry.size(), 0);
});

check("two transports share one registry and stay distinguishable", () => {
  const registry = createTurnRegistry();
  registry.begin({ provider: "anthropic", session: "one" });
  registry.begin({ provider: "other", session: "two" });
  assert.deepEqual(registry.snapshot().map((row) => row.provider).sort(), ["anthropic", "other"]);
});

check("trackServer counts only POST /v1 turns and clears on close", () => {
  const registry = createTurnRegistry();
  const server = new EventEmitter();
  trackServer(server, {
    provider: "anthropic",
    registry,
    isTurn: (req) => req.method === "POST" && /^\/v1\//.test(String(req.url || "")),
  });
  const health = new EventEmitter();
  server.emit("request", { method: "GET", url: "/health", headers: {} }, health);
  assert.equal(registry.size(), 0, "health probe is not a turn");
  const reply = new EventEmitter();
  server.emit("request", { method: "POST", url: "/v1/messages", headers: { "x-session-affinity": "abc" } }, reply);
  assert.equal(registry.size(), 1);
  assert.equal(registry.snapshot()[0].session, "abc");
  reply.emit("close");
  assert.equal(registry.size(), 0, "closing the reply ends the turn");
});

check("the live set is the host graph; removed Pi modules are not in it", () => {
  const names = HOT_RELOAD_MODULES.map((file) => path.basename(file));
  assert.ok(names.includes("provider-host.mjs"));
  assert.ok(names.includes("claude-desktop.mjs"));
  for (const gone of ["pi-slot.mjs", "pi-cursor-bridge.ts", "live-turn.mjs", "memory-core.mjs", "context-pipeline.mjs"]) {
    assert.ok(!names.includes(gone), `${gone} must not be in the live set`);
    assert.ok(!existsSync(path.join(here, gone)), `${gone} must not exist`);
  }
});

console.log(`\n_proof_provider_host: ${passed}/4 passed`);
