#!/usr/bin/env node
/**
 * §67 2026-11-05 — remove Cursor's hidden 1536-char cap on a skill or rule
 * description.
 *
 * Owner, 2026-11-05 00:26 local:
 *   > since we've REA cursor, remove that limiter/bug using flash
 *
 * The cap lives in `cursor-agent-exec/dist/main.js`, called from the
 * skill/rule description paths (`description: Nv(e.frontmatter.description)`
 * when building the agentFetched protobuf). The description is the text the
 * model sees to decide whether a rule or skill applies. Over-cap descriptions
 * are *truncated*, not dropped: the skill still lists in `/`.
 *
 * This patcher removes the cap by replacing the `1536` literal with `9e15`
 * (same four characters, a numeric value well above any practical string
 * length, so the truncation is an identity). No other byte changes, the file
 * keeps its exact length, and no sourcemap or checksum covers it.
 *
 * §Cursor-update 2026-12-06 — the helper is found by SHAPE
 * (`skill-cap-shape.mjs`: one-argument function whose body is exactly a
 * truncation to that literal), so a Cursor update that only renames the
 * minifier's identifiers still gets patched. A build with no such helper is
 * refused (`signature-not-found`); one with two is refused
 * (`signature-ambiguous`). Each verdict is recorded for the panel and doctor
 * (`patch-state.mjs`).
 *
 * Rules obeyed:
 *  - "Do not taskkill Cursor" (docs/CHANGES.md §52): the patcher never calls
 *    taskkill. It tries the write; if Windows denies it (EBUSY), it reports
 *    which Cursor PIDs hold the file and asks the owner to close them.
 *  - "No agent dumps in the project cwd": this is a bridge script, not a
 *    transcript. The backup is a disaster copy beside the patched file.
 *
 * Usage:
 *   node bridge/patch-skill-desc-cap.mjs            # dry-run report
 *   node bridge/patch-skill-desc-cap.mjs --apply    # apply the patch
 *   node bridge/patch-skill-desc-cap.mjs --revert   # swap the literal back
 *   node bridge/patch-skill-desc-cap.mjs --json     # one JSON row
 *
 * Exit codes: 0 ok, 1 write denied, 2 target missing / cannot patch, 64 bad args.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cursorProcesses,
  emit,
  fileInfo,
  parsePatchArgs,
  readTarget as readFileAt,
  rebaseBackup,
  writeFailure,
} from "./cursor-patch-lib.mjs";
import { recordPatch } from "./patch-state.mjs";
import { capState, findCaps, swapped } from "./skill-cap-shape.mjs";

const TARGET = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "Cursor",
  "resources",
  "app",
  "extensions",
  "cursor-agent-exec",
  "dist",
  "main.js",
);
const BACKUP = TARGET + ".bak-skill-desc-cap";

/**
 * State of the live file: `unpatched` (one helper cuts at 1536), `patched`
 * (that helper cuts at 9e15), `unknown` (no such helper at all), `mixed`
 * (the helper appears twice, so which one Cursor calls cannot be told).
 * The shape itself lives in skill-cap-shape.mjs, shared with the watcher.
 */
export function detectState(src) {
  return capState(src).state;
}

function noteFor(procs) {
  return procs.length > 0
    ? "Patched on disk. Open Cursor windows still hold the old code in memory " +
      "(the extension host reads this file once at startup). Close and reopen " +
      "every Cursor window to pick up the full description. Do not taskkill it."
    : "Patched on disk. Next Cursor launch will load the full description.";
}

function main() {
  const args = parsePatchArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "patch-skill-desc-cap.mjs: remove the 1536-char cap on Cursor rule descriptions.\n" +
        "  (no args)   dry-run report\n" +
        "  --apply     patch the live cursor-agent-exec main.js\n" +
        "  --revert    swap the literal back in the current file\n" +
        "  --json      machine-readable one-shot output\n",
    );
    return 0;
  }
  if (args.bad) {
    process.stderr.write(`unknown arg: ${args.bad}\n`);
    return 64;
  }
  if (args.apply && args.revert) {
    process.stderr.write("--apply and --revert are mutually exclusive\n");
    return 64;
  }

  const info = fileInfo(TARGET);
  if (!info.exists) {
    recordPatch("skill-cap", { state: "missing", target: TARGET });
    emit({ ok: false, error: "target-missing", target: TARGET }, args.json);
    return 2;
  }

  // --revert: swap this patch's own literal back in the CURRENT file, so a
  // backup taken before a later Cursor update is never copied over a new build.
  if (args.revert) {
    const current = readFileAt(TARGET);
    const found = findCaps(current);
    if (found.length === 1 && found[0].cap === 9e15) {
      try {
        fs.writeFileSync(TARGET, current.replace(found[0].text, swapped(found[0], 1536)), "utf8");
      } catch (err) {
        emit(writeFailure(err, "--revert"), args.json);
        return 1;
      }
    }
    const after = detectState(readFileAt(TARGET));
    const procs = cursorProcesses();
    recordPatch("skill-cap", { state: after, target: TARGET, action: "revert" });
    emit(
      {
        ok: after === "unpatched",
        action: "revert",
        target: TARGET,
        backup: BACKUP,
        stateAfter: after,
        cursorRunning: procs,
        note: procs.length
          ? "Open Cursor windows still hold the patched code in memory. Restart every window."
          : "No Cursor windows were open; next launch picks up the reverted code.",
      },
      args.json,
    );
    return after === "unpatched" ? 0 : 2;
  }

  const src = readFileAt(TARGET);
  const { state, found } = capState(src);
  if (state === "unknown") {
    recordPatch("skill-cap", { state, target: TARGET, reason: "shape-not-found" });
    emit(
      {
        ok: false,
        error: "signature-not-found",
        target: TARGET,
        note:
          "No helper that truncates to 1536 or 9e15 is in this file. Cursor may have " +
          "changed where skill descriptions are cut. The patch refuses rather than " +
          "guess a location in a 10 MB bundle.",
      },
      args.json,
    );
    return 2;
  }
  if (state === "mixed") {
    recordPatch("skill-cap", { state, target: TARGET, reason: "shape-ambiguous" });
    emit(
      {
        ok: false,
        error: "signature-ambiguous",
        target: TARGET,
        note: "The truncating helper appears more than once, so which one Cursor calls cannot be told; refuse.",
        matches: found.map((f) => f.text),
      },
      args.json,
    );
    return 2;
  }

  if (!args.apply) {
    emit(
      {
        ok: true,
        action: "dry-run",
        target: TARGET,
        size: info.size,
        mtime: info.mtime,
        state,
        helper: found[0].text,
        cap: found[0].cap,
        backupPresent: fs.existsSync(BACKUP),
        wouldPatch: state === "unpatched",
      },
      args.json,
    );
    return 0;
  }

  if (state === "patched") {
    recordPatch("skill-cap", { state, target: TARGET, action: "noop", helper: found[0].text });
    emit({ ok: true, action: "noop-already-patched", target: TARGET, state, backupPresent: fs.existsSync(BACKUP) }, args.json);
    return 0;
  }

  // Disaster copy of the unpatched file, re-taken whenever it changed (a
  // Cursor update). Revert does not depend on it.
  try {
    rebaseBackup(BACKUP, src);
  } catch (err) {
    emit(
      { ok: false, error: err?.code === "EACCES" ? "backup-denied" : "backup-failed", errno: err?.code, message: err?.message },
      args.json,
    );
    return 2;
  }

  const next = src.replace(found[0].text, swapped(found[0], 9e15));
  if (next === src) {
    recordPatch("skill-cap", { state, target: TARGET, reason: "no-change" });
    emit({ ok: false, error: "no-change", before: src.length, after: next.length }, args.json);
    return 2;
  }
  try {
    fs.writeFileSync(TARGET, next, "utf8");
  } catch (err) {
    const procs = cursorProcesses();
    recordPatch("skill-cap", { state, target: TARGET, reason: err?.code === "EBUSY" ? "cursor-locking-file" : "write-failed" });
    emit(
      {
        ok: false,
        error: err?.code === "EBUSY" ? "cursor-locking-file" : "write-failed",
        errno: err?.code,
        message: err?.message,
        running: procs,
        note: "Windows denied the write. Close every Cursor window, then re-run with --apply. Do not taskkill.",
      },
      args.json,
    );
    return 1;
  }

  const afterSrc = readFileAt(TARGET);
  const afterState = detectState(afterSrc);
  const procs = cursorProcesses();
  recordPatch("skill-cap", { state: afterState, target: TARGET, action: "apply", helper: found[0].text });
  emit(
    {
      ok: afterState === "patched",
      action: "apply",
      target: TARGET,
      backup: BACKUP,
      sizeBefore: info.size,
      sizeAfter: afterSrc.length,
      stateBefore: state,
      stateAfter: afterState,
      cursorRunning: procs,
      note: noteFor(procs),
    },
    args.json,
  );
  return afterState === "patched" ? 0 : 2;
}

process.exit(main());
