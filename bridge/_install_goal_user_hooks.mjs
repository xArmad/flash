#!/usr/bin/env node
/**
 * Register Flash's goal as Cursor USER hooks — the layer Cursor actually loads.
 *
 * Cursor 3.33.23's own log (cursor.hooks output channel) shows the project file
 * being refused ("Failed to parse project hooks configuration") while the user
 * layer loads fine ("Loaded 8 user hook(s) for steps: … stop …"). The reliable
 * place for the goal's stop hook is therefore `~/.cursor/hooks.json`, merged, not
 * overwritten: any hooks already there stay.
 *
 *   node bridge/_install_goal_user_hooks.mjs            merge and report
 *   node bridge/_install_goal_user_hooks.mjs --remove   take only Flash's out
 *
 * Idempotent: Flash's entry is matched by the `goal-hook-entry.mjs` command and
 * replaced, not duplicated.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(HERE, "goal-hook-entry.mjs");

export function userHooksFile({ home = os.homedir() } = {}) {
  return path.join(home, ".cursor", "hooks.json");
}

function readConfig(file) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    if (cfg && typeof cfg === "object") return cfg;
  } catch { /* missing or invalid */ }
  return null;
}

function isGoalHook(script) {
  return /goal-hook-entry\.mjs/.test(String(script?.command || ""));
}

export function installUserHooks({ home = os.homedir(), entry = ENTRY } = {}) {
  const file = userHooksFile({ home });
  const existing = readConfig(file);
  const before = existing ? JSON.stringify(existing) : "";
  const cfg = existing || { version: 1, hooks: {} };
  if (typeof cfg.version !== "number") cfg.version = 1;
  if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
  if (!Array.isArray(cfg.hooks.stop)) cfg.hooks.stop = [];
  // Prove we understand what is already there, and never touch it.
  const others = cfg.hooks.stop.filter((s) => !isGoalHook(s));
  cfg.hooks.stop = [
    ...others,
    { type: "command", command: `node "${entry}"`, timeout: 300, loop_limit: null },
  ];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.flash-new`, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  fs.renameSync(`${file}.flash-new`, file);
  return { file, changed: JSON.stringify(cfg) !== before, kept: others.length, goalHooks: cfg.hooks.stop.filter(isGoalHook).length };
}

export function removeUserHooks({ home = os.homedir() } = {}) {
  const file = userHooksFile({ home });
  const cfg = readConfig(file);
  if (!cfg || !Array.isArray(cfg.hooks?.stop)) return { file, removed: 0 };
  const before = cfg.hooks.stop.length;
  cfg.hooks.stop = cfg.hooks.stop.filter((s) => !isGoalHook(s));
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  return { file, removed: before - cfg.hooks.stop.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const result = process.argv.includes("--remove") ? removeUserHooks() : installUserHooks();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
