/**
 * @proof-kind offline
 * @proof-timeout 60000
 * 2026-11-18 — a live host whose transport is dead must be visible as dead.
 *
 * What happened: the provider host answered `GET :8766/health` with
 * `ok:true, occupant:"provider-host"` for two hours while every request to the
 * Claude transport on :8771 failed. The engine DB (`llm_calls`) records 338
 * such failures and 0 successes between 11:59:23Z and 13:44:38Z, while the
 * supervisor's slot-health check stayed green because it only ever asked 8766.
 *
 * What this proof drives, with no live port and no internet:
 *   T1 the real host's /health lists every transport with `listening` and
 *      `answering`, and both are true for a transport that is serving
 *   T2 the same host's /health reports a transport whose listener is closed as
 *      `listening:false` — a static declaration cannot do that
 *   T3 `deadTransports()` names a transport that does not answer for itself,
 *      and names nothing when every transport answers (the supervisor's new
 *      decision, driven through the real function)
 *   T4 the probe is a real socket read: a port with no listener is unhealthy,
 *      and a port that speaks our shape is healthy
 *   T5 the host reports whether the supervisor that should respawn it is alive
 *   T6 the supervisor's read path returns the body it now judges
 *
 * SANDBOX (required, same rule as _proof_s74_control_security.mjs). The host
 * writes `provider-host.pid`, and that file is how the supervisor adopts and
 * respawns the live host. A proof that let the host write the real file
 * pointed it at a short-lived proof pid: on 2026-11-18 two runs of this file
 * did exactly that to the live host 28968. It now refuses to run unless
 * FLASH_HOST_PID_FILE is set and resolves outside `bridge/`, and it proves the
 * live pid file is byte-identical before and after.
 *
 * Red on the old code: the old /health returned
 * `transports:[{provider,kind,port}]` with no liveness at all (T1, T2), the
 * old slot-health.mjs exported no deadTransports/probeTransportHealth (T3, T4)
 * and no supervisor field (T5).
 */
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BRIDGE = import.meta.dirname;
const LIVE_PID_FILE = path.join(BRIDGE, "provider-host.pid");
const STEP_TIMEOUT_MS = 6000;

// --- sandbox guard ---------------------------------------------------------
const configuredPid = process.env.FLASH_HOST_PID_FILE ? path.resolve(process.env.FLASH_HOST_PID_FILE) : "";
if (!configuredPid) {
  console.error(
    "REFUSED: FLASH_HOST_PID_FILE is not set. provider-host.mjs writes that file, " +
    "and it is how the supervisor adopts the live host. Run this proof through " +
    "_run_proofs.mjs or set FLASH_HOST_PID_FILE to a temp path.",
  );
  process.exit(2);
}
const insideBridge = path.relative(BRIDGE, configuredPid);
if (insideBridge && !insideBridge.startsWith("..") && !path.isAbsolute(insideBridge)) {
  console.error(`REFUSED: FLASH_HOST_PID_FILE (${configuredPid}) is inside ${BRIDGE}; it must be a temp path.`);
  process.exit(2);
}
if (configuredPid === LIVE_PID_FILE) {
  console.error("REFUSED: FLASH_HOST_PID_FILE points at the live pid file.");
  process.exit(2);
}

// Read the live file ONCE, before anything starts, and compare at the end.
// Absent is a valid state (no host running); it must not appear either.
const liveBefore = (() => {
  try { return fs.readFileSync(LIVE_PID_FILE); } catch { return null; }
})();

// Sandbox the rest of the host's paths BEFORE it is imported: it reads the
// wire log and the accounts folder at import time.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "flash-host-liveness-"));
process.env.FLASH_WIRE_LOG = path.join(sandbox, "claude-wire.log");
process.env.FLASH_CLAUDE_STATE = path.join(sandbox, "claude-desktop-state.json");
process.env.FLASH_CLAUDE_ACCOUNTS = path.join(sandbox, "claude-accounts");
process.env.FLASH_SUPERVISOR_PID_FILE = path.join(sandbox, "flash-supervisor.pid");
// The pid file the host writes under this run.
process.env.FLASH_HOST_PID_FILE = path.join(sandbox, "provider-host.pid");
process.env.FLASH_HOST_LOG = path.join(sandbox, "flash-slot.log");
fs.mkdirSync(process.env.FLASH_CLAUDE_ACCOUNTS, { recursive: true });
fs.writeFileSync(path.join(process.env.FLASH_CLAUDE_ACCOUNTS, "active.json"), JSON.stringify({ id: "desktop" }));
const fakeAuth = path.join(sandbox, "auth.json");
fs.writeFileSync(fakeAuth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 } }));
process.env.FLASH_OAUTH_AUTH = fakeAuth;

const { startProviderHost } = await import("./provider-host.mjs");
const { deadTransports, probeTransportHealth, readSlotHealth, probeSlotHealth } = await import("./slot-health.mjs");

const results = [];
const servers = new Set();
/** Every step is bounded: a step that never settles is a failure, not a hang. */
async function step(name, run) {
  let timer;
  try {
    await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`step did not finish within ${STEP_TIMEOUT_MS} ms`)), STEP_TIMEOUT_MS);
      }),
    ]);
    results.push(true);
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${name} — ${error?.message || error}`);
  } finally {
    clearTimeout(timer);
  }
}
const check = (condition, message) => { if (!condition) throw new Error(message); };

function get(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: "GET", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(body) }); }
        catch { reject(new Error(`unreadable body: ${body.slice(0, 120)}`)); }
      });
    });
    request.on("error", reject);
    request.setTimeout(timeoutMs, () => request.destroy(new Error("proof request timed out")));
    request.end();
  });
}

/** Wait for a server that was already told to listen. */
const listeningPort = (server) => new Promise((resolve, reject) => {
  if (server.listening) {
    const address = server.address();
    resolve(Number(address?.port) || 0);
    return;
  }
  server.once("listening", () => {
    const address = server.address();
    resolve(Number(address?.port) || 0);
  });
  server.once("error", reject);
});

/** Bind a bare server to loopback on an ephemeral port, then report it. */
const bindPort = (server) => {
  servers.add(server);
  const waiting = listeningPort(server);
  server.listen(0, "127.0.0.1");
  return waiting;
};

const closeServer = (server) => new Promise((resolve) => {
  if (!server || !server.listening) { resolve(); return; }
  try { server.close(() => resolve()); } catch { resolve(); }
  setTimeout(resolve, 2000).unref?.();
});

let host;
let hostPort = 0;
let claudePort = 0;
try {
  host = startProviderHost({ hostPort: 0, claudePort: 0, googlePort: 0, revision: "proof-revision", background: false });
  for (const server of [host.host, ...host.transports]) servers.add(server);
  hostPort = await listeningPort(host.host);
  claudePort = await listeningPort(host.transport);
  console.log(`host on 127.0.0.1:${hostPort}, transport on 127.0.0.1:${claudePort}`);

  await step("T1 /health lists each transport with listening + answering true", async () => {
    const { status, body } = await get(`http://127.0.0.1:${hostPort}/health`);
    check(status === 200, `status ${status}`);
    check(body.occupant === "provider-host", `occupant ${body.occupant}`);
    check(body.ok === true, "ok is not true");
    // Every mounted transport, not a fixed count: the host serves Claude and,
    // when a Google account exists, the Antigravity transport beside it.
    check(Array.isArray(body.transports) && body.transports.length >= 1, `transports=${JSON.stringify(body.transports)}`);
    const claude = body.transports.find((row) => row.kind === "claude-desktop");
    check(Boolean(claude), `no claude-desktop row in ${JSON.stringify(body.transports)}`);
    if (claude) {
      check(claude.provider === "anthropic", `provider ${claude.provider}`);
      check(claude.port === claudePort, `port was ${claude.port}, expected ${claudePort}`);
      check(claude.listening === true, "listening must be read from the server, not declared");
      check(claude.answering === true, "answering must come from a real GET to the transport");
    }
    // Whatever else is mounted must be honestly reported too: a transport that
    // did not bind (a busy fixed port) must never be listed as answering.
    for (const row of body.transports) {
      if (row.listening === true) check(row.port > 0, `${row.kind} is listening without a port`);
      check(typeof row.answering === "boolean", `${row.kind} answering must be a boolean`);
    }
  });

  // Nothing called listen() for Gemini, so it stayed down after every start
  // until the host's 10 s watchdog noticed (12.1 s measured 2026-12-22).
  await step("T7 every transport is listening as soon as the host is", async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { body } = await get(`http://127.0.0.1:${hostPort}/health`);
    const down = body.transports.filter((row) => !row.listening || !row.answering).map((row) => row.kind);
    check(down.length === 0, `still down after the start: ${down.join(", ")}`);
  });

  await step("T4 the transport probe reads a real socket, both ways", async () => {
    check(await probeTransportHealth(claudePort, 1500, "claude-desktop") === true, "a serving transport must answer");
    const closed = http.createServer(() => {});
    const closedPort = await bindPort(closed);
    await closeServer(closed);
    check(await probeTransportHealth(closedPort, 800, "") === false, "a closed port must not be healthy");
    // A server that answers HTTP but is not the transport must not pass.
    const impostor = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, transport: "something-else" }));
    });
    const impostorPort = await bindPort(impostor);
    check(await probeTransportHealth(impostorPort, 1500, "claude-desktop") === false, "a foreign transport must not pass the shape check");
    await closeServer(impostor);
  });

  await step("T5 /health says whether the supervisor that respawns it is alive", async () => {
    // The sandbox pid file names no supervisor: the host must say so, not guess.
    const { body } = await get(`http://127.0.0.1:${hostPort}/health`);
    check(body.supervisor && typeof body.supervisor === "object", "supervisor field missing");
    check(typeof body.supervisor.alive === "boolean", "supervisor.alive missing");
    check(body.supervisor.alive === false, `a sandbox with no supervisor file must read alive:false, got ${body.supervisor.alive}`);
    // Now name a live process (this one) and a dead one.
    fs.writeFileSync(process.env.FLASH_SUPERVISOR_PID_FILE, String(process.pid));
    const live = await get(`http://127.0.0.1:${hostPort}/health`);
    check(live.body.supervisor.alive === true, "a live supervisor pid must read alive:true");
    check(live.body.supervisor.pid === process.pid, `pid was ${live.body.supervisor.pid}`);
    fs.writeFileSync(process.env.FLASH_SUPERVISOR_PID_FILE, "999999");
    const dead = await get(`http://127.0.0.1:${hostPort}/health`);
    check(dead.body.supervisor.alive === false, "a dead supervisor pid must read alive:false");
  });

  await step("T3 deadTransports names the dead transport and nothing when all answer", async () => {
    const ghost = http.createServer((req, res) => {
      // Speaks HTTP but is not a transport: the shape check must reject it.
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
    });
    const ghostPort = await bindPort(ghost);
    const health = { ok: true, transports: [
      { provider: "anthropic", kind: "claude-desktop", port: ghostPort, listening: true },
      { provider: "other", kind: "other", port: ghostPort, listening: false },
    ] };
    const dead = await deadTransports(health);
    check(dead.length === 2, `expected both rows dead, got ${JSON.stringify(dead)}`);
    check(dead[0].reason === "no-answer", `a 404 is not an answer: ${JSON.stringify(dead[0])}`);
    check(dead[1].reason === "not-listening", `a declared-closed transport must not be re-probed: ${JSON.stringify(dead[1])}`);
    await closeServer(ghost);

    // Every transport answering => nothing dead. Injected probe: the decision
    // is driven without a port.
    const healthy = { ok: true, transports: [{ provider: "anthropic", kind: "claude-desktop", port: 1 }] };
    const none = await deadTransports(healthy, async () => true);
    check(none.length === 0, `an answering transport must not be reported: ${JSON.stringify(none)}`);
    check((await deadTransports({ ok: true })).length === 0, "a host with no declared transports is not down by this rule");
    check((await deadTransports(null)).length === 0, "a null body must not throw");
    const unanswered = await deadTransports(healthy, async () => false);
    check(unanswered.length === 1 && unanswered[0].reason === "no-answer", `an unanswered probe must be dead: ${JSON.stringify(unanswered)}`);
  });

  await step("T2 a transport whose listener is closed reports listening:false", async () => {
    await closeServer(host.transport);
    const { body } = await get(`http://127.0.0.1:${hostPort}/health`);
    const row = body.transports[0];
    check(row.listening === false, `listening was ${row.listening} after close()`);
    check(row.answering === false, "a closed transport cannot answer");
    // The host itself stays up: a dead transport must not take the control port.
    check(body.ok === true, "the control port must keep answering");
  });

  await step("T6 readSlotHealth returns the body the supervisor now judges", async () => {
    const health = await readSlotHealth(1800, `http://127.0.0.1:${hostPort}/health`);
    check(health !== null, "readSlotHealth returned null for a live host");
    check(Array.isArray(health.transports), "the body carries no transports list");
    check(await probeSlotHealth(1800, `http://127.0.0.1:${hostPort}/health`) === true, "probeSlotHealth must accept our host");
    // A port that answers something else is not our host.
    const other = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, occupant: "something-else" }));
    });
    const otherPort = await bindPort(other);
    check(await readSlotHealth(1500, `http://127.0.0.1:${otherPort}/health`) === null, "a foreign occupant must not pass");
    await closeServer(other);
  });
} catch (error) {
  results.push(false);
  console.log(`FAIL harness error — ${error?.stack || error}`);
} finally {
  for (const server of servers) await closeServer(server);
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* handle may linger */ }
}

// --- the live pid file must be untouched -----------------------------------
const liveAfter = (() => {
  try { return fs.readFileSync(LIVE_PID_FILE); } catch { return null; }
})();
const same = (liveBefore === null && liveAfter === null) || (liveBefore !== null && liveAfter !== null && liveBefore.equals(liveAfter));
if (!same) {
  results.push(false);
  console.log(`FAIL live pid file changed: before=${liveBefore?.toString().trim() ?? "(absent)"} after=${liveAfter?.toString().trim() ?? "(absent)"}`);
} else {
  results.push(true);
  console.log(`PASS live pid file untouched (${liveAfter?.toString().trim() ?? "(absent)"})`);
}

const passed = results.filter(Boolean).length;
console.log(`\n_proof_host_transport_liveness: ${passed}/${results.length} passed`);
process.exitCode = passed === results.length ? 0 : 1;
