/**
 * Run every bridge proof with a per-proof timeout.
 *
 * The earlier attempt put 90 proofs in one shell loop with no bound. One slow
 * proof could hold the turn open, and a failure was indistinguishable from a
 * hang. This runs them sequentially, kills a child that exceeds the bound, and
 * reports the exit code and last line for each.
 *
 * Proofs are classified by what they touch, because a blind loop ran three
 * that can end the live chat: a live-slot proof is a real model turn on 8766
 * (needs a bound well above a model turn, and costs a Go call), and a switch
 * proof restarts the slot or rewrites the auth file. `--offline` runs only the
 * ones that touch neither; that is the default set to run inside a reply.
 *
 * Run: node _run_proofs.mjs [--offline|--live|--all] [--timeout=15000] [--only=substr] [--skip=a,b]
 *
 * §74 2026-11-07: two changes after an "offline" run reached the live engine.
 *   1. A proof can state its kind in its header: `@proof-kind offline|live|
 *      switch|state|manual`. The header wins over the regex guess below.
 *   2. Offline proofs run under _proof_net_guard.mjs (NODE_OPTIONS --import,
 *      inherited by every node child a proof spawns). A misclassified proof
 *      now fails with GUARD instead of touching the live slot or the internet.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const timeoutArg = args.find((arg) => arg.startsWith("--timeout="));
const onlyArg = args.find((arg) => arg.startsWith("--only="));
const skipArg = args.find((arg) => arg.startsWith("--skip="));
const minFreeArg = args.find((arg) => arg.startsWith("--min-free-mb="));
const mode = args.includes("--all") ? "all" : args.includes("--live") ? "live" : "offline";
const timeout = Number(timeoutArg?.split("=")[1] || (mode === "offline" ? 15_000 : 180_000));
const only = onlyArg ? onlyArg.split("=")[1] : "";
const skip = skipArg ? skipArg.split("=")[1].split(",").filter(Boolean) : [];
const force = args.includes("--force");
const minFreeMb = Number(minFreeArg?.split("=")[1] || 1500);

// Memory preflight. 2026-11-01 OOM wave: a 3.2 GB leaked `next dev` on the box
// (unrelated project) left ~3.4 GB free; piling sequential node forks on top
// via a raw PowerShell spawn-loop pushed Chromium renderers over the Windows
// low-memory killer and closed every Cursor window at once. Refuse to add load
// when the host is already tight. `--force` opts out, `--min-free-mb=N` tunes.
const freeMb = Math.round(os.freemem() / 1024 / 1024);
if (freeMb < minFreeMb && !force) {
  console.error(
    `preflight: free RAM ${freeMb} MB below threshold ${minFreeMb} MB. ` +
      `A foreign process may be leaking (check top node procs). ` +
      `Rerun with --force or --min-free-mb=<N> to override.`,
  );
  process.exit(2);
}
console.log(`preflight: free RAM ${freeMb} MB (threshold ${minFreeMb} MB)${force ? " [--force]" : ""}`);

// Any proof that opens a socket to the bridge slot (`:8766` legacy,
// `:8771` current live transport) or straight to Anthropic (`claude.ai`,
// `api.anthropic.com`) is live. Default offline mode skips these.
const LIVE = /:(8766|8771)|claude\.ai|api\.anthropic\.com/;
// These end the reply that reads them: a slot restart, the switch script, the
// shared login file, a process kill.
const SWITCH = /restart-slot|flash\.ps1|auth\.json|state\.vscdb|taskkill|Stop-Process/;
// Takes a session file on the command line, so it cannot run unattended.
const MANUAL = /process\.argv\.slice\(2\)/;
// Reads the real account store or Windows DPAPI state. Its result depends on
// the live machine, not on the code in this tree.
const STATE = /go-accounts|claude-accounts\.mjs/;

const KIND_HEADER = /@proof-kind\s+(offline|live|switch|state|manual)\b/;
// §74: a proof that boots real the engine workers needs longer than the default
// bound (_proof_s74_slot_offline: 39 s). It states its own floor in the
// header (`@proof-timeout 90000`); an explicit --timeout still wins.
const TIMEOUT_HEADER = /@proof-timeout\s+(\d+)\b/;

function timeoutFor(name) {
  if (timeoutArg) return timeout;
  const declared = TIMEOUT_HEADER.exec(readFileSync(path.join(here, name), "utf8").slice(0, 4000));
  return declared ? Math.max(timeout, Number(declared[1])) : timeout;
}

function classify(name) {
  const text = readFileSync(path.join(here, name), "utf8");
  const declared = KIND_HEADER.exec(text.slice(0, 4000));
  if (declared) return declared[1];
  if (MANUAL.test(text)) return "manual";
  if (SWITCH.test(text)) return "switch";
  if (LIVE.test(text)) return "live";
  if (STATE.test(text)) return "state";
  return "offline";
}

const files = readdirSync(here)
  .filter((name) => name.startsWith("_proof_") && name.endsWith(".mjs"))
  .filter((name) => !only || name.includes(only))
  .filter((name) => !skip.some((part) => name.includes(part)))
  .sort();
const chosen = files.filter((name) => {
  const kind = classify(name);
  if (mode === "all") return kind !== "manual";
  if (mode === "live") return kind === "live" || kind === "switch";
  return kind === "offline";
});
const counts = {};
for (const name of files) {
  const kind = classify(name);
  counts[kind] = (counts[kind] || 0) + 1;
}
console.log(`mode=${mode} proofs=${chosen.length} of ${files.length} ${JSON.stringify(counts)}`);

const guardImport = `--import=${pathToFileURL(path.join(here, "_proof_net_guard.mjs")).href}`;
/**
 * §178 2026-11-18: proofs that take an argument from the runner. The engine
 * swap proof refuses to start without `--sandbox` (it replaces process and
 * binary side effects with fakes), and a bare offline run would only ever see
 * its refusal. Naming the flag here keeps `--offline` meaningful without
 * weakening the refusal: the proof still checks its sandbox before acting.
 */
const PROOF_ARGS = {
  "_proof_swap_engine_idle.mjs": ["--sandbox"],
};
// §74: offline proofs write their logs/state into a temp folder, never into
// the live claude-wire.log / claude-desktop-state.json / context-pipeline.log,
// and see a fake OAuth token instead of the owner's.
const sandbox = mkdtempSync(path.join(os.tmpdir(), "flash-proofs-"));
const fakeAuth = path.join(sandbox, "auth.json");
writeFileSync(fakeAuth, JSON.stringify({ anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 } }));
const offlineEnv = {
  FLASH_WIRE_LOG: path.join(sandbox, "claude-wire.log"),
  FLASH_CLAUDE_STATE: path.join(sandbox, "claude-desktop-state.json"),
  FLASH_OAUTH_AUTH: fakeAuth,
  PI_PIPELINE_LOG: path.join(sandbox, "context-pipeline.log"),
  // 2026-11-18: provider-host.mjs writes `provider-host.pid`, the file the
  // supervisor adopts and respawns the LIVE host through. An offline proof that
  // started the host in-process overwrote it with a short-lived proof pid (two
  // runs of _proof_host_transport_liveness did this to the live host 28968).
  // The proof now refuses to run without this, and the runner points it at the
  // sandbox.
  FLASH_HOST_PID_FILE: path.join(sandbox, "provider-host.pid"),
  FLASH_SUPERVISOR_PID_FILE: path.join(sandbox, "flash-supervisor.pid"),
};
const results = [];
for (const file of chosen) {
  const started = Date.now();
  const kind = classify(file);
  const env = { ...process.env };
  if (kind === "offline") {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS || ""} ${guardImport}`.trim();
    Object.assign(env, offlineEnv);
  }
  const child = spawn(process.execPath, [file, ...(PROOF_ARGS[file] || [])], {
    cwd: here,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
  }, timeoutFor(file));
  const code = await new Promise((resolve) => child.on("exit", (value) => resolve(value)));
  clearTimeout(timer);
  const tail = output
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-1)[0] || "";
  const guardHit = /net-guard: offline proof tried to reach ([^.]+)\./.exec(output);
  results.push({
    file,
    code,
    timedOut,
    guard: guardHit ? guardHit[1] : "",
    ms: Date.now() - started,
    tail: (guardHit ? `blocked: ${guardHit[1]}` : tail).slice(0, 160),
    // §103: a one-line tail hid which assertion failed when a proof was
    // timing-sensitive. Keep the diagnosis, not just the final count.
    detail: output.slice(-8000),
  });
}

/** A proof that ABORTS or SKIPs on purpose is not a failure. */
function selfSkippedProof(result) {
  if (result.code !== 2 || result.timedOut) return false;
  return /\b(ABORT|SKIP)\b/.test(`${result.stdout || ""}\n${result.stderr || ""}`);
}
const skipped = results.filter(selfSkippedProof);
const failed = results.filter((result) => !selfSkippedProof(result) && (result.timedOut || result.code !== 0));
for (const result of results) {
  // Reporting a self-abort as red made a clean clone look broken for reasons the
  // clone cannot control: a proof that refuses to touch a real process, or whose
  // subject (the gitignored Rust sibling) is absent, has nothing to assert here.
  const out = `${result.stdout || ""}\n${result.stderr || ""}`;
  const selfSkipped = selfSkippedProof(result);
  const state = result.timedOut
    ? "TIMEOUT"
    : result.code === 0
      ? "ok"
      : selfSkipped
        ? "skip"
        : result.guard ? "GUARD" : `exit ${result.code}`;
  console.log(`${state.padEnd(8)} ${String(result.ms).padStart(6)}ms  ${result.file}`);
  if (state !== "ok" && result.tail) console.log(`         ${result.tail}`);
  if (state !== "ok" && result.detail) console.log(result.detail.trimEnd());
}
if (skipped.length) console.log(`skipped: ${skipped.length} (self-abort: subject absent or unsafe to run here)`);
console.log(`proofs: ${results.length - failed.length - skipped.length}/${results.length - skipped.length} passed`);
try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* a child may still hold a file */ }
process.exit(failed.length ? 1 : 0);
