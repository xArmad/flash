#!/usr/bin/env node
/**
 * Put a prompt into a Cursor chat without touching the owner's keyboard or mouse.
 *
 * Owner, 2026-10-26: "Why the hell is typing into the window forbidden? I never
 * suggested anything like that ... Plus you can inject into cursor, you don't
 * need to take control of my keyboard or mouse." The line in the plan and in
 * `docs/OFF-TRACK-2026-10-25.md` that banned typing into this window was the
 * agent's own rule and is withdrawn. This file is the replacement.
 *
 * How it works, and why it is not UI automation:
 *
 * 1. A row is appended to the StudioMirror inbox
 *    (`%LOCALAPPDATA%\StudioMirror\cursor-prompt-inbox-v3.jsonl`).
 * 2. The `studio-mirror.studio-mirror-cursor-bridge` extension in every open
 *    Cursor window watches that file. The window whose workspace folder is the
 *    requested project (or a child of it) claims the row by creating
 *    `cursor-prompt-claims\<id>.json` with `wx`.
 * 3. That extension calls `workbench.action.chat.open` with
 *    `{ query, autoSubmit, skipFocus: true, openInNewTab }`.
 * 4. `skipFocus: true` is the important field: Cursor creates the composer and
 *    submits it without focusing it. No `SetForegroundWindow`, no `SendKeys`,
 *    no `mouse_event`, no click on the send arrow.
 *
 * A chat is a new turn. That is the point: this is how a live test is started
 * in a real Cursor window. It is not a retry of the turn that is already open,
 * because a new composer is a new session key.
 *
 * Usage:
 *   node cursor-inject.mjs --project C:\Users\armad\Documents\flash-testbed \
 *     --text "Reply with exactly MARK. Do not use tools."
 *
 * Options:
 *   --project <dir>    Workspace folder the row is for. Default: cwd.
 *   --text <text>      Prompt text. Or use --text-file <path>.
 *   --text-file <path> Read the prompt from a UTF-8 file.
 *   --composer <id>    Continue that composer instead of opening a new tab.
 *   --same-tab         Open in the current tab instead of a new one.
 *   --no-submit        Put the text in the composer but do not send it.
 *   --timeout <ms>     How long to wait for the claim and the session. Default: 60000.
 *   --require-effort   Refuse the run unless the session level matches (off, low, high, max).
 *   --list             Print live bridge windows and exit.
 *
 * The output is always one JSON object.
 *
 * Exit codes: 0 opened (or --no-submit accepted), 1 no window claimed in time,
 * 3 claimed but no Pi session started, 4 started at a different effort than
 * --require-effort, 64 bad arguments.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const STATE_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "StudioMirror",
);
const INBOX = path.join(STATE_DIR, "cursor-prompt-inbox-v3.jsonl");
const CLAIMS_DIR = path.join(STATE_DIR, "cursor-prompt-claims");
const WINDOWS_DIR = path.join(STATE_DIR, "cursor-bridge-windows");

function parseArgs(argv) {
  const out = { _: [] };
  const takesValue = new Set([
    "project",
    "text",
    "text-file",
    "composer",
    "timeout",
    "session-dir",
    "require-effort",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (takesValue.has(key)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`--${key} needs a value`);
      }
      out[key] = value;
      i += 1;
      continue;
    }
    out[key] = true;
  }
  return out;
}

function normalize(p) {
  try {
    return path
      .resolve(String(p || ""))
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  } catch {
    return "";
  }
}

function folderIsProjectOrChild(folder, root) {
  const f = normalize(folder);
  const r = normalize(root);
  if (!f || !r) return false;
  return f === r || f.startsWith(`${r}/`);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM";
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Live extension-host windows, newest beat first. Stale pid files are ignored. */
function liveWindows() {
  let names = [];
  try {
    names = fs.readdirSync(WINDOWS_DIR).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const rows = [];
  for (const name of names) {
    const full = path.join(WINDOWS_DIR, name);
    const j = readJson(full);
    if (!j || !pidAlive(Number(j.pid))) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch {
      continue;
    }
    rows.push({
      file: full,
      pid: Number(j.pid),
      windowId: j.windowId,
      listening: j.listening === true,
      folders: Array.isArray(j.workspaceFolders) ? j.workspaceFolders : [],
      autosubmitPatch: j.autosubmitPatch || "unknown",
      lastOpenAt: j.lastOpenAt || null,
      mtimeMs,
    });
  }
  return rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function matchingWindows(root) {
  return liveWindows().filter((w) =>
    w.folders.some((folder) => folderIsProjectOrChild(folder, root)),
  );
}

/** The effort, model, and stop reason the session recorded, if any. */
function readSessionMeta(file) {
  let body;
  try {
    body = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const meta = {};
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    // `thinking_level_change` is written when the worker starts, before the
    // first assistant row, and it is the authoritative record of the effort the
    // slot actually applied. An assistant row also carries the level, but it
    // arrives later; a caller that checks Max must not read a null in that gap.
    if (row?.type === "thinking_level_change" && row.thinkingLevel) {
      meta.thinkingLevel = row.thinkingLevel;
      continue;
    }
    if (row?.type !== "message" || row?.message?.role !== "assistant") continue;
    if (row.message.thinkingLevel) meta.thinkingLevel = row.message.thinkingLevel;
    if (row.message.model) meta.model = row.message.model;
    if (row.message.provider) meta.provider = row.message.provider;
    if (row.message.stopReason) meta.stopReason = row.message.stopReason;
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

/** True when a user message in this session file carries the prompt. */
function sessionContainsPrompt(file, needle) {
  let body;
  try {
    body = fs.readFileSync(file, "utf8");
  } catch {
    return false;
  }
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.type !== "message" || row?.message?.role !== "user") continue;
    const text = (Array.isArray(row.message.content) ? row.message.content : [])
      .map((part) => (part?.type === "text" ? String(part.text || "") : ""))
      .join("");
    if (text.includes(needle)) return true;
  }
  return false;
}

/**
 * A session file changed after the queue row whose user message contains the
 * prompt. A new composer always creates a new file, so files that existed
 * before the row are skipped unless the caller is continuing a composer; this
 * keeps the current chat's growing transcript out of the poll.
 */
function findStartedSession(dir, sinceMs, needle, preexisting, allowExisting) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return null;
  }
  for (const name of names) {
    if (!allowExisting && preexisting.has(name)) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      continue;
    }
    if (st.mtimeMs < sinceMs) continue;
    if (!sessionContainsPrompt(full, needle)) continue;
    return { name, file: full, mtime: st.mtime.toISOString() };
  }
  return null;
}

function waitFor(predicate, timeoutMs, everyMs = 250) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch {
        value = undefined;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(null);
        return;
      }
      setTimeout(tick, everyMs);
    };
    tick();
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(
      "usage: node cursor-inject.mjs --project <dir> --text <prompt> " +
        "[--composer <id>] [--same-tab] [--no-submit] [--timeout <ms>] [--list]\n",
    );
    return 0;
  }

  if (args.list) {
    const rows = liveWindows().map((w) => ({
      pid: w.pid,
      listening: w.listening,
      folders: w.folders,
      autosubmitPatch: w.autosubmitPatch,
      lastOpenAt: w.lastOpenAt,
    }));
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }

  const projectRoot = path.resolve(args.project || process.cwd());
  const text =
    typeof args.text === "string"
      ? args.text
      : typeof args["text-file"] === "string"
        ? fs.readFileSync(path.resolve(args["text-file"]), "utf8")
        : "";
  if (!text.trim()) {
    process.stderr.write("cursor-inject: --text or --text-file is required\n");
    return 64;
  }

  const timeoutMs = Number(args.timeout || 60000);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    process.stderr.write("cursor-inject: --timeout must be at least 1000 ms\n");
    return 64;
  }

  // The workbench command that opens the composer has no model or effort
  // field, so the level comes from the picker that is already selected in that
  // window. That is not a reason to edit the installed workbench and reload,
  // which would end the reply that asked for the agent. Instead the caller
  // states the level it needs and this tool refuses to call a run proven at a
  // lower one. The session file records the level the worker actually applied.
  const requireEffort =
    typeof args["require-effort"] === "string"
      ? args["require-effort"].trim().toLowerCase()
      : "";
  if (
    requireEffort &&
    !["off", "low", "high", "max"].includes(requireEffort)
  ) {
    process.stderr.write(
      "cursor-inject: --require-effort must be off, low, high, or max\n",
    );
    return 64;
  }

  const composerId =
    typeof args.composer === "string" && args.composer.trim()
      ? args.composer.trim()
      : undefined;
  const autoSubmit = args["no-submit"] !== true;
  const openInNewTab = composerId ? false : args["same-tab"] !== true;

  // The workbench command cannot carry a level, so state it in the first user
  // message as a plain line. `pi-cursor-bridge.ts` reads this marker in
  // `before_agent_start`, raises Pi's level before the model call, and removes
  // the line in its `context` handler so the provider never sees it. A new
  // composer's worker reads that file from disk at spawn: no reload needed.
  // Bracketed markers are not used: `chat.open` treats `[[…]]` as a reference
  // and does not submit, which is how the first probe got stuck in a composer.
  let promptText = text;
  if (requireEffort && autoSubmit && !/^flash effort:/im.test(promptText)) {
    promptText = `Flash effort: ${requireEffort}\n${promptText}`;
  }

  const sessionDir = path.resolve(
    args["session-dir"] ||
      path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions"),
  );
  const needle = promptText.trim().slice(0, 240);
  // Capture the set before the row is queued, so a session that starts in the
  // gap between the claim and this read cannot be mistaken for an old file.
  let preexisting = new Set();
  try {
    preexisting = new Set(
      fs.readdirSync(sessionDir).filter((n) => n.endsWith(".jsonl")),
    );
  } catch {
    /* no session dir: the claim is the only signal */
  }

  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(CLAIMS_DIR, { recursive: true });
  if (!fs.existsSync(INBOX)) fs.writeFileSync(INBOX, "", "utf8");

  const id = crypto.randomUUID();
  const queuedAt = new Date().toISOString();
  const row = {
    id,
    projectRoot,
    text: promptText,
    autoSubmit,
    openInNewTab,
  };
  if (composerId) row.composerId = composerId;

  const candidates = matchingWindows(projectRoot);
  if (candidates.length === 0) {
    process.stderr.write(
      `cursor-inject: no live Cursor window has ${projectRoot} as its workspace. ` +
        "The row is still queued; a window that opens that folder later will take it.\n",
    );
  }

  fs.appendFileSync(INBOX, `${JSON.stringify(row)}\n`, "utf8");

  const claimFile = path.join(CLAIMS_DIR, `${id}.json`);
  const claim = await waitFor(() => readJson(claimFile), timeoutMs);
  if (!claim) {
    const out = {
      ok: false,
      id,
      projectRoot,
      queuedAt,
      error: "no-claim",
      note: "No Cursor window claimed the row before the timeout.",
      candidates,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 1;
  }

  const claimantPid = Number(claim.pid);

  // The window's `lastOpenAt` field is overwritten by its 10-second heartbeat,
  // so it cannot be the durable signal. The slot's Pi session is durable: a new
  // session file whose user message carries the prompt is the started turn.
  const sinceMs = Date.parse(queuedAt) - 2000;
  const started =
    autoSubmit && fs.existsSync(sessionDir)
      ? await waitFor(
          () =>
            findStartedSession(
              sessionDir,
              sinceMs,
              needle,
              preexisting,
              Boolean(composerId),
            ),
          timeoutMs,
        )
      : null;

  // The session exists before the first token. A new composer's worker first
  // records the picker's level, then the effort marker raises it, so wait for
  // the level that was required rather than the first one written.
  let meta = null;
  if (started) {
    const deadline = Date.now() + Math.min(15000, timeoutMs);
    while (Date.now() < deadline) {
      meta = readSessionMeta(started.file);
      const settled = requireEffort
        ? meta?.thinkingLevel === requireEffort || Boolean(meta?.stopReason)
        : Boolean(meta?.thinkingLevel || meta?.stopReason);
      if (settled) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  // A claim is not a started turn. When the caller asked for a submit, the
  // only durable proof is a new session whose user message carries the prompt;
  // a missing session directory is not that proof, so it is a failure with a
  // note rather than a quiet success. `--no-submit` is the way to accept a
  // composer with text and no turn.
  const ok = Boolean(started) || !autoSubmit;
  const effortMismatch =
    Boolean(started) &&
    Boolean(requireEffort) &&
    meta?.thinkingLevel !== requireEffort;
  const out = {
    ok: ok && !effortMismatch,
    id,
    projectRoot,
    queuedAt,
    autoSubmit,
    composerId: composerId || null,
    openInNewTab,
    claimedBy: {
      windowId: claim.windowId ?? null,
      pid: claimantPid,
      claimedAt: claim.claimedAt ?? null,
      workspaceFolders: claim.workspaceFolders ?? [],
    },
    started: started
      ? { session: started.name, file: started.file, at: started.mtime }
      : null,
    effort: meta?.thinkingLevel || null,
    requiredEffort: requireEffort || null,
    model: meta?.model || null,
    provider: meta?.provider || null,
    stopReason: meta?.stopReason || null,
    sessionDir,
    error: effortMismatch
      ? "effort-mismatch"
      : ok
        ? undefined
        : "claimed-but-no-session",
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);

  if (effortMismatch) {
    process.stderr.write(
      `cursor-inject: the composer started at effort ${meta?.thinkingLevel || "unknown"}, ` +
        `not ${requireEffort}. The picker in that window decides the level for a ` +
        "new composer. Set the picker, then run this again; a workbench patch " +
        "would need a window reload.\n",
    );
    return 4;
  }
  if (!ok) {
    process.stderr.write(
      "cursor-inject: the window claimed the row but no Pi session started with " +
        "that prompt. Check that the chat-open autosubmit patch is applied in " +
        "that window, and that the slot is up.\n",
    );
    return 3;
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`cursor-inject: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
