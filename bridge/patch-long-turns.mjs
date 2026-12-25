#!/usr/bin/env node
/**
 * §270 Remove §269's maxSteps injection from existing installs. The gate
 * permits a local loop but the host may still select the network client,
 * which rejects any step limit. Leave Cursor's turn options alone.
 *
 * After an error Cursor keeps the chat when the AI already
 * answered, else it deletes the message, archives the chat and restores the
 * prompt as a draft. It looks for the message among the LOADED bubbles, which
 * are only the tail of a long chat. Not found was read as "no answer", so any
 * error in a long first turn hid the whole chat. The tail always reaches the
 * end of the chat, so when the message is not in it, every loaded bubble comes
 * after the message: searching from the start of the tail is the right answer.
 *
 * Usage: node bridge/patch-long-turns.mjs [--apply|--revert] [--json] [--glass] [--target <path>]
 * Exit: 0 ok, 1 write denied, 2 shape not found / ambiguous, 64 bad args.
 */
import fs from "node:fs";
import path from "node:path";
import { cursorAppRoot, cursorProcesses, emit, fileInfo, parsePatchArgs, readTarget, rebaseBackup, writeFailure } from "./cursor-patch-lib.mjs";
import { recordPatch } from "./patch-state.mjs";

const WORKBENCH = path.join(cursorAppRoot(), "out", "vs", "workbench");
const DEFAULT_TARGET = path.join(WORKBENCH, "workbench.desktop.main.js");
const DEFAULT_GLASS_TARGET = path.join(WORKBENCH, "workbench.glass.main.js");

const LEGACY_LIMIT = /\/\*flash-no-step-limit\*\/[^\n]{0,300}?\/\*\/flash-no-step-limit\*\//g;

const KEEP_MARK = "/*flash-keep-long-chat*/";
const KEEP_RE = /([\w$]+)=([\w$]+)\.findIndex\(([\w$]+)=>\3\.bubbleId===([\w$]+)\.bubbleId\),([\w$]+)=\1!==-1&&\2\.slice\(\1\+1\)\.some\(([\w$]+)=>\6\.type===([\w$]+)\.AI\)/g;
const KEEP_PATCHED_RE = /([\w$]+)=([\w$]+)\.findIndex\(([\w$]+)=>\3\.bubbleId===([\w$]+)\.bubbleId\),([\w$]+)=\/\*flash-keep-long-chat\*\/\2\.slice\(\1\+1\)\.some\(([\w$]+)=>\6\.type===([\w$]+)\.AI\)/g;
const keepHead = ([, at, list, a, msg, found]) => `${at}=${list}.findIndex(${a}=>${a}.bubbleId===${msg}.bubbleId),${found}=`;
const keepTail = ([, at, list, , , , b, kind]) => `${list}.slice(${at}+1).some(${b}=>${b}.type===${kind}.AI)`;
const keepOriginal = (m) => `${keepHead(m)}${m[1]}!==-1&&${keepTail(m)}`;
const keepPatched = (m) => `${keepHead(m)}${KEEP_MARK}${keepTail(m)}`;

function siteState(original, patched) {
  if (original.length + patched.length > 1) return "mixed";
  if (patched.length) return "patched";
  return original.length ? "unpatched" : "unknown";
}

export function inspect(src) {
  const legacy = src.includes("/*flash-no-step-limit*/");
  const keepHits = [...src.matchAll(KEEP_RE)];
  const keepDone = [...src.matchAll(KEEP_PATCHED_RE)];
  const keep = siteState(keepHits, keepDone);
  return { state: legacy ? "unpatched" : keep, legacy, keep, keepHits, keepDone };
}

export function apply(src) {
  let next = src.replace(LEGACY_LIMIT, "");
  const found = inspect(next);
  if (found.keep === "unpatched") next = next.replace(found.keepHits[0][0], () => keepPatched(found.keepHits[0]));
  return { src: next, changed: next !== src, state: inspect(next).state };
}

export function revert(src) {
  const found = inspect(src);
  let next = src.replace(LEGACY_LIMIT, "");
  for (const m of found.keepDone) next = next.replace(m[0], () => keepOriginal(m));
  return { src: next, changed: next !== src, state: inspect(next).state };
}

function main() {
  const argv = process.argv.slice(2);
  const glass = argv.includes("--glass");
  const args = parsePatchArgs(argv.filter((a) => a !== "--glass"), glass ? DEFAULT_GLASS_TARGET : DEFAULT_TARGET);
  if (args.help) { process.stdout.write("patch-long-turns.mjs [--apply|--revert] [--json] [--glass] [--target <path>]\n"); return 0; }
  if (args.bad) { process.stderr.write(`unknown arg: ${args.bad}\n`); return 64; }
  if (args.apply && args.revert) { process.stderr.write("--apply and --revert are mutually exclusive\n"); return 64; }
  const target = args.target;
  const key = glass ? "long-turns-glass" : "long-turns";
  if (!fileInfo(target).exists) {
    recordPatch(key, { state: "missing", target });
    emit({ ok: false, error: "target-missing", target }, args.json);
    return 2;
  }
  const src = readTarget(target);
  const before = inspect(src);
  if (!args.apply && !args.revert) {
    emit({ ok: true, action: "dry-run", target, state: before.state, wouldPatch: before.state === "unpatched" }, args.json);
    return 0;
  }
  const verb = args.apply ? "apply" : "revert";
  const r = args.apply ? apply(src) : revert(src);
  if (r.changed) {
    try {
      if (args.apply) rebaseBackup(`${target}.bak-long-turns`, revert(src).src);
      fs.writeFileSync(target, r.src, "utf8");
    } catch (err) {
      recordPatch(key, { state: before.state, target, action: verb, reason: err?.code === "EBUSY" ? "cursor-locking-file" : "write-failed" });
      emit(writeFailure(err, `--${verb}`), args.json);
      return 1;
    }
  }
  const after = r.changed ? inspect(readTarget(target)) : before;
  const ok = args.apply ? after.state === "patched" : after.state === "unpatched";
  recordPatch(key, { state: after.state, target, action: r.changed ? verb : "noop" });
  emit({
    ok, action: r.changed ? verb : "noop", target, stateAfter: after.state,
    note: r.changed && cursorProcesses().length ? "Changed on disk. Open Cursor windows keep the old code until the window reloads." : undefined,
  }, args.json);
  return ok ? 0 : 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) {
  const { withWorkbenchLock } = await import("./workbench-lock.mjs");
  process.exit(withWorkbenchLock(main));
}
