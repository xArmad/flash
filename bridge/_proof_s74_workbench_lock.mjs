/**
 * @proof-kind offline
 * §74 — the workbench patchers can no longer rewrite Cursor's bundle at the
 * same time (workbench-lock.mjs), and the extension runs them in sequence.
 *   L1 two processes holding the lock never overlap (start/end pairs never interleave)
 *   L2 a stale lock (a killed patcher) is taken over instead of blocking forever
 *   L3 both patchers run main() under the lock; the extension chains them
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withWorkbenchLock } from "./workbench-lock.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s74-wblock-"));
const lockPath = path.join(tmp, "test.lock");
const trace = path.join(tmp, "trace.txt");
const worker = path.join(tmp, "worker.mjs");
fs.writeFileSync(worker, [
  `import fs from "node:fs";`,
  `import { withWorkbenchLock } from ${JSON.stringify(pathToFileURL(path.join(here, "workbench-lock.mjs")).href)};`,
  `const [lockPath, trace, tag] = process.argv.slice(2);`,
  `withWorkbenchLock(() => {`,
  `  fs.appendFileSync(trace, "start " + tag + "\\n");`,
  `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);`,
  `  fs.appendFileSync(trace, "end " + tag + "\\n");`,
  `}, { lockPath });`,
].join("\n"));
const run = (tag) => new Promise((resolve) => spawn(process.execPath, [worker, lockPath, trace, tag], { stdio: "ignore" }).on("exit", resolve));
await Promise.all([run("A"), run("B"), run("C")]);
const lines = fs.readFileSync(trace, "utf8").trim().split("\n");
let nested = false;
for (let i = 0; i < lines.length; i += 2) {
  const [s, e] = [lines[i], lines[i + 1]];
  if (!s?.startsWith("start ") || e !== `end ${s.slice(6)}`) nested = true;
}
check("L1 three processes: critical sections never overlap", !nested && lines.length === 6, lines.join(" | "));

fs.writeFileSync(lockPath, "99999");
const old = (Date.now() - 10 * 60 * 1000) / 1000;
fs.utimesSync(lockPath, old, old);
let ran = false;
withWorkbenchLock(() => { ran = true; }, { lockPath, timeoutMs: 3000 });
check("L2 a stale lock is taken over", ran && !fs.existsSync(lockPath));

const strip = fs.readFileSync(path.join(here, "patch-chat-usage-strip.mjs"), "utf8");
const ctx = fs.readFileSync(path.join(here, "patch-context-usage.mjs"), "utf8");
const ext = fs.readFileSync(path.join(here, "flash-switch", "extension.js"), "utf8");
check("L3a both patchers run main() under the lock", /process\.exit\(withWorkbenchLock\(main\)\)/.test(strip) && /process\.exit\(withWorkbenchLock\(main\)\)/.test(ctx));
check("L3b the extension chains them (second starts after the first exits)", /runWorkbenchPatchers\(\);/.test(ext) && /const \[first, \.\.\.rest\] = patchers;/.test(ext) && /runPatchSilently\(first\.script, first\.args, \(\) => runWorkbenchPatchers\(rest\)\)/.test(ext) && /args: \["--glass"\]/.test(ext) && /child\.on\("exit", once\)/.test(ext));

fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((ok) => !ok).length;
console.log(`§74 workbench lock: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
