/**
 * @proof-kind offline
 *
 * §69j proof — /control serves CORS headers so the workbench renderer's
 * fetch succeeds.
 *
 * Owner report (2026-11-05 23:36 local): the chat-input usage strip stayed
 * on "Flash — waiting for control server…" even though the status-bar pill
 * and its tooltip both showed live stats. Root cause: the pill lives in
 * the **extension host** (Node, same-process fetch, no CORS applies) but
 * the injected IIFE runs in the **workbench renderer** (Electron browser
 * context, so a fetch from `vscode-file://` to `http://127.0.0.1:8771` is
 * cross-origin and is blocked without `Access-Control-Allow-Origin`).
 *
 * This proof spins up a real HTTP server on an ephemeral port, routes it
 * through the live `handleControl`, and asserts:
 *   1. GET /control from the workbench's own origin names that origin in
 *      `access-control-allow-origin` on a 200. No other origin is let in
 *      (_proof_s74_control_security.mjs).
 *   2. The same headers appear on 404 (unknown /control/sub path) so error
 *      paths do not become opaque to the renderer.
 *   3. An OPTIONS preflight returns 204 with ACAO + allow-methods + allow-
 *      headers + a non-zero max-age.
 *   4. Hitting a non-/control path still returns false from handleControl
 *      so other routes stay untouched.
 */
import assert from "node:assert/strict";
import http from "node:http";

// Mock dependencies that claude-accounts imports so controlStatus runs
// without hitting any real disk / network. We shim only what /control
// touches.
process.env.FLASH_NO_DESKTOP_USAGE = "1";

const { handleControl } = await import("./claude-accounts.mjs");

const server = http.createServer(async (req, res) => {
  const handled = await handleControl(req, res);
  if (!handled) { res.writeHead(418, { "content-type": "text/plain" }); res.end("teapot"); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const WORKBENCH = "vscode-file://vscode-app";

const results = {};

// 1 — GET /control carries ACAO ---------------------------------------------
{
  const r = await fetch(`${base}/control`, { headers: { Origin: WORKBENCH } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), WORKBENCH);
  results.getControlAcao = true;
}

// 2 — 404 error path also has ACAO ------------------------------------------
{
  const r = await fetch(`${base}/control/does-not-exist`, { headers: { Origin: WORKBENCH } });
  assert.equal(r.status, 404);
  assert.equal(r.headers.get("access-control-allow-origin"), WORKBENCH);
  results.errorAcao = true;
}

// 3 — OPTIONS preflight on /control -----------------------------------------
{
  const r = await fetch(`${base}/control/use`, {
    method: "OPTIONS",
    headers: {
      Origin: WORKBENCH,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-origin"), WORKBENCH);
  assert.ok(/POST/.test(r.headers.get("access-control-allow-methods") || ""));
  assert.ok(/content-type/i.test(r.headers.get("access-control-allow-headers") || ""));
  const maxAge = Number(r.headers.get("access-control-max-age"));
  assert.ok(maxAge > 0);
  results.preflight = { status: r.status, maxAge };
}

// 4 — non-/control route still falls through -------------------------------
{
  const r = await fetch(`${base}/other`);
  assert.equal(r.status, 418);
  results.passthrough = true;
}

await new Promise((r) => server.close(r));
console.log(JSON.stringify(results, null, 2));
