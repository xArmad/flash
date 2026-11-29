/**
 * @proof-kind offline
 * §74d — supervisor / patcher / watcher audit items (review 38be665c), as
 * behaviour. Sandbox folders only; never touches Cursor's real bundles.
 *
 *  U1 panel: a running supervisor whose recorded code hash matches the files
 *     is "current"; after a code change it is "stale"; with no record
 *     (started before §74d) it is "unknown" and the panel says so
 *  U2 the hash ignores line endings (a CRLF rewrite is not new code)
 *  U3 skillCapStatus reads the bundle once while its size+mtime are unchanged
 *  U4 context patch: a stale version is replaced and revert removes only its
 *     own line; the strip line appended AFTER it survives both (before: cut
 *     "from the first old marker to end of file")
 *  U5 the backup follows the unpatched base after a "Cursor update"
 *  U6 flash.ps1: `off` stops the skill-cap watcher; restart-slot with nothing
 *     listening is not reported as success (source contract; flash.ps1 is
 *     never run by an offline proof)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const here = import.meta.dirname;
const control = require("./flash-switch/control.js");
const rev = await import("./supervisor-rev.mjs");
const contextPatch = await import("./patch-context-usage.mjs");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s74d-ui-"));
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

try {
  // ---- U1/U2 supervisor revision ----
  const bridge = path.join(root, "bridge");
  fs.mkdirSync(bridge);
  fs.copyFileSync(path.join(here, "supervisor-code.json"), path.join(bridge, "supervisor-code.json"));
  for (const name of rev.supervisorCodeFiles(bridge)) fs.writeFileSync(path.join(bridge, name), `// ${name}\nexport const x = 1;\n`);
  fs.writeFileSync(path.join(bridge, "flash-supervisor.pid"), String(process.pid));
  check("U1a no record -> unknown, panel warns", control.supervisorStatus(bridge).state === "unknown" && /Turn Flash off and on/.test(control.supervisorLine(control.supervisorStatus(bridge))));
  rev.writeSupervisorRev(bridge, process.pid);
  check("U1b recorded and unchanged -> current, no line", control.supervisorStatus(bridge).state === "current" && control.supervisorLine(control.supervisorStatus(bridge)) === "");
  const sup = path.join(bridge, "flash-supervisor.mjs");
  fs.writeFileSync(sup, fs.readFileSync(sup, "utf8").replace(/\n/g, "\r\n"));
  check("U2 CRLF rewrite is not new code", control.supervisorStatus(bridge).state === "current");
  fs.appendFileSync(sup, "export const y = 2;\n");
  check("U1c code changed after start -> stale", control.supervisorStatus(bridge).state === "stale" && /older code/.test(control.supervisorLine(control.supervisorStatus(bridge))));

  // ---- U3 skill-cap status cache ----
  const lad = path.join(root, "lad");
  const target = path.join(lad, "Programs", "Cursor", "resources", "app", "extensions", "cursor-agent-exec", "dist", "main.js");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "var a=1;function Nv(e){return(0,Re.Ti)(e,9e15)}var b=2;");
  let reads = 0;
  const countingFs = { ...fs, readFileSync: (file, ...rest) => { if (file === target) reads += 1; return fs.readFileSync(file, ...rest); } };
  const env = { LOCALAPPDATA: lad, PROGRAMDATA: path.join(root, "pd") };
  const s1 = control.skillCapStatus(env, countingFs);
  const s2 = control.skillCapStatus(env, countingFs);
  check("U3a unchanged bundle read once for two paints", s1.patch === "on" && s2.patch === "on" && reads === 1, `reads=${reads}`);
  fs.writeFileSync(target, "var a=1;function Nv(e){return(0,Re.Ti)(e,1536)}var bb=22;");
  const s3 = control.skillCapStatus(env, countingFs);
  check("U3b a changed bundle is read again", s3.patch === "off" && reads === 2, `reads=${reads}`);

  // ---- U4/U5 context patch on a sandbox bundle ----
  const bundle = path.join(root, "workbench.desktop.main.js");
  const pristine = `/* cursor */var x=1;"${contextPatch.ANCHOR_CLASS}";var y=2;\n`;
  const stripLine = "\n;/*flash-usage-strip-v00000000*/(function(){/*strip*/})();\n";
  const oldContext = "\n;/*flash-context-usage-v5*/(function(){/*old ctx*/})();\n";
  fs.writeFileSync(bundle, pristine + oldContext + stripLine);
  const run = (args) => spawnSync(process.execPath, [path.join(here, "patch-context-usage.mjs"), ...args, "--json", "--target", bundle], { encoding: "utf8" });
  const applied = run(["--apply"]);
  const afterApply = fs.readFileSync(bundle, "utf8");
  check("U4a stale context replaced, strip line kept", applied.status === 0 && !afterApply.includes("/*old ctx*/") && afterApply.includes("/*strip*/") && afterApply.includes(contextPatch.LATEST_MARKER), `exit=${applied.status}`);
  const reverted = run(["--revert"]);
  check("U4b revert removes only the context line", reverted.status === 0 && fs.readFileSync(bundle, "utf8") === pristine + stripLine, `exit=${reverted.status}`);
  check("U5a backup holds the base without the context line", fs.readFileSync(`${bundle}.bak-context-usage`, "utf8") === pristine + stripLine);
  const updated = pristine.replace("var y=2;", "var y=3; /* cursor update */");
  fs.writeFileSync(bundle, updated);
  run(["--apply"]);
  check("U5b after a Cursor update the backup follows the new base", fs.readFileSync(`${bundle}.bak-context-usage`, "utf8") === updated);

  // ---- U6 flash.ps1 contracts ----
  const ps = fs.readFileSync(path.join(here, "flash.ps1"), "utf8");
  check("U6a off writes the watcher stop file and kills the watcher", /skill-cap-watcher\.stop/.test(ps) && /\*skill-cap-watcher\.mjs\*/.test(ps));
  check("U6b restart-slot with nothing listening exits 3", /else \{[\s\S]{0,200}\$code = 3/.test(ps));
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
  results.push(false);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§74d ui: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.length && results.every(Boolean) ? 0 : 1);
