#!/usr/bin/env node
/**
 * §250 2026-12-15 — a subagent's tab shows the effort it really runs at.
 *
 * Owner: "the cursor UI of the effort level of models are mismatched". A Task
 * child runs on a model string that names its level, `<row>-1m-high`
 * (engine `TaskModel::slug`, also listed as the variant's `legacySlug` in the
 * picker catalogue). The engine reads the level from that string and sent High
 * on every call (llm_calls, 2026-12-16: four audit children, effort=high on all
 * 127 calls). Cursor's child tab said Off.
 *
 * Cause, read from this build: Cursor creates the child composer through
 * `_resolveChildModelConfig`, which calls `fixupModelConfigForCurrentFlag`,
 * which fills `selectedModels` from the model name with
 * `resolveSelectedModelsFromModelName`. That function maps the name to the
 * catalogue row and sets `parameters: []`, discarding the level the name
 * carries. The tab then shows the row's default (`reasoning: off`), and a
 * follow-up typed in that tab is sent at Off.
 *
 * Cursor already has the right lookup: `pickVariantForLegacySlug(row, name)`
 * returns the catalogue variant whose `legacySlug` is that name, with its
 * `parameterValues`. This patch makes `resolveSelectedModelsFromModelName` use
 * it, so `<row>-1m-high` becomes `{ modelId: <row>, parameters: [context=1m,
 * reasoning=high] }`. A name that is not a variant slug keeps `parameters: []`
 * exactly as before.
 *
 * The edit is the one method body, matched by shape (identifiers may differ
 * per build), in both the IDE bundle and the agent/glass bundle. A build where
 * the method has another shape, or the import is missing, is refused, never
 * guessed. Marker: the patched body contains `/*flash-slug-params*\/`.
 *
 * Usage: node bridge/patch-child-effort.mjs [--apply|--revert] [--json] [--glass] [--target <path>]
 * Exit: 0 ok, 1 write denied, 2 shape not found / ambiguous, 64 bad args.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cursorProcesses, emit, fileInfo, parsePatchArgs, readTarget, rebaseBackup, writeFailure } from "./cursor-patch-lib.mjs";
import { recordPatch } from "./patch-state.mjs";

const WORKBENCH = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs", "Cursor", "resources", "app", "out", "vs", "workbench",
);
const DEFAULT_TARGET = path.join(WORKBENCH, "workbench.desktop.main.js");
const DEFAULT_GLASS_TARGET = path.join(WORKBENCH, "workbench.glass.main.js");
const MARK = "/*flash-slug-params*/";

// resolveSelectedModelsFromModelName(e,t=this.getAvailableDefaultModels()){const i=this.normalizeModelList(e);
//   return i.length===0?[]:i.map(n=>({modelId:t.length>0?this.resolveToCatalogName(n,t):n,parameters:[]}))}
const ORIGINAL_RE = /resolveSelectedModelsFromModelName\(([\w$]+),([\w$]+)=this\.getAvailableDefaultModels\(\)\)\{const ([\w$]+)=this\.normalizeModelList\(\1\);return \3\.length===0\?\[\]:\3\.map\(([\w$]+)=>\(\{modelId:\2\.length>0\?this\.resolveToCatalogName\(\4,\2\):\4,parameters:\[\]\}\)\)\}/g;
const PATCHED_RE = /resolveSelectedModelsFromModelName\([\w$]+,[\w$]+=this\.getAvailableDefaultModels\(\)\)\{\/\*flash-slug-params\*\/[^\n]*?\/\*\/flash-slug-params\*\/\}/g;
const PICK_RE = /pickVariantForLegacySlug\$\w+ as ([\w$]+)[,}]/;

// Second site, in _resolveChildModelConfig: when the resolved model ids equal
// the parent's, Cursor keeps the PARENT's selectedModels, so the parent's
// level (e.g. Off from the picker) wins over the level the child's slug names.
//   l=o&&a&&a.length===o.length&&o.every((c,d)=>c.modelId===a[d].modelId)?a:o;return{modelName:
// Patched: keep the parent's entry only when the resolved one carries no
// parameters of its own (a plain row name), exactly the old behaviour then.
const KEEP_RE = /([\w$]+)=([\w$]+)&&([\w$]+)&&\3\.length===\2\.length&&\2\.every\(\(([\w$]+),([\w$]+)\)=>\4\.modelId===\3\[\5\]\.modelId\)\?\3:\2;return\{modelName:/g;
const KEEP_MARK = "/*flash-child-params*/";
const KEEP_PATCHED_RE = /\/\*flash-child-params\*\/([\w$]+)=([\w$]+)&&([\w$]+)&&\3\.length===\2\.length&&\2\.every\(\(([\w$]+),([\w$]+)\)=>\4\.modelId===\3\[\5\]\.modelId&&!\(\4\.parameters&&\4\.parameters\.length\)\)\?\3:\2;return\{modelName:/g;
const keepPatched = ([, l, o, a, c, d]) => `${KEEP_MARK}${l}=${o}&&${a}&&${a}.length===${o}.length&&${o}.every((${c},${d})=>${c}.modelId===${a}[${d}].modelId&&!(${c}.parameters&&${c}.parameters.length))?${a}:${o};return{modelName:`;
const keepOriginal = ([, l, o, a, c, d]) => `${l}=${o}&&${a}&&${a}.length===${o}.length&&${o}.every((${c},${d})=>${c}.modelId===${a}[${d}].modelId)?${a}:${o};return{modelName:`;

/** The patched method for one build's identifiers. */
export function patchedBody({ e, t, i, n }, pick) {
  const name = (v) => `${v}`;
  return `resolveSelectedModelsFromModelName(${e},${t}=this.getAvailableDefaultModels()){${MARK}const ${i}=this.normalizeModelList(${e});`
    + `return ${i}.length===0?[]:${i}.map(${n}=>{const _id=${t}.length>0?this.resolveToCatalogName(${n},${t}):${n};`
    + `const _row=${t}.find(_r=>_r.name===_id);let _v;try{_v=_row&&_row.variants&&_row.name!==${n}?${pick}(_row,${n}):void 0}catch{_v=void 0}`
    + `return{modelId:_id,parameters:_v&&_v.parameterValues?_v.parameterValues.map(_p=>({id:_p.id,value:_p.value})):[]}})`
    + `/*/flash-slug-params*/}`;
}

export function inspect(src) {
  const original = [...src.matchAll(ORIGINAL_RE)];
  const patched = [...src.matchAll(PATCHED_RE)];
  const keep = [...src.matchAll(KEEP_RE)];
  const keepPatchedHits = [...src.matchAll(KEEP_PATCHED_RE)];
  const pick = PICK_RE.exec(src)?.[1] || null;
  let state = "unknown";
  const bothPatched = patched.length === 1 && original.length === 0 && keepPatchedHits.length === 1 && keep.length === 0;
  const bothOriginal = original.length === 1 && patched.length === 0 && keep.length === 1 && keepPatchedHits.length === 0;
  // A bundle patched by the first version (method only) still counts as unpatched for the second site.
  const firstOnly = patched.length === 1 && original.length === 0 && keep.length === 1 && keepPatchedHits.length === 0;
  if (bothPatched) state = "patched";
  else if (bothOriginal || firstOnly) state = "unpatched";
  else if (original.length + patched.length > 1 || keep.length + keepPatchedHits.length > 1) state = "mixed";
  return { state, original, patched, keep, keepPatched: keepPatchedHits, pick, firstOnly };
}

export function apply(src) {
  const found = inspect(src);
  if (found.state === "patched") return { src, changed: false, state: "patched" };
  if (found.state !== "unpatched") return { src, changed: false, state: found.state, reason: "shape-not-found-or-ambiguous" };
  if (!found.pick) return { src, changed: false, state: "unknown", reason: "pickVariantForLegacySlug-import-missing" };
  let next = src;
  if (!found.firstOnly) {
    const m = found.original[0];
    next = next.replace(m[0], patchedBody({ e: m[1], t: m[2], i: m[3], n: m[4] }, found.pick));
  }
  const k = found.keep[0];
  next = next.replace(k[0], keepPatched(k));
  return { src: next, changed: true, state: "patched" };
}

/** Undo: rebuild both original sites from the patched ones' identifiers. */
export function revert(src) {
  const found = inspect(src);
  if (found.state !== "patched") return { src, changed: false, state: found.state };
  const text = found.patched[0][0];
  const head = /resolveSelectedModelsFromModelName\(([\w$]+),([\w$]+)=/.exec(text);
  const inner = /const ([\w$]+)=this\.normalizeModelList/.exec(text);
  const arrow = /\.map\(([\w$]+)=>\{const _id=/.exec(text);
  if (!head || !inner || !arrow) return { src, changed: false, state: "mixed", reason: "cannot-parse-patched" };
  const [e, t, i, n] = [head[1], head[2], inner[1], arrow[1]];
  const original = `resolveSelectedModelsFromModelName(${e},${t}=this.getAvailableDefaultModels()){const ${i}=this.normalizeModelList(${e});return ${i}.length===0?[]:${i}.map(${n}=>({modelId:${t}.length>0?this.resolveToCatalogName(${n},${t}):${n},parameters:[]}))}`;
  const kp = found.keepPatched[0];
  return { src: src.replace(text, original).replace(kp[0], keepOriginal(kp)), changed: true, state: "unpatched" };
}

function parseArgs(argv) {
  const glass = argv.includes("--glass");
  const out = parsePatchArgs(argv.filter((a) => a !== "--glass"), glass ? DEFAULT_GLASS_TARGET : DEFAULT_TARGET);
  out.glass = glass;
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { process.stdout.write("patch-child-effort.mjs [--apply|--revert] [--json] [--glass] [--target <path>]\n"); return 0; }
  if (args.bad) { process.stderr.write(`unknown arg: ${args.bad}\n`); return 64; }
  if (args.apply && args.revert) { process.stderr.write("--apply and --revert are mutually exclusive\n"); return 64; }
  const target = args.target;
  const key = args.glass ? "child-effort-glass" : "child-effort";
  if (!fileInfo(target).exists) {
    recordPatch(key, { state: "missing", target });
    emit({ ok: false, error: "target-missing", target }, args.json);
    return 2;
  }
  const src = readTarget(target);
  if (args.revert) {
    const r = revert(src);
    if (r.changed) {
      try { fs.writeFileSync(target, r.src, "utf8"); } catch (err) { emit(writeFailure(err, "--revert"), args.json); return 1; }
    }
    const after = inspect(readTarget(target)).state;
    recordPatch(key, { state: after, target, action: "revert" });
    emit({ ok: after === "unpatched", action: "revert", target, stateAfter: after }, args.json);
    return after === "unpatched" ? 0 : 2;
  }
  const before = inspect(src);
  if (!args.apply) {
    emit({ ok: true, action: "dry-run", target, state: before.state, pick: before.pick, wouldPatch: before.state === "unpatched" && Boolean(before.pick) }, args.json);
    return 0;
  }
  const r = apply(src);
  if (!r.changed) {
    recordPatch(key, { state: r.state, target, action: r.state === "patched" ? "noop" : "refused", reason: r.reason });
    emit({ ok: r.state === "patched", action: r.state === "patched" ? "noop-already-patched" : "refused", target, state: r.state, reason: r.reason }, args.json);
    return r.state === "patched" ? 0 : 2;
  }
  try {
    rebaseBackup(`${target}.bak-child-effort`, src);
    fs.writeFileSync(target, r.src, "utf8");
  } catch (err) {
    recordPatch(key, { state: before.state, target, reason: err?.code === "EBUSY" ? "cursor-locking-file" : "write-failed" });
    emit(writeFailure(err, "--apply"), args.json);
    return 1;
  }
  const after = inspect(readTarget(target)).state;
  recordPatch(key, { state: after, target, action: "apply" });
  const procs = cursorProcesses();
  emit({
    ok: after === "patched", action: "apply", target, stateAfter: after,
    note: procs.length ? "Patched on disk. Open Cursor windows keep the old code until the window reloads." : "Patched on disk.",
  }, args.json);
  return after === "patched" ? 0 : 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isMain) {
  const { withWorkbenchLock } = await import("./workbench-lock.mjs");
  process.exit(withWorkbenchLock(main));
}
