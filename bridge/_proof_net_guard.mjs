/**
 * §74 2026-11-07 — Network guard for OFFLINE proofs.
 *
 * Loaded with `node --import ./_proof_net_guard.mjs` (the runner puts it in
 * NODE_OPTIONS, so every node process a proof spawns — an isolated slot copy,
 * a the engine child — inherits it).
 *
 * Why: `_run_proofs.mjs --offline` classified proofs by regex over their
 * source. Four "offline" proofs reached the LIVE engine anyway (`port: 8766`,
 * a `PORT` default of 8766, the byok port 56374 in a URL): one offline run
 * spawned four DeepSeek workers inside the live slot, spent Go calls, and ran
 * revert-scrub against the live session folder. A regex cannot be made
 * complete; a guard makes the mistake impossible instead of unlikely.
 *
 * Rule: a socket may connect to a loopback host on a port that is NOT one of
 * Flash's live ports, or to a local pipe. Everything else (live ports, any
 * non-loopback host such as api.anthropic.com, opencode, deepseek) fails the
 * connection with an error that names the fix.
 *
 * Live ports: 8766 slot, 8771 Claude transport + /control, 8779 supervisor,
 * 54370 and 56374 cursor-byok. Extra ports: FLASH_GUARD_PORTS="1,2,3".
 */
import net from "node:net";

const LIVE_PORTS = new Set([8766, 8771, 8779, 54370, 56374]);
for (const p of String(process.env.FLASH_GUARD_PORTS || "").split(",")) {
  const n = Number(p.trim());
  if (Number.isInteger(n) && n > 0) LIVE_PORTS.add(n);
}
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1", "[::1]"]);

function target(args) {
  // net.connect() hands Socket#connect a normalized [options, cb] array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === "object") {
    return { path: first.path, port: Number(first.port), host: String(first.host || "localhost") };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { path: first };
  return { port: Number(first), host: typeof args[1] === "string" ? args[1] : "localhost" };
}

export function verdict({ path, port, host }) {
  if (path) return null;
  const h = String(host || "localhost").toLowerCase();
  if (!LOOPBACK.has(h)) return `non-loopback host ${h}:${port}`;
  if (LIVE_PORTS.has(port)) return `live Flash port ${h}:${port}`;
  return null;
}

const original = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const why = verdict(target(args));
  if (!why) return original.apply(this, args);
  const error = new Error(
    `net-guard: offline proof tried to reach ${why}. ` +
      "Offline proofs must not touch the live engine or the internet. " +
      "If this proof is live on purpose, put `// @proof-kind live` in its header.",
  );
  error.code = "FLASH_NET_GUARD";
  try { process.stderr.write(`${error.message}\n`); } catch { /* stderr closed */ }
  process.nextTick(() => this.destroy(error));
  return this;
};
