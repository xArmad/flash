/**
 * Provider host — the one local process every provider transport and the
 * Flash control panel run behind.
 *
 * It replaces the the engine agent slot (`the old slot (removed)`): no agent, no workers, no
 * chat sessions, no chat engine. The host mounts:
 *
 *   :8771  the Claude Messages transport (claude-desktop.mjs), which also
 *          serves /control and /health for the panel;
 *   :8766  the provider-neutral control API and /health, the port the
 *          supervisor, the extension readiness check and the reload tool
 *          already probe.
 *
 * Provider-neutral by design: a provider transport is mounted as another
 * server, tracked by the same turn registry, and covered by the same health,
 * control and reload paths. Provider-specific behaviour stays inside that
 * provider's transport (Anthropic: claude-desktop.mjs) and never reaches this
 * file.
 *
 * Importing this module starts nothing; `startProviderHost()` does, so the
 * reload preflight can import-probe it without binding the live ports.
 *
 * 2026-11-18 — /health tells the truth about each transport and about the
 * supervisor. On 11-18 the old host answered `/health` on 8766 for two hours
 * while every Claude call on 8771 failed (338 calls, 0 successes, engine DB
 * `llm_calls` 11:59:23Z-13:44:38Z). `transports[]` was a static declaration:
 * it named 8771 whether or not 8771 answered, so a probe of 8766 could not see
 * the fault. Each entry now carries `listening` (the server's own state) and
 * `answering` (a real loopback GET to the transport's /health, cached for a
 * moment). `supervisor` reports whether the process that should respawn this
 * host is still alive: on 11-18 the supervisor had been gone since 11-17
 * 05:35Z and this host had no way to say so.
 *
 * Env:
 *   FLASH_HOST_PORT    host/control port (default 8766)
 *   FLASH_CLAUDE_PORT  Claude transport port (default 8771)
 */
import http from "node:http";
import path from "node:path";
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startClaudeTransport } from "./claude-desktop.mjs";
import { CLAUDE_MODELS_REFRESH_MS } from "./claude-models.mjs";
import { startGoogleTransport } from "./google-transport.mjs";
import { startFreebuffTransport } from "./freebuff-transport.mjs";
import { liveRevision } from "./hot-reload-modules.mjs";
import { probeTransportHealth } from "./slot-health.mjs";
import { createTurnRegistry, trackServer } from "./turn-registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST_PORT = Number(process.env.FLASH_HOST_PORT) || 8766;
const CLAUDE_PORT = Number(process.env.FLASH_CLAUDE_PORT) || 8771;
// Google AI Pro (Antigravity gateway) transport. A Gemini row points here.
const GOOGLE_PORT = Number(process.env.FLASH_GOOGLE_PORT) || 8772;
// Freebuff Desktop transport. A Freebuff row points here.
const FREEBUFF_PORT = Number(process.env.FLASH_FREEBUFF_PORT) || 8773;
// 2026-11-18: this path is the handle the supervisor adopts a live host
// through (flash-supervisor.mjs tryAdoptSlot). A proof that starts this host
// in-process used to overwrite the LIVE pid file with its own short-lived pid,
// so a crash of the real host in that window would have left nobody to
// respawn it. FLASH_HOST_PID_FILE moves the file, exactly like
// FLASH_CLAUDE_ACCOUNTS moves the account folders; unset in production, so the
// default below is what the live host uses.
const PID_FILE = process.env.FLASH_HOST_PID_FILE
  ? path.resolve(String(process.env.FLASH_HOST_PID_FILE))
  : path.join(HERE, "provider-host.pid");
const SUPERVISOR_PID_FILE = process.env.FLASH_SUPERVISOR_PID_FILE
  ? path.resolve(String(process.env.FLASH_SUPERVISOR_PID_FILE))
  : path.join(HERE, "flash-supervisor.pid");
// A proof's host logs into its sandbox: a sandboxed host writing the live log
// put a fake "supervisor pid=999999 is gone" ALERT there on every suite run.
const LOG_FILE = process.env.FLASH_HOST_LOG
  ? path.resolve(String(process.env.FLASH_HOST_LOG))
  : path.join(HERE, "flash-slot.log");
// A transport's own /health answers while it streams a reply, so this is a
// liveness read, not a load read. Kept short: /health must stay cheap even
// when a transport is wedged, and the supervisor does the authoritative probe.
const TRANSPORT_PROBE_MS = 1000;
const LIVENESS_TTL_MS = 500;

function logLine(line) {
  const text = `${new Date().toISOString()} [host ${process.pid}] ${line}\n`;
  try { appendFileSync(LOG_FILE, text); } catch { /* best effort */ }
  try { process.stderr.write(text); } catch { /* detached stderr may be closed */ }
}

/**
 * Is the supervisor that is supposed to respawn this host alive?
 *
 * The host is spawned detached so it survives a supervisor restart, and the
 * next supervisor adopts it. That makes an orphaned host possible: on
 * 2026-11-17 05:35Z supervisor 64016 started, adopted this host, and never
 * wrote another line; the host kept serving for 30 more hours and then died
 * with nobody left to respawn it. The host cannot restart the supervisor
 * (that is the supervisor's job and the panel's), but it must say so.
 */
function supervisorState() {
  let pid = 0;
  try { pid = Number(readFileSync(SUPERVISOR_PID_FILE, "utf8").trim()); } catch { return { pid: 0, alive: false, known: false }; }
  if (!Number.isInteger(pid) || pid <= 0) return { pid: 0, alive: false, known: false };
  try {
    process.kill(pid, 0);
    return { pid, alive: true, known: true };
  } catch (error) {
    // EPERM means alive but not ours, which still counts as alive.
    return { pid, alive: error?.code === "EPERM", known: true };
  }
}

/**
 * Start every provider transport and the shared host surface. Returns the
 * host server (the transports are mounted and listening before it is).
 */
export function startProviderHost({
  hostPort = HOST_PORT,
  claudePort = CLAUDE_PORT,
  googlePort = GOOGLE_PORT,
  freebuffPort = FREEBUFF_PORT,
  revision = liveRevision(),
  // `background: false` is for in-process proofs only (see
  // startClaudeTransport): background work acts on the real machine.
  background = true,
} = {}) {
  const registry = createTurnRegistry();

  const claudeServer = startClaudeTransport(claudePort, { background });
  trackServer(claudeServer, {
    provider: "anthropic",
    registry,
    isTurn: (req) => req.method === "POST" && /^\/v1\//.test(String(req.url || "")),
  });

  // One row per mounted transport. `port` is filled from the bound address
  // once the server is listening, so a caller that asks for an ephemeral port
  // (0) still gets the real one in /health.
  const transports = [{
    provider: "anthropic",
    kind: "claude-desktop",
    server: claudeServer,
    port: claudePort,
  }];

  // Google AI Pro through the Antigravity gateway, OpenAI-chat shaped so the
  // engine's existing adapter needs no change. Mounted only when asked, so a
  // machine that never signed a Google account starts nothing extra.
  const googleEnabled = process.env.FLASH_GOOGLE_TRANSPORT !== "0";
  if (googleEnabled) {
    // A transport binds a fixed port in production so the model rows can point
    // at it. A second host (a proof, or a live one already running) must still
    // start, so a busy port falls back to an ephemeral one instead of leaving
    // the transport dead: the T1 proof caught exactly that (2026-11-25).
    const googleServer = startGoogleTransport(googlePort, {});
    googleServer.once("error", (error) => {
      if (error?.code === "EADDRINUSE" && Number(googlePort) !== 0) {
        logLine(`google transport port ${googlePort} is taken; mounting on a free port`);
        googleServer.listen(0, "127.0.0.1");
      } else {
        logLine(`google transport failed to start: ${error?.message || error}`);
      }
    });
    googleServer.listen(googlePort, "127.0.0.1");
    trackServer(googleServer, {
      provider: "google",
      registry,
      isTurn: (req) => req.method === "POST" && String(req.url || "").startsWith("/v1/chat/completions"),
    });
    transports.push({ provider: "google", kind: "google-antigravity", server: googleServer, port: googlePort });
  }

  // Freebuff Desktop through its own backend, OpenAI-chat shaped. Mounted only
  // when asked; with no Freebuff Desktop sign-in the transport answers /health
  // and every chat with a clear error, so it costs nothing to mount.
  const freebuffEnabled = process.env.FLASH_FREEBUFF_TRANSPORT !== "0";
  if (freebuffEnabled) {
    // Same busy-port fallback as Google: a second host (a proof, or a live one
    // already running) must still start.
    const freebuffServer = startFreebuffTransport(freebuffPort, {});
    freebuffServer.once("error", (error) => {
      if (error?.code === "EADDRINUSE" && Number(freebuffPort) !== 0) {
        logLine(`freebuff transport port ${freebuffPort} is taken; mounting on a free port`);
        freebuffServer.listen(0, "127.0.0.1");
      } else {
        logLine(`freebuff transport failed to start: ${error?.message || error}`);
      }
    });
    freebuffServer.listen(freebuffPort, "127.0.0.1");
    trackServer(freebuffServer, {
      provider: "freebuff",
      registry,
      isTurn: (req) => req.method === "POST" && String(req.url || "").startsWith("/v1/chat/completions"),
    });
    transports.push({ provider: "freebuff", kind: "freebuff-desktop", server: freebuffServer, port: freebuffPort });
  }

  const liveness = new Map(); // port -> { at, answering }
  async function transportRow(transport) {
    let port = Number(transport.port) || 0;
    if (transport.server.listening) {
      const address = transport.server.address();
      if (address && typeof address === "object" && Number(address.port)) port = Number(address.port);
    }
    const listening = transport.server.listening === true;
    let answering = false;
    if (listening) {
      const cached = liveness.get(port);
      if (cached && Date.now() - cached.at < LIVENESS_TTL_MS) {
        answering = cached.answering;
      } else {
        answering = await probeTransportHealth(port, TRANSPORT_PROBE_MS, transport.kind);
        liveness.set(port, { at: Date.now(), answering });
      }
    }
    const busy = registry.snapshot().filter((turn) => turn.provider === transport.provider).length;
    return { provider: transport.provider, kind: transport.kind, port, listening, answering, busy };
  }

  let supervisorWasAlive = null;
  let lastRowSync = null;
  let lastClaudeSync = null;
  let lastFreebuffSync = null;
  let stopping = false;
  let booted = false;
  function noteSupervisor(state) {
    if (!state.known) return;
    if (supervisorWasAlive === false && state.alive) {
      logLine(`supervisor pid=${state.pid} is back; this host is watched again`);
    } else if (supervisorWasAlive !== false && !state.alive) {
      logLine(`ALERT supervisor pid=${state.pid} is gone; nothing will respawn this host. Flash panel → Start again, or flash.ps1 ensure`);
    }
    supervisorWasAlive = state.alive;
  }

  try { writeFileSync(PID_FILE, String(process.pid), "utf8"); } catch { /* best effort */ }

  const host = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        const rows = await Promise.all(transports.map((transport) => transportRow(transport)));
        const supervisor = supervisorState();
        noteSupervisor(supervisor);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          occupant: "provider-host",
          revision,
          providers: [...new Set(rows.map((row) => row.provider))],
          transports: rows,
          supervisor,
          busy: registry.snapshot(),
          goRows: lastRowSync,
          claudeModels: lastClaudeSync,
          freebuffRows: lastFreebuffSync,
        }));
        return;
      }
      const { handleControl } = await import("./claude-accounts.mjs");
      if (await handleControl(req, res)) return;
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
    } catch (error) {
      if (!res.writableEnded) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: String(error?.message || error) } }));
      }
    }
  });

  host.listen(hostPort, "127.0.0.1", () => {
    booted = true;
            logLine(`provider-host on 127.0.0.1:${hostPort} revision=${revision} transport=claude-desktop:${claudePort} google:${googleEnabled ? googlePort : "off"} freebuff:${freebuffEnabled ? freebuffPort : "off"}`);
  });

  // The engine's DeepSeek rows follow the saved OpenCode keys (go-model-rows.mjs).
  // At boot, on every key change, and once a minute: on a new machine the
  // engine creates its store a moment after the host starts, and a key added
  // before that must still become a row.
  if (background) {
    let syncing = null;
    // Owner 2026-12-14: model names follow the provider with nobody pressing a
    // button. Anthropic's /v1/models (free) renames, adds and hides Claude
    // rows; the timer that did this lived in the removed slot, so between
    // 2026-12-08 and today the list was refreshed only by the panel button.
    let claudeSyncing = null;
    const syncClaude = () => {
      if (claudeSyncing) return claudeSyncing;
      claudeSyncing = (async () => {
        try {
          const { syncClaudeModels } = await import("./_sync_claude_models.mjs");
          const result = await syncClaudeModels();
          lastClaudeSync = { at: new Date().toISOString(), ok: result.ok, error: result.error || "", byok: result.byok || null };
          const b = result.byok || {};
          if (!result.ok) logLine(`claude models sync: ${result.error}`);
          else if (b.added?.length || b.hidden?.length || b.renamed?.length) logLine(`claude models: +${b.added.length} hidden ${b.hidden.length} renamed ${b.renamed.length}`);
        } catch (error) {
          lastClaudeSync = { at: new Date().toISOString(), ok: false, error: String(error?.message || error) };
          logLine(`claude models sync failed: ${lastClaudeSync.error}`);
        } finally {
          claudeSyncing = null;
        }
      })();
      return claudeSyncing;
    };
    let syncAgain = false;
    const syncRows = () => {
      if (syncing) {
        // The running sync has already read the accounts: a pick made now
        // would wait for the next minute.
        syncAgain = true;
        return syncing;
      }
      syncing = (async () => {
        try {
          const [{ goKeysForRows, routingStatus }, { syncGoRows }] = await Promise.all([import("./go-accounts.mjs"), import("./go-model-rows.mjs")]);
          const result = await syncGoRows(await goKeysForRows(), { log: logLine, mode: routingStatus().go });
          lastRowSync = { at: new Date().toISOString(), ...result };
          // Every visible row's name and levels, for the goal judge and the Task menu.
          const { refreshPickerRows } = await import("./_sync_claude_models.mjs");
          if (refreshPickerRows()) logLine("model list: names or levels changed");
        } catch (error) {
          lastRowSync = { at: new Date().toISOString(), ok: false, reason: String(error?.message || error) };
          logLine(`go rows sync failed: ${lastRowSync.reason}`);
        } finally {
          syncing = null;
          if (syncAgain) {
            syncAgain = false;
            void syncRows();
          }
        }
      })();
      return syncing;
    };
    import("./go-accounts.mjs").then(({ setGoAccountsChangedHook }) => setGoAccountsChangedHook(() => { void syncRows(); })).catch(() => {});
    void syncRows();
    const rowTimer = setInterval(() => { void syncRows(); }, 60_000);
    if (typeof rowTimer.unref === "function") rowTimer.unref();
    void syncClaude();
    const claudeTimer = setInterval(() => { void syncClaude(); }, CLAUDE_MODELS_REFRESH_MS);
    if (typeof claudeTimer.unref === "function") claudeTimer.unref();
    // The Oathbreaker abliterated DeepSeek row (oathbreaker-rows.mjs) follows
    // its provider's /v1/models the same way: name, window and output limit,
    // with the key already stored on the row. No row, no network call.
    const syncOathbreaker = async () => {
      try {
        const { syncOathbreakerRow } = await import("./oathbreaker-rows.mjs");
        const result = await syncOathbreakerRow({ log: logLine });
        if (result.action === "added" || result.action === "updated" || result.action === "hidden") void syncClaude();
      } catch (error) {
        logLine(`oathbreaker row sync failed: ${String(error?.message || error)}`);
      }
      // The Gemini rows' levels follow the transport's measured table.
      try {
        const { syncGeminiLevels } = await import("./gemini-levels.mjs");
        await syncGeminiLevels({ log: logLine });
      } catch (error) {
        logLine(`gemini levels sync failed: ${String(error?.message || error)}`);
      }
    };
    void syncOathbreaker();
    const obTimer = setInterval(() => { void syncOathbreaker(); }, 15 * 60_000);
    if (typeof obTimer.unref === "function") obTimer.unref();
    // The local Qwen4 row (qwen4-rows.mjs): reads the running Basalt server's
    // own /v1/models + /v1/status (context, its real efforts, the live elastic
    // ceiling) and reconciles the one row. A server that is not running leaves
    // the row exactly as it is.
    const syncQwen4 = async () => {
      try {
        const { syncQwen4Row } = await import("./qwen4-rows.mjs");
        const result = await syncQwen4Row({ log: logLine });
        if (result.action === "added" || result.action === "updated") void syncClaude();
      } catch (error) {
        logLine(`qwen4 row sync failed: ${String(error?.message || error)}`);
      }
    };
    void syncQwen4();
    const qwen4Timer = setInterval(() => { void syncQwen4(); }, 5 * 60_000);
    if (typeof qwen4Timer.unref === "function") qwen4Timer.unref();
    // The local Muse-Glimmer row (museglimmer-rows.mjs): same pattern as
    // Qwen4, from its own server on :8082 (context, its real efforts; no
    // elastic KV so no Dynamic option). A down server leaves the row as is.
    const syncMuseglimmer = async () => {
      try {
        const { syncMuseRow } = await import("./museglimmer-rows.mjs");
        const result = await syncMuseRow({ log: logLine });
        if (result.action === "added" || result.action === "updated") void syncClaude();
      } catch (error) {
        logLine(`museglimmer row sync failed: ${String(error?.message || error)}`);
      }
    };
    void syncMuseglimmer();
    const museTimer = setInterval(() => { void syncMuseglimmer(); }, 5 * 60_000);
    if (typeof museTimer.unref === "function") museTimer.unref();
    // The Freebuff rows (freebuff-rows.mjs) follow Freebuff's own catalog: open
    // models are rows with the catalog's window and efforts; locked or removed
    // models are hidden. No Freebuff Desktop sign-in leaves everything alone.
    let freebuffSyncing = null;
    const syncFreebuff = () => {
      if (freebuffSyncing) return freebuffSyncing;
      freebuffSyncing = (async () => {
        try {
          const { syncFreebuffRows } = await import("./freebuff-rows.mjs");
          const result = await syncFreebuffRows({ log: logLine });
          lastFreebuffSync = { at: new Date().toISOString(), ...result };
          if (result.added?.length || result.updated?.length || result.hidden?.length || result.shown?.length) void syncClaude();
          // Keep the panel's Freebuff snapshot (freebucks, free windows, 7-day
          // usage) current after a reload, not only after a chat.
          if (result.ok) {
            const fb = await import("./freebuff-accounts.mjs");
            void fb.refreshTelemetry().catch(() => {});
          }
        } catch (error) {
          lastFreebuffSync = { at: new Date().toISOString(), ok: false, reason: String(error?.message || error) };
          logLine(`freebuff rows sync failed: ${String(error?.message || error)}`);
        } finally {
          freebuffSyncing = null;
        }
      })();
      return freebuffSyncing;
    };
    void syncFreebuff();
    const freebuffTimer = setInterval(() => { void syncFreebuff(); }, 15 * 60_000);
    if (typeof freebuffTimer.unref === "function") freebuffTimer.unref();
  }

  // 2026-11-18: the host watched nothing. The supervisor adopts a detached
  // host and respawns it when it dies, so a host whose supervisor has gone
  // (supervisor 64016 was last seen 2026-11-17 05:35Z; this host then served
  // 30 more hours and died with nobody to respawn it) must say so instead of
  // being silently alone. The same tick re-opens a transport listener that
  // closed while the process stayed up: on Windows a server that stops
  // listening does not restart itself, and until now nothing noticed.
  const watchdog = setInterval(() => {
    try {
      noteSupervisor(supervisorState());
      for (const transport of transports) {
        if (transport.server.listening) continue;
        // `stop()` closed it on purpose; never fight a shutdown.
        if (stopping) continue;
        try {
          transport.server.listen(transport.port, "127.0.0.1", () => {
            logLine(`transport ${transport.kind} was not listening; re-opened on 127.0.0.1:${transport.port}`);
          });
        } catch (error) {
          logLine(`transport ${transport.kind} re-listen failed: ${error?.message || error}`);
        }
      }
    } catch { /* a watchdog tick must never end the host */ }
  }, 10_000);
  if (typeof watchdog.unref === "function") watchdog.unref();

  // A listen failure at boot is fatal: the host is useless without its ports,
  // and the supervisor must respawn it. A listen failure after the host is up
  // is one port's problem, and exiting would cut every in-flight reply (the
  // supervisor now probes the transport itself and will act on it).
  for (const server of [host, claudeServer]) {
    server.on("error", (error) => {
      const message = `provider-host listen error: ${error?.message || error}`;
      if (!booted) {
        logLine(message);
        try { unlinkSync(PID_FILE); } catch { /* already gone */ }
        process.exit(1);
        return;
      }
      logLine(`${message} (host stays up; the supervisor probes this port)`);
    });
  }

  const stop = () => {
    stopping = true;
    clearInterval(watchdog);
    try { host.close(); } catch { /* already closed */ }
    for (const { server } of transports) {
      try { server.close(); } catch { /* already closed */ }
    }
    try { unlinkSync(PID_FILE); } catch { /* already gone */ }
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  return { host, transport: claudeServer, transports: transports.map(({ server }) => server), registry, revision };
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) startProviderHost();

export { liveRevision, supervisorState };
