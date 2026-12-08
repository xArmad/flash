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
  // Cursor normally writes the payload to a pipe. If stdin is an unopened TTY
  // instead, `for await` never finishes and the hook holds the turn forever with
  // no output; read a pipe only, and fail open (silent) otherwise.
  const chunks = [];
  if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk);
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

/**
 * The goal this conversation may judge.
 *
 * It is ONLY a goal stored under this conversation's own id, and it must be
 * bound to this conversation (or still unbound, which `runOnce` claims). There is
 * deliberately no "any other global goal" fallback: that fallback is what let a
 * goal in one chat inject its continue-prompt into a different chat.
 */
async function pickGoal(ids) {
  const { readGoal } = await import("./goal.mjs");
  for (const id of ids) {
    const g = readGoal(id);
    if (!g || g.status !== "active") continue;
    // A goal bound to a different conversation never speaks into this one.
    if (g.boundConversationId && String(g.boundConversationId) !== String(id)) continue;
    return { id, goal: g };
  }
  return null;
}

let out = { followup_message: "" };
try {
  // Delivery proof: log this invocation before anything can fail. Keys AND the
  // few values that decide behaviour are recorded, so "what does a manual stop
  // actually send?" is answered by evidence, not a guess. Transcripts and ids are
  // never logged; only status, loop_count and the generation id's shape.
  try {
    const { recordHookInvocation } = await import("./goal.mjs");
    const safe = (v) => (typeof v === "string" || typeof v === "number" ? String(v).slice(0, 40) : typeof v);
    recordHookInvocation(conversationIds(payload)[0] || "", {
      keys: typeof payload === "object" && payload ? Object.keys(payload).slice(0, 20) : [],
      values: typeof payload === "object" && payload
        ? {
            status: safe(payload.status),
            loop_count: safe(payload.loop_count),
            hasGeneration: Boolean(payload.generation_id),
            hookEvent: safe(payload.hook_event_name),
            roots: Array.isArray(payload.workspace_roots) ? payload.workspace_roots.length : safe(payload.workspace_roots),
          }
        : {},
    });
  } catch { /* a log cannot break a stop */ }
  const ids = conversationIds(payload);
  // The goal command cannot know this chat's internal id. Adopt a goal for the
  // real conversation BEFORE picking one, so the judge rules on this chat's goal.
  const conversationId = ids[0] || "";
  // The project this chat is open on. A goal from another project is never adopted.
  const roots = payload && typeof payload === "object" ? payload.workspace_roots : "";
  const workspace = Array.isArray(roots) ? roots[0] || "" : typeof roots === "string" ? roots : "";

  if (conversationId) {
    try {
      const { linkBoundGoal } = await import("./goal.mjs");
      linkBoundGoal(conversationId, workspace);
    } catch { /* a link never breaks a stop */ }
  }

  const picked = await pickGoal(conversationId ? [conversationId] : []);
  if (picked) out = runOnce({ conversationId: picked.id, payload });
} catch { out = { followup_message: "" }; }
process.stdout.write(`${JSON.stringify(out)}\n`);
