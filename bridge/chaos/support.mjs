/**
 * Shared rig for `_proof_goal_chaos.mjs`.
 *
 * A sandboxed store, a deterministic clock, a local stub judge, and a delivery
 * helper that spawns `goal-hook-entry.mjs` with the exact payload Cursor sends.
 * Nothing here reads or writes the live goal store: every path comes from a
 * temp folder handed in by the proof.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const BRIDGE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** The env a scenario's child processes get: the caller's, minus anything live. */
export function baseEnv() {
  const env = { ...process.env };
  for (const key of [
    "CURSOR_CONVERSATION_ID",
    "CURSOR_CONVERSATIONID",
    "FLASH_GOAL_JUDGE",
    "FLASH_GOAL_JUDGE_TIMEOUT_MS",
    "FLASH_GOAL_MAX_FOLLOWUPS_PER_HOUR",
    "FLASH_GOAL_MAX_LOOPS",
    "FLASH_GOAL_STALL_LIMIT",
  ]) delete env[key];
  return env;
}

/** A fresh store + check history + judge folder, all under one temp directory. */
export function makeSandbox(root, name) {
  const dir = path.join(root, name);
  const goals = path.join(dir, "goals");
  fs.mkdirSync(goals, { recursive: true });
  const checks = path.join(dir, "goal-checks");
  const env = { ...baseEnv(), FLASH_GOAL_DIR: goals, FLASH_GOAL_CHECKS_DIR: checks, FLASH_GOAL_ROOT: dir };
  return { dir, goals, checks, env };
}

/** Point this process's own module state at a sandbox (FLASH_* are read per call). */
export function useSandbox(sb) {
  process.env.FLASH_GOAL_DIR = sb.goals;
  process.env.FLASH_GOAL_CHECKS_DIR = sb.checks;
  process.env.FLASH_GOAL_ROOT = sb.dir;
  // Earlier cells leave these set (the soak raises the hourly cap to measure
  // state instead of the cap). A goal module imported once reads them per call,
  // so an unset value here is a real difference in behaviour, not a leftover.
  process.env.FLASH_GOAL_MAX_FOLLOWUPS_PER_HOUR = "120";
  process.env.FLASH_GOAL_MAX_LOOPS = "25";
  process.env.FLASH_GOAL_STALL_LIMIT = "3";
  process.env.FLASH_GOAL_MAX_AMENDMENTS = "10";
  return sb;
}

/** Seeded PRNG: the same sequence every run. */
export function seeded(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- stub judges ------------------------------------------------------------
let seq = 0;
function judgeDir(sb) {
  const dir = path.join(sb.dir, "judge");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Always the same answer. `verdict` may be an object or a raw string. */
export function fixedJudge(sb, verdict) {
  seq += 1;
  const file = path.join(judgeDir(sb), `fixed-${seq}.mjs`);
  const answer = typeof verdict === "string" ? verdict : JSON.stringify(verdict);
  fs.writeFileSync(
    file,
    `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(${JSON.stringify(answer)}));\n`,
    "utf8",
  );
  return file;
}

/**
 * The Nth judge call answers `verdicts[N]`, the last repeating. The counter is a
 * file, so a scenario can prove a skip spent no judge call.
 */
export function scriptedJudge(sb, verdicts) {
  seq += 1;
  const dir = judgeDir(sb);
  const script = path.join(dir, `script-${seq}.json`);
  const counter = `${script}.count`;
  fs.writeFileSync(script, JSON.stringify(verdicts), "utf8");
  fs.writeFileSync(counter, "0", "utf8");
  const file = path.join(dir, `script-judge-${seq}.mjs`);
  fs.writeFileSync(file, `
import fs from "node:fs";
const list = JSON.parse(fs.readFileSync(${JSON.stringify(script)}, "utf8"));
const counter = ${JSON.stringify(counter)};
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const at = Number(fs.readFileSync(counter, "utf8")) || 0;
  fs.writeFileSync(counter, String(at + 1));
  const answer = list[Math.min(at, list.length - 1)];
  process.stdout.write(typeof answer === "string" ? answer : JSON.stringify(answer));
});
`, "utf8");
  return { file, counter, calls: () => Number(fs.readFileSync(counter, "utf8")) || 0 };
}

/**
 * A judge that reads the turn number out of the prompt and answers for THAT
 * turn. A call-ordered script drifts the moment any turn is not judged (the
 * hourly cap, a pause), so the soak asserts on turns, not on call counts.
 */
export function turnJudge(sb, { metTurn = Infinity, metReason = "done" } = {}) {
  seq += 1;
  const file = path.join(judgeDir(sb), `turn-judge-${seq}.mjs`);
  fs.writeFileSync(file, `
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const seen = [...input.matchAll(/Turn (\\d+):/g)];
  const turn = seen.length ? Number(seen[seen.length - 1][1]) : -1;
  const met = turn >= ${JSON.stringify(metTurn)};
  const reason = met
    ? ${JSON.stringify(metReason)}
    : "turn " + turn + " still open; suite still green";
  process.stdout.write(JSON.stringify({ met, reason }));
});
`, "utf8");
  return file;
}

/** An answer that is prose, not a verdict: what a model does when it ignores JSON. */
export function garbageJudge(sb) {
  return fixedJudge(sb, "Looking at the evidence I would say this is finished, well done.");
}

/** Answers after `ms`, to prove a timeout is survived rather than waited out. */
export function slowJudge(sb, ms, verdict = { met: false, reason: "slow answer" }) {
  seq += 1;
  const file = path.join(judgeDir(sb), `slow-${seq}.mjs`);
  fs.writeFileSync(
    file,
    `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{setTimeout(()=>process.stdout.write(${JSON.stringify(JSON.stringify(verdict))}),${ms});});\n`,
    "utf8",
  );
  return file;
}

// ---- Cursor's delivery ------------------------------------------------------
/**
 * Every key this machine's own stop hook recorded (see events.jsonl), so a
 * scenario cannot pass by omitting one.
 */
export function stopPayload({ chat, generation, status = "completed", loop = 0, roots, transcript = "", session = "sess-chaos", extra = {} }) {
  return {
    conversation_id: chat,
    generation_id: generation,
    model: "chaos-fake-model",
    model_id: "chaos-fake-model-1",
    model_params: {},
    status,
    loop_count: loop,
    session_id: session,
    hook_event_name: "stop",
    cursor_version: "0.0.0-chaos",
    workspace_roots: roots,
    user_email: "chaos@example.invalid",
    transcript_path: transcript,
    ...extra,
  };
}

/** One stop, delivered the way Cursor delivers it: a process, payload on stdin. */
export function deliver(payload, { env, judge, preload, timeoutMs = 120000 } = {}) {
  const started = Date.now();
  const childEnv = { ...(env || process.env) };
  if (judge) childEnv.FLASH_GOAL_JUDGE = `${process.execPath} ${judge}`;
  if (preload) childEnv.NODE_OPTIONS = `${childEnv.NODE_OPTIONS || ""} --import ${pathToFileURL(preload).href}`.trim();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(BRIDGE, "goal-hook-entry.mjs")], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      resolve({ timedOut: true, json: null, code: null, stdout, stderr, ms: Date.now() - started });
    }, timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("exit", (code) => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(stdout.trim().split(/\r?\n/).filter(Boolean).pop()); } catch { /* not JSON */ }
      resolve({ timedOut: false, json, code, stdout, stderr, ms: Date.now() - started });
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

/** `goal.mjs` exactly as the `/goal` command runs it. */
export function goalCli(args, { env, input = "", cwd } = {}) {
  const res = spawnSync(process.execPath, [path.join(BRIDGE, "goal.mjs"), ...args], {
    env: env || process.env,
    input,
    cwd,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  return { code: res.status, stdout: String(res.stdout || "").trim(), stderr: String(res.stderr || "").trim() };
}

/** The `/goal` command path: `set-any pending`, with Cursor's exported chat id. */
export function startViaCommand(sb, condition, { chat = "", env = {}, cwd } = {}) {
  const childEnv = { ...sb.env, ...env };
  if (chat) childEnv.CURSOR_CONVERSATION_ID = chat;
  return goalCli(["set-any", "pending", condition], { env: childEnv, cwd });
}

/** A transcript that grows the way Cursor's does, with its end-of-turn marker. */
export function transcriptFor(sb, chat) {
  const dir = path.join(sb.dir, "transcripts");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${chat}.jsonl`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, "", "utf8");
  let turn = 0;
  return {
    file,
    appendTurn(text, status = "success", reason = "") {
      turn += 1;
      const ended = { type: "turn_ended", status };
      // Cursor records an owner Stop as `status: "error"` plus a reason such as
      // "User aborted request". Without the reason an abort is indistinguishable
      // from an interruption, so the fixture must be able to say which it is.
      if (reason) ended.error = reason;
      const rows = [
        { role: "user", message: { content: [{ type: "text", text: `do step ${turn}` }] } },
        { role: "assistant", message: { content: [{ type: "text", text }] } },
        ended,
      ];
      fs.appendFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
      return turn;
    },
    truncateMidRow() {
      const raw = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, raw.slice(0, Math.max(0, raw.length - 25)), "utf8");
    },
    remove() { fs.rmSync(file, { force: true }); },
  };
}

// ---- measuring --------------------------------------------------------------
export function bytesIn(dir) {
  let total = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try { total += entry.isDirectory() ? bytesIn(full) : fs.statSync(full).size; } catch { /* vanished */ }
  }
  return total;
}

export const storeBytes = (sb) => bytesIn(sb.goals) + bytesIn(sb.checks);

export function injections(sb, chat) {
  // The ledger lives inside the goal store, at `<goal dir>/.hook/injected.log`.
  let rows = [];
  try { rows = fs.readFileSync(path.join(sb.goals, ".hook", "injected.log"), "utf8").split(/\r?\n/).filter(Boolean); } catch { return 0; }
  return rows.filter((row) => row.split("\t")[1] === chat).length;
}

export function events(sb) {
  let raw = "";
  for (const name of ["events.jsonl.1", "events.jsonl"]) {
    try { raw += `${fs.readFileSync(path.join(sb.goals, name), "utf8")}\n`; } catch { /* not there */ }
  }
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

export function goalFiles(sb) {
  // `delivery.json` is the store's own hook-delivery proof, not a chat's goal.
  try { return fs.readdirSync(sb.goals).filter((n) => n.endsWith(".json") && n !== "delivery.json").sort(); } catch { return []; }
}

/**
 * A preload that makes every write under the goal store fail with ENOSPC, the
 * way a full disk does. Reads still work, so the failure lands mid-write, not
 * at import time.
 */
export function fullDiskPreload(sb) {
  const file = path.join(sb.dir, "full-disk.mjs");
  fs.writeFileSync(file, `
import fs from "node:fs";
const root = ${JSON.stringify(sb.goals.replace(/\\/g, "/").toLowerCase())};
const under = (target) => {
  try {
    const p = typeof target === "string" ? target : target?.path ?? String(target);
    return String(p).replace(/\\\\/g, "/").toLowerCase().startsWith(root);
  } catch { return false; }
};
const boom = (name) => Object.assign(new Error("ENOSPC: no space left on device, " + name), { code: "ENOSPC" });
for (const name of ["writeFileSync", "appendFileSync", "mkdirSync", "renameSync", "rmSync", "copyFileSync"]) {
  const original = fs[name];
  if (typeof original !== "function") continue;
  fs[name] = function guarded(...args) {
    if (under(args[0])) throw boom(name);
    return original.apply(this, args);
  };
}
`, "utf8");
  return file;
}
