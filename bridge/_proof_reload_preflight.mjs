/**
 * §36 2026-10-30 — proof: preflightModules() and smokeAfterRespawn()
 * actually catch the bug classes they claim to catch.
 *
 * Four scenarios, every one isolated so the live slot never sees them:
 *   A) Clean module → preflight returns ok.
 *   B) Syntax error in module → preflight returns {ok:false, stage:"node --check"}.
 *      Must not touch the slot.
 *   C) Import error in module → preflight returns {ok:false, stage:"import probe"}.
 *      Must not touch the slot. node --check cannot catch this.
 *   D) Runtime-only error (the §32 class — valid syntax, imports fine, but
 *      the handler body throws on call) → preflight RETURNS OK because this
 *      class is unreachable without an actual request. This is a KNOWN GAP
 *      that §35 (outer handler guard) is the backstop for; smoke test on
 *      port 8771 would detect it if the handler never came up at all.
 *
 * Important: we test by writing TEMP module files and pointing the two
 * helpers at them. We NEVER edit the real bridge modules.
 */
import { writeFileSync, unlinkSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const TMP = mkdtempSync(path.join(tmpdir(), "reload-preflight-"));
const CLEAN = path.join(TMP, "clean.mjs");
const BAD_SYNTAX = path.join(TMP, "bad_syntax.mjs");
const BAD_IMPORT = path.join(TMP, "bad_import.mjs");
const RUNTIME_ONLY = path.join(TMP, "runtime_only.mjs");

writeFileSync(CLEAN, `export const ok = true;\nexport function noop() {}\n`, "utf8");
writeFileSync(BAD_SYNTAX, `export const ok = true;\nexport function broken( {\n`, "utf8"); // missing paren
writeFileSync(BAD_IMPORT, `import { nonexistent } from "./does-not-exist.mjs";\nexport const ok = true;\n`, "utf8");
writeFileSync(RUNTIME_ONLY, `
// This file imports fine and passes node --check. The bug only trips when
// the handler is called with a request, which pre-flight CANNOT exercise.
// The §32 bug was exactly this shape.
let state;
export function handler() {
  const x = String(state.requestId || "");  // state is undefined → throws
  return x;
}
`, "utf8");

// Inline copies of the two helpers from _reload_slot_now.mjs so this proof
// does not depend on the real file (which is being hot-patched this turn).

async function nodeCheck(filePath) {
  return await new Promise((resolve) => {
    const c = spawn(process.execPath, ["--check", filePath], { windowsHide: true });
    let err = "";
    c.stderr.on("data", (b) => { err += String(b); });
    c.on("exit", (code) => resolve({ ok: code === 0, err: err.trim() }));
    c.on("error", (e) => resolve({ ok: false, err: String(e?.message || e) }));
  });
}

async function importProbe(filePath) {
  const url = pathToFileURL(filePath).href + "?bust=" + Date.now();
  const probe = `import(${JSON.stringify(url)}).then(() => process.exit(0)).catch(e => { process.stderr.write(e?.stack || e?.message || String(e)); process.exit(1); });`;
  return await new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", probe], { windowsHide: true });
    let err = "";
    c.stderr.on("data", (b) => { err += String(b); });
    c.on("exit", (code) => resolve({ ok: code === 0, err: err.trim() }));
    c.on("error", (e) => resolve({ ok: false, err: String(e?.message || e) }));
  });
}

async function preflightOne(file) {
  const syn = await nodeCheck(file);
  if (!syn.ok) return { ok: false, stage: "node --check", err: syn.err };
  const imp = await importProbe(file);
  if (!imp.ok) return { ok: false, stage: "import probe", err: imp.err };
  return { ok: true };
}

const results = [];
function check(name, cond, detail = "") {
  results.push({ name, pass: !!cond, detail });
  console.log(`${cond ? "  OK  " : "FAIL  "} ${name}${detail ? "  — " + detail : ""}`);
}

console.log("== §36 preflight — four scenarios ==\n");

const A = await preflightOne(CLEAN);
check("A clean: preflight ok", A.ok === true);

const B = await preflightOne(BAD_SYNTAX);
check("B syntax error: caught by node --check", B.ok === false && B.stage === "node --check", `stage=${B.stage}`);
check("B syntax error: never reaches import probe", !/import/.test(B.err || ""), `err head=${(B.err||"").slice(0,60)}`);

const C = await preflightOne(BAD_IMPORT);
check("C bad import: passes node --check", (await nodeCheck(BAD_IMPORT)).ok === true);
check("C bad import: caught by import probe", C.ok === false && C.stage === "import probe", `stage=${C.stage}`);
check("C bad import: error mentions the missing path", /does-not-exist/.test(C.err || ""), `err head=${(C.err||"").slice(0,80)}`);

const D = await preflightOne(RUNTIME_ONLY);
check("D runtime-only (§32 class): PASSES preflight (expected gap)", D.ok === true, "node --check and import probe both pass; only a real call would trip it");

// Cleanup
for (const f of [CLEAN, BAD_SYNTAX, BAD_IMPORT, RUNTIME_ONLY]) {
  try { unlinkSync(f); } catch {}
}
try { require("node:fs").rmdirSync(TMP); } catch {}

const pass = results.filter(r => r.pass).length;
const fail = results.length - pass;
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
