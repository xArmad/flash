#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The goal's panel and doctor line: one sentence that says whether a goal is
 * active, for which conversation, what it is, and how long it has been going.
 * The extension calls this for the status bar tooltip and the doctor prints it.
 *
 *   node bridge/goal-status.mjs                -> {"active":bool,"says":"..."}
 *   node bridge/goal-status.mjs --text         -> one line for a tooltip
 *
 * FLASH_GOAL_DIR redirects storage, as everywhere else.
 */
import fs from "node:fs";
import * as goal from "./goal.mjs";

export function statusFor(conversationId = "") {
  const summary = conversationId ? goal.goalSummary(conversationId) : null;
  if (summary?.goal) return { active: summary.active, says: summary.says, goal: summary.goal };
  // No conversation given (or none for it): report the global goal if any.
  const dir = goal.goalDir();
  try {
    for (const file of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const g = JSON.parse(fs.readFileSync(`${dir}/${file}`, "utf8"));
      if (g.status === "active" && g.global) return { active: true, says: goal.goalSummary(g.conversationId).says, goal: g };
    }
  } catch { /* no goals */ }
  return { active: false, says: "no goal" };
}

if (process.argv[1] && process.argv[1].endsWith("goal-status.mjs")) {
  const id = process.argv.includes("--conversation") ? process.argv[process.argv.indexOf("--conversation") + 1] : "";
  const s = statusFor(id);
  if (process.argv.includes("--text")) process.stdout.write(`${s.says}\n`);
  else process.stdout.write(`${JSON.stringify({ active: s.active, says: s.says })}\n`);
}
