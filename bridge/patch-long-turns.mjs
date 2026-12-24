#!/usr/bin/env node
/**
 * §269 2026-12-24 — a turn may run for days, and a chat that fails is kept.
 *
 * Owner: "Remove that limit bruh. I expect my chats to go on for days or weeks."
 * A first turn of 6 h 38 min was stopped at exactly 512 steps with "Reached
 * maximum number of steps before turn ended (possible looping?)", its prompt
 * was put back in a new chat and the chat itself left the sidebar.
 *
 * Site 1, the limit. The agent loop caps a turn at `maxSteps ?? 512`. It runs
 * from a signed download (%APPDATA%\Cursor\agent-harness\versions), so editing
 * the installed copy changes nothing and editing the download breaks its
 * signature. The loop raises its own cap when the turn's options carry a higher
 * `max_steps`; the window has that field and never fills it. This fills it.
 * Only for turns that go to the local loop: the backend client refuses a turn
 * that carries a step limit ("Step limit not supported"), and the host sends a
 * turn there when the local-loop gate is off or the model uses the person's own
 * API key.
 *
 * Site 2, the chat. After an error Cursor keeps the chat when the AI already
 * answered, else it deletes the message, archives the chat and restores the
 * prompt as a draft. It looks for the message among the LOADED bubbles, which
 * are only the tail of a long chat. Not found was read as "no answer", so any
 * error in a long first turn hid the whole chat. The tail always reaches the
 * end of the chat, so when the message is not in it, every loaded bubble comes
 * after the message: searching from the start of the tail is the right answer.
 *
 * Each site is patched on its own: a Cursor build that changes one must not
 * take the other away. A shape that is missing or present twice is not touched.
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

/** Largest signed 32-bit value: the field is a uint32, and the loop needs a finite number. */
export const NO_LIMIT = 2147483647;

const LIMIT_MARK = "/*flash-no-step-limit*/";
const LIMIT_RE = /localLoopGateEnabled:([\w$]+)\.localLoopGateEnabled,startedAsNewProject:\1\.startedAsNewProject,/g;
const LIMIT_PATCHED_RE = /localLoopGateEnabled:([\w$]+)\.localLoopGateEnabled,\/\*flash-no-step-limit\*\/[^\n]{0,300}?\/\*\/flash-no-step-limit\*\/startedAsNewProject:\1\.startedAsNewProject,/g;
const FIELD_RE = /name:"max_steps",kind:"scalar",T:13/;
const limitOriginal = (o) => `localLoopGateEnabled:${o}.localLoopGateEnabled,startedAsNewProject:${o}.startedAsNewProject,`;
const limitPatched = (o) => `localLoopGateEnabled:${o}.localLoopGateEnabled,${LIMIT_MARK}`
  + `...${o}.localLoopGateEnabled===!0&&${o}.requestedModel!==void 0&&${o}.requestedModel.credentials?.case===void 0?{maxSteps:${NO_LIMIT}}:{},`
  + `/*/flash-no-step-limit*/startedAsNewProject:${o}.startedAsNewProject,`;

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

/** True when Cursor's own code around the site already sets a step limit: a later key would win over ours. */
function setsOwnLimit(src, hit) {
  const start = src.lastIndexOf("generationUuid:", hit.index);
  const end = src.indexOf("})}", hit.index + hit[0].length);
  if (start < 0 || end < 0) return false;
  return /[,{]maxSteps:/.test(src.slice(start, hit.index) + src.slice(hit.index + hit[0].length, end));
}

export function inspect(src) {
  const limitHits = [...src.matchAll(LIMIT_RE)];
  const limitDone = [...src.matchAll(LIMIT_PATCHED_RE)];
  const keepHits = [...src.matchAll(KEEP_RE)];
  const keepDone = [...src.matchAll(KEEP_PATCHED_RE)];
  let limit = siteState(limitHits, limitDone);
  let reason;
  const hit = limitHits[0] || limitDone[0];
  if (limit === "patched" || limit === "unpatched") {
    if (!FIELD_RE.test(src)) { limit = "unknown"; reason = "max-steps-field-missing"; }
    else if (setsOwnLimit(src, hit)) { limit = "unknown"; reason = "cursor-sets-its-own-limit"; }
  }
  const keep = siteState(keepHits, keepDone);
  let state;
  if (limit === "patched" && keep === "patched") state = "patched";
  else if (limit === "unpatched" || keep === "unpatched") state = "unpatched";
  else if (limit === "patched") state = "limit-only";
  else if (keep === "patched") state = "keep-only";
  else state = limit === "mixed" || keep === "mixed" ? "mixed" : "unknown";
  return { state, limit, keep, reason, limitHits, limitDone, keepHits, keepDone };
}

export function apply(src) {
  const found = inspect(src);
  let next = src;
  if (found.limit === "unpatched") next = next.replace(found.limitHits[0][0], () => limitPatched(found.limitHits[0][1]));
  if (found.keep === "unpatched") next = next.replace(found.keepHits[0][0], () => keepPatched(found.keepHits[0]));
  const after = inspect(next);
  return { src: next, changed: next !== src, state: after.state, limit: after.limit, keep: after.keep, reason: after.reason };
}

export function revert(src) {
  const found = inspect(src);
  let next = src;
  for (const m of found.limitDone) next = next.replace(m[0], () => limitOriginal(m[1]));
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
    emit({ ok: true, action: "dry-run", target, state: before.state, limit: before.limit, keep: before.keep, reason: before.reason, wouldPatch: before.state === "unpatched" }, args.json);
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
  recordPatch(key, { state: after.state, target, action: r.changed ? verb : "noop", limit: after.limit, keep: after.keep, reason: after.reason || null });
  emit({
    ok, action: r.changed ? verb : "noop", target, stateAfter: after.state, limit: after.limit, keep: after.keep, reason: after.reason,
    note: r.changed && cursorProcesses().length ? "Changed on disk. Open Cursor windows keep the old code until the window reloads." : undefined,
  }, args.json);
  return ok ? 0 : 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) {
  const { withWorkbenchLock } = await import("./workbench-lock.mjs");
  process.exit(withWorkbenchLock(main));
}
