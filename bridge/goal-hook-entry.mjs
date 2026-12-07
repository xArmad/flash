#!/usr/bin/env node
/**
 * The `/goal` Stop hook, as Cursor calls it.
 *
 * Cursor runs command hooks listed in `.cursor/hooks.json`:
 *   { "version": 1, "hooks": { "stop": [ { "command": "...", "timeout": 120 } ] } }
 * and each script may return a `followup_message`, which becomes the next turn
 * (see the local agent's stop handler). That is Claude Code's `/goal` half:
 * after each turn a judge checks the condition, and if it is not met the
 * session starts another turn instead of stopping.
 *
 * This wrapper is deliberately tiny so it can be pointed at by a hook:
 *   1. reads the hook payload JSON on stdin (the conversation id and the turn),
 *   2. finds the active goal: this conversation first, then a goal marked
 *      global (FLASH_GOAL_GLOBAL=1 / `goal.mjs set-any`), so a goal set from the
 *      IDE is judged in any conversation it is running in,
 *   3. delegates to goal-hook.mjs runOnce (judge, record, follow-up),
 *   4. prints exactly one JSON object: {"followup_message": "..."} or {}.
 *
 * Exit code is always 0: a hook must never break a chat.
 */
import { runOnce } from "./goal-hook.mjs";

let payload = {};
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw) {
    try { payload = JSON.parse(raw); } catch { payload = raw; }
  }
} catch { payload = {}; }

function conversationIds(p) {
  if (typeof p === "string") return [];
  const ids = [];
  for (const key of ["conversation_id", "conversationId", "conversation", "chat_id", "session_id"]) {
    const v = p?.[key];
    if (typeof v === "string" && v) ids.push(v);
    if (v && typeof v === "object" && typeof v.id === "string") ids.push(v.id);
  }
  return ids;
}

/** The goal to judge: the conversation's own, else the global fallback. */
async function pickGoal(ids) {
  const { readGoal } = await import("./goal.mjs");
  const { goalDir } = await import("./goal.mjs");
  for (const id of ids) {
    const g = readGoal(id);
    if (g && g.status === "active") return { id, goal: g };
  }
  const fs = await import("node:fs");
  const path = await import("node:path");
  let files = [];
  try { files = fs.readdirSync(goalDir()).filter((n) => n.endsWith(".json")); } catch { return null; }
  for (const file of files) {
    try {
      const g = JSON.parse(fs.readFileSync(path.join(goalDir(), file), "utf8"));
      // Only an ACTIVE global goal may stand in for another conversation; a
      // finished or paused one must never speak into a later chat.
      if (g.status === "active" && g.global) return { id: g.conversationId, goal: g };
    } catch { /* next */ }
  }
  return null;
}

let out = { followup_message: "" };
try {
  // Delivery proof: log this invocation before anything can fail. The payload's
  // top-level keys are recorded once, so the real shape Cursor sends is known.
  try {
    const { recordHookInvocation } = await import("./goal.mjs");
    recordHookInvocation(conversationIds(payload)[0] || "", {
      keys: typeof payload === "object" && payload ? Object.keys(payload).slice(0, 20) : [],
    });
  } catch { /* a log cannot break a stop */ }
  const ids = conversationIds(payload);
  const runStart = payload && typeof payload === "object" && typeof payload["--start"] === "string" ? payload["--start"] : "";
  const pick = runStart || "";
  const conversationId = ids[0] || pick || "";

  // The goal command cannot know this chat's internal id. On the first stop of a
  // bound-start goal for a real conversation, persist that id so the goal is
  // bound to this chat.
  if (conversationId) {
    try {
      const { linkBoundGoal } = await import("./goal.mjs");
      linkBoundGoal(conversationId);
    } catch { /* a link never breaks a stop */ }
  }

  const picked = await pickGoal(conversationId ? [conversationId] : []);
  if (picked) out = runOnce({ conversationId: picked.id, payload: { transcript: pick } });
  else if (runStart) {
    // First run: the goal starts with this turn as its directive.
    const { startBound } = await import("./goal.mjs");
    const created = startBound(runStart, { bound: conversationId });
    out = { followup_message: created ? "" : "" };
  }
} catch { out = { followup_message: "" }; }
process.stdout.write(`${JSON.stringify(out)}\n`);
