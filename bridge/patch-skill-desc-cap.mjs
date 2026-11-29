#!/usr/bin/env node
/**
 * §67 2026-11-05 — remove Cursor's hidden 1536-char cap on a skill or rule
 * description.
 *
 * Owner, 2026-11-05 00:26 local:
 *   > since we've REA cursor, remove that limiter/bug using flash
 *
 * Owner's premise came from a prior agent that claimed the cap is 1024 chars
 * and that it *drops* the skill from the `/` menu. Neither is true. The
 * real, only cap in Cursor's four production binaries is:
 *
 *   function Nv(e){return(0,Re.Ti)(e,1536)}
 *
 * in `cursor-agent-exec/dist/main.js` (Cursor 3.30.8), called from the
 * skill/rule description paths, including:
 *
 *   description: Nv(e.frontmatter.description)
 *
 * when building the `agentFetched` protobuf (`new Fw.Xo({description})`).
 * A later build that renames the helper is refused, never guessed.
 * The description is the text the model sees to decide whether a rule or
 * skill applies. Over-cap descriptions are *truncated* at 1536 chars, not
 * dropped. The skill still lists in `/`.
 *
 * `document-changes` (1548-char description) therefore loses only the
 * tail `... in the repo.` in the model's view, not its slash-menu row.
 *
 * This patcher removes the cap by replacing the `1536` literal with `9e15`
 * (same four bytes, numeric value well above any practical string length,
 * so `String.prototype.slice(0, 9e15)` is an identity). No other byte in
 * the ~9.7 MB file changes; no sourcemap, no checksum (extensions are not
 * in `product.json.checksums`), no ASAR to re-sign.
 *
 * Why change only this value and not strip the call: the identity-value
 * approach is reversible, idempotent, leaves every call site intact, and
 * keeps the on-disk byte count identical. A future Cursor update that
 * ships a *different* skill-cap signature will not be mis-patched, because the
 * exact 39-byte signature match is a hard precondition below.
 *
 * Why 9e15 and not 9e99: V8's `string.prototype.slice` coerces its
 * end argument with ToIntegerOrInfinity. Both 9e15 and 9e99 become
 * Infinity-equivalent for a finite string, but 9e15 stays a regular
 * finite Number (exactly 2^53 - 1 is Number.MAX_SAFE_INTEGER = 9.007e15;
 * 9e15 sits just below, so there is no coercion surprise in any obscure
 * engine path). Both evaluate the same for this use, 9e15 is simply
 * dumb-stable.
 *
 * Rules obeyed:
 *  - "Do not taskkill Cursor" (owner, docs/CHANGES.md §52): the patcher
 *    never calls taskkill. It tries the write; the extension-host reads
 *    main.js once at startup and does not hold a handle, so Windows will
 *    almost always allow the write even while Cursor is open. If Windows
 *    does return EBUSY (another process took an exclusive handle), the
 *    patcher reports which Cursor PIDs are running and asks the owner to
 *    close them. It never kills them.
 *  - "No agent dumps in the project cwd": this file is a bridge script,
 *    not a transcript, and the backup lives beside the patched file in
 *    the Cursor install tree.
 *
 * Usage:
 *   node bridge/patch-skill-desc-cap.mjs            # dry-run report
 *   node bridge/patch-skill-desc-cap.mjs --apply    # apply the patch
 *   node bridge/patch-skill-desc-cap.mjs --revert   # swap the signature back in the current file
 *   node bridge/patch-skill-desc-cap.mjs --json     # one JSON row; combine with --apply/--revert
 *
 * Exit codes: 0 ok, 1 Cursor running, 2 target file missing or signature
 * not found, 64 bad arguments. (§74d: revert no longer needs the backup, so
 * the old 3 "no backup" exit is gone; .bak-skill-desc-cap is a disaster copy
 * re-taken whenever the unpatched file changes.)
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

// The exact 39-byte on-disk signature we expect in an unpatched build.
// Cursor 3.30.8 renamed `_t` to `Nv` and now calls `Re.Ti`, but the cap is
// still 1536. Keep both strings complete so a typo cannot hide in a prefix.
const SIG_OLD = "function Nv(e){return(0,Re.Ti)(e,1536)}";
const SIG_NEW = "function Nv(e){return(0,Re.Ti)(e,9e15)}";

/** State of the live file: `unpatched` (1536), `patched` (9e15), or `unknown`. */
function detectState(src) {
  const hasOld = src.indexOf(SIG_OLD) !== -1;
  const hasNew = src.indexOf(SIG_NEW) !== -1;
  if (hasOld && !hasNew) return "unpatched";
  if (!hasOld && hasNew) return "patched";
  if (!hasOld && !hasNew) return "unknown";
  return "mixed"; // both present: Cursor shipped a second skill-cap builder; refuse.
}

function main() {
  const args = parsePatchArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "patch-skill-desc-cap.mjs: remove the 1536-char cap on Cursor rule descriptions.\n" +
        "  (no args)   dry-run report\n" +
        "  --apply     patch the live cursor-agent-exec main.js\n" +
        "  --revert    restore the pre-patch backup\n" +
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
    emit({ ok: false, error: "target-missing", target: TARGET }, args.json);
    return 2;
  }

  // --revert path. §74d: swap the one signature back in the CURRENT file (the
  // same-length replacement apply made). It used to copy a backup taken once,
  // possibly before a later Cursor update, over the new build.
  if (args.revert) {
    const current = readFileAt(TARGET);
    if (current.split(SIG_NEW).length - 1 === 1) {
      try {
        fs.writeFileSync(TARGET, current.replace(SIG_NEW, SIG_OLD), "utf8");
      } catch (err) {
        emit(writeFailure(err, "--revert"), args.json);
        return 1;
      }
    }
    const after = detectState(readFileAt(TARGET));
    const procs = cursorProcesses();
    emit(
      {
        ok: after === "unpatched",
        action: "revert",
        target: TARGET,
        backup: BACKUP,
        stateAfter: after,
        cursorRunning: procs,
        note:
          procs.length > 0
            ? "Open Cursor windows still hold the patched code in memory. " +
              "Restart every window so the extension host re-reads the file."
            : "No Cursor windows were open; next launch picks up the reverted code.",
      },
      args.json,
    );
    return after === "unpatched" ? 0 : 2;
  }

  const src = readFileAt(TARGET);
  const state = detectState(src);
  if (state === "unknown") {
    emit(
      {
        ok: false,
        error: "signature-not-found",
        target: TARGET,
        note:
          "Neither the pre-patch nor the post-patch signature is in this file. " +
          "Cursor may have shipped a different builder. Re-run after a fresh install " +
          "or ask the repo maintainer to update the signature.",
        expectedOld: SIG_OLD,
        expectedNew: SIG_NEW,
      },
      args.json,
    );
    return 2;
  }
  if (state === "mixed") {
    emit(
      {
        ok: false,
        error: "signature-ambiguous",
        target: TARGET,
        note: "Both signatures are present. Cursor shipped two skill-cap builders; refuse.",
      },
      args.json,
    );
    return 2;
  }

  if (!args.apply) {
    // Dry run.
    emit(
      {
        ok: true,
        action: "dry-run",
        target: TARGET,
        size: info.size,
        mtime: info.mtime,
        state,
        oldSignaturePresent: src.indexOf(SIG_OLD) !== -1,
        newSignaturePresent: src.indexOf(SIG_NEW) !== -1,
        backupPresent: fs.existsSync(BACKUP),
        wouldPatch: state === "unpatched",
      },
      args.json,
    );
    return 0;
  }

  // --apply path.
  if (state === "patched") {
    emit(
      {
        ok: true,
        action: "noop-already-patched",
        target: TARGET,
        state,
        backupPresent: fs.existsSync(BACKUP),
      },
      args.json,
    );
    return 0;
  }

  // Backup: a disaster copy of the unpatched file, re-taken whenever it
  // changed (a Cursor update). §74d: it used to be taken once and kept.
  try {
    rebaseBackup(BACKUP, src);
  } catch (err) {
    emit(
      {
        ok: false,
        error: err && err.code === "EACCES" ? "backup-denied" : "backup-failed",
        errno: err && err.code,
        message: err && err.message,
      },
      args.json,
    );
    return 2;
  }

  // Byte-length-preserving replacement. SIG_OLD and SIG_NEW are both the
  // same length and the count of SIG_OLD in the unpatched file is exactly 1.
  const count = src.split(SIG_OLD).length - 1;
  if (count !== 1) {
    emit(
      {
        ok: false,
        error: "signature-count",
        count,
        note: "Expected exactly one occurrence of the old signature.",
      },
      args.json,
    );
    return 2;
  }
  const next = src.replace(SIG_OLD, SIG_NEW);
  if (next.length !== src.length) {
    emit(
      {
        ok: false,
        error: "length-changed",
        before: src.length,
        after: next.length,
      },
      args.json,
    );
    return 2;
  }
  try {
    fs.writeFileSync(TARGET, next, "utf8");
  } catch (err) {
    const procs = cursorProcesses();
    emit(
      {
        ok: false,
        error: err && err.code === "EBUSY" ? "cursor-locking-file" : "write-failed",
        errno: err && err.code,
        message: err && err.message,
        running: procs,
        note:
          "Windows denied the write. Close every Cursor window, then re-run " +
          "with --apply. Do not taskkill. Backup is still at " +
          BACKUP +
          " if one existed before this attempt.",
      },
      args.json,
    );
    return 1;
  }

  const afterSrc = readFileAt(TARGET);
  const afterState = detectState(afterSrc);
  const procs = cursorProcesses();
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
      note:
        procs.length > 0
          ? "Patched on disk. Open Cursor windows still hold the old code in " +
            "memory (the extension host reads this file once at startup). " +
            "Close and reopen every Cursor window to pick up the full " +
            "description. Do not taskkill it."
          : "Patched on disk. Next Cursor launch will load the full description.",
    },
    args.json,
  );
  return afterState === "patched" ? 0 : 2;
}

process.exit(main());
