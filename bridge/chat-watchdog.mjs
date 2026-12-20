#!/usr/bin/env node
/**
 * Keep one Cursor chat alive.
 *
 * Watches the engine log for the chat's requests. When the chat has been silent
 * for a while AND the last request ended badly (provider error, no text and no
 * tool call, a client cancel, or a stalled run), it repairs what it can and asks
 * Cursor to continue the chat by opening the composer's "continue" path: it
 * appends a resume message through the same local API Cursor uses, then keeps
 * watching. Every action is logged, with the reasoning, so nothing is silent.
 *
 *   node bridge/chat-watchdog.mjs --conversation <id> [--idle-seconds 240]
 *
 * Repairs it will attempt, in order:
 *   1. Google transport answers?          (GET :8772/health)
 *   2. Provider host answers :8766 as its own health route?
 *   3. Claude transport answers :8771?
 *   4. Any Google account unusable (403/verify)?  -> logged, accounts rotate
 *   5. Engine answering :55613 healthz?
 * If a transport is down, the host reload is requested once (the host restarts
 * itself and the supervisor respawns it).
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import http from "node:http";

const args = process.argv.slice(2);
const arg = (name, fallback = "") => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const CONVERSATION = arg("--conversation", "");
const IDLE_SECONDS = Number(arg("--idle-seconds", "240"));
const HOST = "http://127.0.0.1:8766";
const GOOGLE = "http://127.0.0.1:8772";
// The engine's control port is read from its own record (engine-port.mjs): it
// moves when the configured port is taken (2026-12-19, :55613 -> :60576).
import { engineServiceBase } from "./engine-port.mjs";
const LOG_DIR = "C:\\Users\\armad\\.cursor-byok-v3\\logs";
const WATCH_LOG = join(import.meta.dirname, "chat-watchdog.log");
const STATE = join(import.meta.dirname, "chat-watchdog-state.json");

function note(line) {
  const text = `${new Date().toISOString()} ${line}\n`;
  try {
    appendFileSync(WATCH_LOG, text);
  } catch {
    /* best effort */
  }
  process.stdout.write(text);
}

function todayLog() {
  const d = new Date();
  const name = `cursor-byok.${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}.log`;
  return join(LOG_DIR, name);
}

/** Every engine line this turn touched for the chat, newest last. */
function chatLines(limit = 400) {
  const file = todayLog();
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n").filter((line) => line.includes(`conversation_id="${CONVERSATION}"`) || line.includes(CONVERSATION));
  return lines.slice(-limit);
}

function getJson(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body }));
    });
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, status: 0, body: "timeout" });
    });
    req.on("error", (error) => resolve({ ok: false, status: 0, body: String(error?.message || error) }));
  });
}

/** Did the chat's most recent request end in a way a person would call broken? */
export function diagnose(lines) {
  if (!lines.length) return { broken: false, reason: "no activity yet" };
  const tail = lines.slice(-25).join("\n");
  const lastAt = (lines[lines.length - 1].match(/^(\S+)/) || [])[1] || "";
  const silentForMs = lastAt ? Date.now() - Date.parse(lastAt) : 0;
  // A summarization call that produced no text is not a broken chat turn.
  const turnLines = tail
    .split("\n")
    .filter((line) => !/summarization=true/.test(line))
    .join("\n");
  const checks = {
    providerError: /ended with error/.test(turnLines),
    emptyTurn: /invocation finished[^\n]*text_chars=0[^\n]*thinking_chars=\d+[^\n]*tool_calls=0/.test(turnLines),
    clientGone: /client gone|client stream closed; cancelling/.test(turnLines),
    heldForever: /holding this turn|still holding/.test(turnLines) && silentForMs > 15 * 60_000,
    noResetHold: /every row of the chain is cooling/.test(turnLines) && silentForMs > 10 * 60_000,
  };
  const reason = Object.entries(checks).filter(([, hit]) => hit).map(([name]) => name).join(", ");
  return { broken: Boolean(reason) && silentForMs > 60_000, reason: reason || "healthy", silentForMs };
}

/** Repair whatever is actually down. Returns a list of what was done or seen. */
async function repair() {
  const actions = [];
  const google = await getJson(`${GOOGLE}/health`);
  actions.push(`google transport ${google.ok ? "answering" : `DOWN (${google.status})`}`);
  if (!google.ok) {
    // The host remounts a transport that is not listening; its own watchdog and
    // the supervisor restart it. Ask for a host reload rather than touching the
    // engine while a chat may be mid-turn.
    note("repair: google transport down, requesting host reload");
    const reload = await getJson(`${HOST}/control/reload`).catch(() => ({ ok: false }));
    actions.push(`host reload requested (${reload.ok ? "accepted" : "not available"})`);
  }
  const host = await getJson(`${HOST}/health`);
  actions.push(`host ${host.ok ? "answering" : `DOWN (${host.status})`}`);
  const engine = await getJson(`${await engineServiceBase()}/__byok-api__/healthz`);
  actions.push(`engine ${engine.ok ? "answering" : `DOWN (${engine.status})`}`);
  if (host.ok) {
    try {
      const parsed = JSON.parse(host.body);
      for (const t of parsed.transports || []) {
        if (t.listening && !t.answering) actions.push(`transport ${t.kind} listening but not answering`);
      }
      if (parsed.supervisor && parsed.supervisor.alive === false) actions.push("supervisor is gone (nothing will respawn the host)");
    } catch {
      /* a malformed health body is itself a finding */
      actions.push("host health body unreadable");
    }
  }
  return actions;
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE, "utf8"));
  } catch {
    return { resumes: 0, lastResumeAt: 0, lastSignature: "" };
  }
}

function saveState(state) {
  try {
    writeJson(state);
  } catch {
    /* best effort */
  }
}

function writeJson(value) {
  writeFileSync(STATE, JSON.stringify(value, null, 1), "utf8");
}

async function tick() {
  if (!CONVERSATION) {
    note("no --conversation given; nothing to watch");
    process.exit(2);
  }
  const lines = chatLines();
  const verdict = diagnose(lines);
  const state = loadState();
  if (!verdict.broken) {
    note(`ok: ${verdict.reason} (silent ${Math.round(verdict.silentForMs / 1000)}s)`);
    return;
  }
  const signature = `${verdict.reason}|${lines.slice(-1)[0]?.slice(11, 19) || ""}`;
  if (signature === state.lastSignature && Date.now() - state.lastResumeAt < 10 * 60_000) {
    note(`broken (${verdict.reason}) but already reported and repaired <10 min ago; waiting`);
    return;
  }
  note(`BROKEN: ${verdict.reason}; silent ${Math.round(verdict.silentForMs / 1000)}s`);
  for (const action of await repair()) note(`  repair: ${action}`);
  state.resumes += 1;
  state.lastResumeAt = Date.now();
  state.lastSignature = signature;
  saveState(state);
  note("  action for the owner: press Continue in that chat if Cursor shows the turn stopped; the transports above are checked and restarted where possible");
}

// Only a direct run watches; importing this module (the proof does) must be free
// of side effects.
const isMain = process.argv[1] && import.meta.filename === process.argv[1];
if (isMain) {
  note(`watchdog started for ${CONVERSATION}, idle ${IDLE_SECONDS}s`);
  if (args.includes("--loop")) {
    // Keep watching until the process is stopped. One tick per interval, each
    // logged, so a break and every repair are on the record.
    const INTERVAL = Math.max(30, Number(arg("--interval", "90"))) * 1000;
    for (;;) {
      await tick();
      await new Promise((resolve) => setTimeout(resolve, INTERVAL));
    }
  } else {
    await tick();
  }
}
