/**
 * @proof-kind offline
 *
 * §66f proof — warmDesktop/warmDesktopUsage must survive Claude Desktop being
 * closed. Repro: on a fresh boot, loadLiveDesktopSession() throws synchronously
 * ("No claude.exe process found"). The old shape — a setImmediate callback
 * that calls accountIdentity(loadLiveDesktopSession()) directly — leaked the
 * throw to process.on("uncaughtException") → process.exit(1). The panel's
 * /control poll ran every ~8 s, so the old slot died mid-stream every 8 s and Cursor
 * surfaced "error decoding response body". Fix: wrap the sync call in a
 * Promise.resolve().then(...) callback so the throw lands in the chain.
 *
 * Two layers of evidence:
 *  (1) Static — the file holds the new shape and nothing calls
 *      accountIdentity(loadLiveDesktopSession()) or
 *      accountUsage(loadLiveDesktopSession()) as a bare argument.
 *  (2) Behavioural — a child Node process runs both shapes against a
 *      sync-throwing stub. The old shape exits with code 1 and leaves a stderr
 *      line "uncaughtException"; the new shape resolves to the cached value
 *      and the process exits 0.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = fs.readFileSync(path.join(here, "claude-accounts.mjs"), "utf8");
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

// ---- static
// §74: the pollers now load the session with loadLiveDesktopSessionAsync
// (a sync powershell read froze the slot ~2.4 s every ~15 s). The load must
// still sit inside the Promise.resolve().then(...) chain, then feed the lookup.
check(
  "S1 warmDesktop loads the session inside Promise.resolve().then(...)",
  /Promise\.resolve\(\)\s*\.then\(\(\)\s*=>\s*loadLiveDesktopSessionAsync\(\)\)\s*\.then\(\(session\)\s*=>\s*accountIdentity\(session\)\)/.test(file),
);
check(
  "S2 warmDesktopUsage loads the session inside Promise.resolve().then(...)",
  /Promise\.resolve\(\)\s*\.then\(\(\)\s*=>\s*loadLiveDesktopSessionAsync\(\)\)\s*\.then\(\(session\)\s*=>\s*accountUsage\(session\)\)/.test(file),
);
// Old bare shape must not come back (match "resolve(" ... accountIdentity(loadLiveDesktopSession() )
check(
  "S3 no bare accountIdentity(loadLiveDesktopSession()) inside setImmediate",
  !/setImmediate\([^)]*\)\s*=>\s*\{\s*resolve\(\s*accountIdentity\(loadLiveDesktopSession\(\)\)/.test(file),
);
check(
  "S4 no bare accountUsage(loadLiveDesktopSession()) inside setImmediate",
  !/setImmediate\([^)]*\)\s*=>\s*\{\s*resolve\(\s*accountUsage\(loadLiveDesktopSession\(\)\)/.test(file),
);

// ---- behavioural: both patterns against a sync-throwing stub.
// The child must exit 0 if the fix shape catches, 1 if it crashes.
function runPattern(src) {
  const r = spawnSync(process.execPath, ["-e", src], { encoding: "utf8", timeout: 5_000 });
  return { code: r.status, stderr: r.stderr || "", stdout: r.stdout || "" };
}

// Old shape (what the file used to look like)
const oldShape = `
process.on("uncaughtException", (e) => { process.stderr.write("uncaught:" + e.message + "\\n"); process.exit(1); });
function loadLiveDesktopSession() { throw new Error("No claude.exe process found"); }
async function accountIdentity(_session) { return { name: "ok" }; }
let flight = null;
function warmDesktop() {
  if (flight) return flight;
  flight = new Promise((resolve) => {
    setImmediate(() => {
      resolve(
        accountIdentity(loadLiveDesktopSession())
          .then((v) => v)
          .catch(() => null)
          .finally(() => { flight = null; }),
      );
    });
  });
  return flight;
}
warmDesktop().then((v) => { process.stdout.write(String(v)); process.exit(0); });
setTimeout(() => process.exit(2), 2000);
`;

const newShape = `
process.on("uncaughtException", (e) => { process.stderr.write("uncaught:" + e.message + "\\n"); process.exit(1); });
function loadLiveDesktopSession() { throw new Error("No claude.exe process found"); }
async function accountIdentity(_session) { return { name: "ok" }; }
let flight = null;
function warmDesktop() {
  if (flight) return flight;
  flight = new Promise((resolve) => {
    setImmediate(() => {
      resolve(
        Promise.resolve()
          .then(() => accountIdentity(loadLiveDesktopSession()))
          .then((v) => v)
          .catch(() => "cached")
          .finally(() => { flight = null; }),
      );
    });
  });
  return flight;
}
warmDesktop().then((v) => { process.stdout.write(String(v)); process.exit(0); });
setTimeout(() => process.exit(2), 2000);
`;

const oldRun = runPattern(oldShape);
check(
  "B1 old shape (bare sync call in setImmediate) exits via uncaughtException",
  oldRun.code === 1 && /uncaught:No claude\.exe/.test(oldRun.stderr),
  `code=${oldRun.code} stderr=${oldRun.stderr.trim().slice(0, 120)}`,
);
const newRun = runPattern(newShape);
check(
  "B2 fix shape (Promise.resolve().then(...)) resolves and process exits cleanly",
  newRun.code === 0 && newRun.stdout === "cached" && !newRun.stderr,
  `code=${newRun.code} stdout=${newRun.stdout} stderr=${newRun.stderr.trim().slice(0, 120)}`,
);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail === 0 ? 0 : 1);
