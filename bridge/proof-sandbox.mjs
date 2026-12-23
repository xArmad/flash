/**
 * Where an offline proof reads and writes instead of the owner's files. One
 * list for `_run_proofs.mjs` and `_run_one_proof.mjs`: when each kept its own,
 * one of them missed the pid files and neither moved the account folders.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = pathToFileURL(path.join(HERE, "_proof_net_guard.mjs")).href;
/** The only Flash settings a proof takes from its shell; any other is a leftover. */
const HANDED_IN = new Set(["FLASH_TYPESCRIPT", "FLASH_GUARD_PORTS"]);
const leftover = (name) => name === "CURSOR_CONVERSATION_ID" || (name.startsWith("FLASH_") && !HANDED_IN.has(name));

/** `env` for a proof that may reach neither the live ports, the internet nor the owner's state. */
export function offlineEnv(sandbox, base = process.env) {
  const inBox = (name) => path.join(sandbox, name);
  const auth = inBox("auth.json");
  writeFileSync(auth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 } }));
  return {
    ...Object.fromEntries(Object.entries(base).filter(([name]) => !leftover(name.toUpperCase()))),
    FLASH_ROOT: path.resolve(HERE, ".."),
    NODE_OPTIONS: `${base.NODE_OPTIONS || ""} --import=${GUARD}`.trim(),
    FLASH_WIRE_LOG: inBox("claude-wire.log"),
    FLASH_CLAUDE_STATE: inBox("claude-desktop-state.json"),
    FLASH_OAUTH_AUTH: auth,
    PI_PIPELINE_LOG: inBox("context-pipeline.log"),
    // The supervisor adopts and respawns the live host through these. A proof
    // that started a host in-process overwrote them twice (2026-11-18).
    FLASH_HOST_PID_FILE: inBox("provider-host.pid"),
    FLASH_SUPERVISOR_PID_FILE: inBox("flash-supervisor.pid"),
    FLASH_CLAUDE_ACCOUNTS: inBox("claude-accounts"),
    FLASH_CLAUDE_ROUTING: inBox("routing.json"),
    FLASH_GO_ROOT: inBox("go-accounts"),
    FLASH_GO_AUTH: inBox("go-auth.json"),
    FLASH_DB: inBox("cursor-byok.db"),
  };
}
