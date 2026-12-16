/**
 * @proof-kind offline
 * #250 - a subagent's tab shows the effort it really runs at
 *
 * Drives bridge/patch-child-effort.mjs against (1) a fake bundle built from the
 * exact method text of this Cursor build, executed with a catalogue shaped like
 * Flash's (variants with legacySlug `<row>-1m-high`), and (2) a read-only scan of
 * the installed bundles: the shape is found exactly once in each.
 *
 * Red on the parent commit: the patcher does not exist, and the unpatched
 * method returns `parameters: []` for `<row>-1m-high` (checked in C1).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply, inspect, revert } from "./patch-child-effort.mjs";

let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} - ${error?.message || error}`); process.exitCode = 1; }
};

// The method exactly as Cursor 3.30 ships it in workbench.desktop.main.js, plus
// the import line that binds pickVariantForLegacySlug.
const METHOD = "resolveSelectedModelsFromModelName(e,t=this.getAvailableDefaultModels()){const i=this.normalizeModelList(e);return i.length===0?[]:i.map(n=>({modelId:t.length>0?this.resolveToCatalogName(n,t):n,parameters:[]}))}";
const IMPORT = "import{pickVariantForLegacySlug$3jgmnj as qqs}from\"./x.js\";";
// Cursor's own pickVariantForLegacySlug (workbench.anysphere-ui.js UFr), single-match path.
const PICK = (row, slug) => { const r = row.variants.filter((u) => u.legacySlug === slug); return r[0]; };

const ROW = "2d8a5bfb585a2eb4";
const variant = (effort) => ({ legacySlug: `${ROW}-1m-${effort}`, parameterValues: [{ id: "context", value: "1m" }, { id: "reasoning", value: effort }] });
const CATALOG = [
  { name: ROW, legacySlugs: ["off", "low", "high", "max"].map((e) => `${ROW}-1m-${e}`), variants: ["off", "low", "high", "max"].map(variant) },
  { name: "other", legacySlugs: [], variants: [] },
];

/** Run a method body text as a method on a tiny service that mimics Cursor's. */
function run(methodText, name) {
  const service = {
    getAvailableDefaultModels: () => CATALOG,
    normalizeModelList: (v) => String(v).split(",").map((x) => x.trim()).filter(Boolean),
    resolveToCatalogName(n, t) { for (const r of t) if (r.name === n) return r.name; for (const r of t) if (r.legacySlugs?.includes(n)) return r.name; return n; },
  };
  const fn = new Function("qqs", `return ({${methodText}}).resolveSelectedModelsFromModelName;`)(PICK);
  return fn.call(service, name);
}

check("C1 unpatched: Cursor drops the level a child's slug names", () => {
  assert.deepEqual(run(METHOD, `${ROW}-1m-high`), [{ modelId: ROW, parameters: [] }]);
});

const bundle = `${IMPORT}\nvar a=1;class S{${METHOD}other(){}}\n`;
const patched = apply(bundle);

check("C2 the shape is found once, with the import alias, and patched", () => {
  assert.equal(inspect(bundle).state, "unpatched");
  assert.equal(inspect(bundle).pick, "qqs");
  assert.equal(patched.changed, true);
  assert.equal(inspect(patched.src).state, "patched");
});

const methodOf = (src) => {
  const mark = src.indexOf("/*flash-slug-params*/");
  const start = src.lastIndexOf("resolveSelectedModelsFromModelName(", mark);
  const end = src.indexOf("/*/flash-slug-params*/}", mark);
  assert.ok(mark >= 0 && start >= 0 && end > start, "patched method not found");
  return src.slice(start, end + "/*/flash-slug-params*/}".length);
};
const patchedMethod = methodOf(patched.src);

check("C3 patched: the child gets the level its slug names", () => {
  for (const e of ["off", "low", "high", "max"]) {
    assert.deepEqual(run(patchedMethod, `${ROW}-1m-${e}`), [{ modelId: ROW, parameters: [{ id: "context", value: "1m" }, { id: "reasoning", value: e }] }], e);
  }
});

check("C4 patched: a plain row name, an unknown name and an empty name behave as before", () => {
  assert.deepEqual(run(patchedMethod, ROW), [{ modelId: ROW, parameters: [] }]);
  assert.deepEqual(run(patchedMethod, "other"), [{ modelId: "other", parameters: [] }]);
  assert.deepEqual(run(patchedMethod, "nope-1m-high"), [{ modelId: "nope-1m-high", parameters: [] }]);
  assert.deepEqual(run(patchedMethod, ""), []);
});

check("C5 a throwing lookup never breaks the method", () => {
  const fn = new Function("qqs", `return ({${patchedMethod}}).resolveSelectedModelsFromModelName;`)(() => { throw new Error("x"); });
  const out = fn.call({ getAvailableDefaultModels: () => CATALOG, normalizeModelList: (v) => [v], resolveToCatalogName: () => ROW }, `${ROW}-1m-high`);
  assert.deepEqual(out, [{ modelId: ROW, parameters: [] }]);
});

check("C6 apply is idempotent and revert restores the exact original bytes", () => {
  assert.equal(apply(patched.src).changed, false);
  const back = revert(patched.src);
  assert.equal(back.changed, true);
  assert.equal(back.src, bundle);
});

check("C7 a build with another shape, or no import, is refused", () => {
  assert.equal(apply(bundle.replace("parameters:[]", "parameters:[0]")).changed, false);
  assert.equal(apply(bundle.replace(IMPORT, "")).reason, "pickVariantForLegacySlug-import-missing");
  const twice = `${IMPORT}\nclass A{${METHOD}}class B{${METHOD}}\n`;
  assert.equal(inspect(twice).state, "mixed");
  assert.equal(apply(twice).changed, false);
});

const WB = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "Cursor", "resources", "app", "out", "vs", "workbench");
for (const file of ["workbench.desktop.main.js", "workbench.glass.main.js"]) {
  const p = path.join(WB, file);
  if (!fs.existsSync(p)) { console.log(`SKIP live ${file}: not installed`); continue; }
  check(`C8 the installed ${file} has the shape exactly once, and the patch evaluates`, () => {
    const src = fs.readFileSync(p, "utf8");
    const s = inspect(src);
    assert.ok(s.state === "unpatched" || s.state === "patched", `state ${s.state}`);
    assert.ok(s.pick, "pickVariantForLegacySlug import alias");
    const text = s.state === "patched" ? s.patched[0][0] : methodOf(apply(src).src);
    const fn = new Function(s.pick, `return ({${text}}).resolveSelectedModelsFromModelName;`)(PICK);
    assert.deepEqual(fn.call({ getAvailableDefaultModels: () => CATALOG, normalizeModelList: (v) => [v], resolveToCatalogName: () => ROW }, `${ROW}-1m-max`)[0].parameters[1], { id: "reasoning", value: "max" });
  });
}

if (!process.exitCode) console.log(`all ${passed} checks passed`);
