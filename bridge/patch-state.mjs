/**
 * One record per Cursor-side patch, written by the patcher that owns it and
 * read by the panel and the doctor.
 *
 * Why: after a Cursor update every patch is re-derived (see
 * _proof_cursor_update_resilience.mjs). Three of them live in Cursor's install
 * folder and are invisible unless something writes down how the last attempt
 * went. Before this module the only trace was the skill-cap watcher's reason
 * file, so a composer anchor that moved in a new Cursor build could leave the
 * strip silently absent with every other check green.
 *
 * Scope: Cursor's install folder only (workbench bundles + cursor-agent-exec).
 * Flash's own runtime (bridge/*.mjs) is reloaded by _reload_slot_now.mjs and
 * does not belong here.
 *
 * Location: bridge/state/cursor-patches.json, next to the other state files.
 * Never in logs/ (the no-agent-dumps rule) and never inside the install folder
 * (a Cursor update wipes it; the record has to outlive the wipe to be useful).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_FILE = path.join(HERE, "state", "cursor-patches.json");
export const STATE_VERSION = 1;

/**
 * Where the record is. `FLASH_PATCH_STATE` redirects it (the same knob
 * AGENTS.md names for FLASH_CLAUDE_ACCOUNTS and friends) so an offline proof
 * can never write a verdict about a fake Cursor tree into the live record.
 * Read at call time, not module load: a child process that sets the variable
 * after importing this module still lands in its sandbox.
 */
export function stateFile() {
  return process.env.FLASH_PATCH_STATE || DEFAULT_STATE_FILE;
}

/**
 * Patch ids and the three states each can be in, in the panel's words. `ok`
 * means the patch is doing its job; anything else is a sentence the owner can
 * act on. A fourth value, "unknown", covers a patcher that never ran.
 */
export const PATCHES = Object.freeze({
  "skill-cap": {
    label: "Skill descriptions",
    detail: "the 1536-character cap on skill and rule descriptions",
    // per-file state -> sentence
    states: {
      patched: "On",
      unpatched: "Off, will be applied",
      unknown: "Off: this Cursor build changed the code the patch targets",
      mixed: "Off: this Cursor build has the target code twice, so it is not touched",
      missing: "Off: Cursor's agent file is not where the patch expects it",
      "no-literal": "Off: this Cursor build moved where skill descriptions are cut",
    },
    ok: ["patched"],
  },
  "chat-strip": {
    label: "Chat usage strip",
    detail: "the Flash usage strip above the composer and its card in the agent window",
    states: {
      patched: "On",
      unpatched: "Off, will be applied",
      "patched-stale": "On, older version; replaced on the next apply",
      unknown: "Off: this Cursor build renamed the composer wrapper it attaches to",
      missing: "Off: this Cursor build has no chat bundle where the patch expects it",
    },
    ok: ["patched", "patched-stale"],
  },
  "context-usage": {
    label: "Context usage overlay",
    detail: "the real input-token limit inside Cursor's context popover",
    states: {
      "patched-current": "On",
      "patched-stale": "On, older version; replaced on the next apply",
      unpatched: "Off, will be applied",
      unknown: "Off: this Cursor build renamed the popover it attaches to",
      missing: "Off: this Cursor build has no chat bundle where the patch expects it",
    },
    ok: ["patched-current", "patched-stale"],
  },
  "child-effort": {
    label: "Subagent effort label",
    detail: "a subagent's tab takes the effort its model slug names (IDE window)",
    states: {
      patched: "On",
      unpatched: "Off, will be applied",
      unknown: "Off: this Cursor build changed how a subagent's model is resolved",
      mixed: "Off: this Cursor build has the target code twice, so it is not touched",
      missing: "Off: this Cursor build has no chat bundle where the patch expects it",
    },
    ok: ["patched"],
  },
  "child-effort-glass": {
    label: "Subagent effort label (agent window)",
    detail: "a subagent's tab takes the effort its model slug names (agent window)",
    states: {
      patched: "On",
      unpatched: "Off, will be applied",
      unknown: "Off: this Cursor build changed how a subagent's model is resolved",
      mixed: "Off: this Cursor build has the target code twice, so it is not touched",
      missing: "Off: this Cursor build has no agent bundle where the patch expects it",
    },
    ok: ["patched"],
  },
  "long-turns": {
    label: "Long turns",
    detail: "no 512-step limit on a turn, and a long chat that fails stays in the list (IDE window)",
    states: {
      patched: "On",
      unpatched: "Off, will be applied",
      "limit-only": "Off in part: the step limit is gone, but this Cursor build changed how a failed chat is kept",
      "keep-only": "Off in part: failed chats are kept, but this Cursor build changed how a turn's step limit is set",
      unknown: "Off: this Cursor build changed the code the patch targets",
      mixed: "Off: this Cursor build has the target code twice, so it is not touched",
      missing: "Off: this Cursor build has no chat bundle where the patch expects it",
    },
    ok: ["patched"],
  },
  "long-turns-glass": {
    label: "Long turns (agent window)",
    detail: "no 512-step limit on a turn, and a long chat that fails stays in the list (agent window)",
    states: {
      patched: "On",
      unpatched: "Off, will be applied",
      "limit-only": "Off in part: the step limit is gone, but this Cursor build changed how a failed chat is kept",
      "keep-only": "Off in part: failed chats are kept, but this Cursor build changed how a turn's step limit is set",
      unknown: "Off: this Cursor build changed the code the patch targets",
      mixed: "Off: this Cursor build has the target code twice, so it is not touched",
      missing: "Off: this Cursor build has no agent bundle where the patch expects it",
    },
    ok: ["patched"],
  },
  extension: {
    label: "Flash extension",
    detail: "the status-bar pill and its controls inside Cursor",
    states: {
      linked: "On",
      "not-linked": "Off: Cursor's extension folder is not linked to Flash (Flash repairs it while it is on)",
      missing: "Off: Flash's extension files are missing from this install",
      unregistered: "Off: Cursor's extensions list does not include Flash (Flash repairs it while it is on)",
      "no-registry": "Off: Cursor's extensions list is missing entirely",
    },
    ok: ["linked"],
  },
});

function readAll(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.v === STATE_VERSION && parsed.patches && typeof parsed.patches === "object") {
      return parsed;
    }
  } catch { /* missing or old shape: start over, a patch record is not worth keeping wrong */ }
  return { v: STATE_VERSION, patches: {} };
}

/**
 * Merge one patch's verdict into the shared record. Best-effort: a patch that
 * cannot write its record still patches, and its own JSON row is the truth for
 * that run.
 */
export function recordPatch(id, fields, { file = null, now = Date.now() } = {}) {
  const target = file || stateFile();
  const all = readAll(target);
  const previous = all.patches[id] || {};
  const spec = PATCHES[id] || { label: id, detail: "", states: {}, ok: [] };
  const state = String(fields.state || previous.state || "unknown");
  all.patches[id] = {
    ...previous,
    ...fields,
    id,
    state,
    // Written down with the state so anything reading the file (the panel, a
    // report, an agent) gets the sentence without carrying a second copy of
    // this table.
    label: spec.label,
    ok: spec.ok.includes(state),
    says: spec.states[state] || state,
    at: new Date(now).toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.new`;
    fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, target);
  } catch { /* the record is a convenience; never break the patch over it */ }
  return all.patches[id];
}

/** One line per patch, for the doctor and the panel. */
export function summarize(record, { file = null } = {}) {
  const all = record || readAll(file || stateFile());
  return Object.entries(PATCHES).map(([id, spec]) => {
    const entry = all.patches?.[id] || null;
    const state = entry?.state || "unknown";
    const ok = Boolean(entry) && spec.ok.includes(state);
    return {
      id,
      label: spec.label,
      detail: spec.detail,
      state,
      ok,
      says: entry ? (spec.states[state] || state) : "not checked yet",
      at: entry?.at || null,
      target: entry?.target || null,
      reason: entry?.reason || null,
      anchor: entry?.anchor || null,
    };
  });
}

export function readPatches({ file = null } = {}) {
  return readAll(file || stateFile());
}
