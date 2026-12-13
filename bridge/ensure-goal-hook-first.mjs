#!/usr/bin/env node
/**
 * Ensure the Flash goal hook is FIRST among the user-level stop hooks.
 *
 * Cursor's stop response carries ONE `followup_message` slot, so whichever stop
 * hook answers is the only answer. Another tool's hook (Orca writes `{}`) running
 * first silently discards the goal's prompt - observed live as "the judge ran, said
 * not met, and no turn followed".
 *
 * This exits non-zero only on a real problem, so it can be run from a hook, an
 * installer or the CLI. Foreign hooks are never modified: the goal entry is moved to
 * the front and everything else keeps its relative order.
 *
 *   node bridge/ensure-goal-hook-first.mjs            verify and repair
 *   node bridge/ensure-goal-hook-first.mjs --check    report only, never write
 *   node bridge/ensure-goal-hook-first.mjs --ensure   add the hook if it is absent
 *
 * Returns 0 when the goal hook is first afterwards (or nothing needed doing).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(HERE, "goal-hook-entry.mjs");

/** Is this stop hook the Flash goal hook? */
export function isGoalHook(hook) {
  return typeof hook?.command === "string" && /goal-hook-entry\.mjs/.test(hook.command);
}

/**
 * Move the goal hook to the front of `hooks.stop`, preserving every other entry and
 * its order. Pure: returns a new config, never mutates the argument.
 */
export function goalHookFirst(cfg, { entry = ENTRY } = {}) {
  const next = JSON.parse(JSON.stringify(cfg ?? {}));
  next.hooks = next.hooks ?? {};
  const stops = Array.isArray(next.hooks.stop) ? next.hooks.stop : [];
  const ours = stops.filter(isGoalHook);
  const theirs = stops.filter((h) => !isGoalHook(h));
  next.hooks.stop = [...ours, ...theirs];
  return { config: next, count: ours.length, moved: ours.length > 0 && !isGoalHook(stops[0]) };
}

/** Add the hook definition if the file has none. */
export function withGoalHook(cfg, { entry = ENTRY, timeout = 300 } = {}) {
  const next = JSON.parse(JSON.stringify(cfg ?? {}));
  next.hooks = next.hooks ?? {};
  const stops = Array.isArray(next.hooks.stop) ? next.hooks.stop : [];
  if (stops.some(isGoalHook)) return next;
  // The command must be a path Cursor can run AND one isGoalHook recognises, so
  // build it from the real entry path rather than a hand-escaped literal.
  const hook = { type: "command", command: `node "${entry}"`, timeout, loop_limit: null };
  next.hooks.stop = [hook, ...stops];
  return next;
}

/** Read, repair, and write atomically. Returns a status object. */
export function ensureGoalHookFirst({ file = path.join(os.homedir(), ".cursor", "hooks.json"), check = false, ensure = false } = {}) {
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { return { ok: false, why: `no hooks file at ${file}` }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch (error) { return { ok: false, why: `hooks file is not valid JSON: ${error.message}` }; }

  const before = cfg;
  if (ensure) cfg = withGoalHook(cfg);
  const added = ensure && JSON.stringify(before) !== JSON.stringify(cfg);
  const { config, count, moved } = goalHookFirst(cfg);
  if (!count) return { ok: false, why: "the goal hook is not registered in this file" };
  // A hook that was just ADDED is already first, so `moved` is false - but the file
  // still has to be written. Returning early here threw the new hook away.
  if (!moved && !added) return { ok: true, changed: false, first: true };

  if (!check) {
    const next = `${JSON.stringify(config, null, 2)}\n`;
    if (next === raw) return { ok: true, changed: false, first: true };
    const tmp = `${file}.${process.pid}.new`;
    fs.writeFileSync(tmp, next, "utf8");
    fs.renameSync(tmp, file);
  }
  return { ok: true, changed: true, first: true, moved, added };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const result = ensureGoalHookFirst({
    check: process.argv.includes("--check"),
    ensure: process.argv.includes("--ensure"),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
