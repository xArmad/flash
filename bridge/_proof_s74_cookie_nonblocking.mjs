// @proof-kind state
/**
 * §74 / §74d proof: reading a Claude login must never freeze the slot.
 *
 * Measured before §74 (CPU profile of the live slot, bridge/_audit_profile_slot.mjs):
 * the identity and usage pollers ran the synchronous cookie read (execFileSync
 * powershell) every ~15 s, each a 2.4 s event-loop stall for every chat.
 * §74d removed the synchronous loaders entirely (the website fallback, account
 * save, sign-in and failover used them too), so the red baseline is now the
 * source check C1 rather than a timing of the old function.
 *
 * Reads the REAL local cookie store (needs Claude Desktop running; no network,
 * no secrets printed). A 20 ms interval measures the worst event-loop lag:
 *  C1 no synchronous child process remains in the login/session modules
 *  C2 the async live loader stalls the loop < 250 ms
 *  C3 it returns an org and a sessionKey (fingerprint only)
 *  C4 two concurrent async calls share one read (same promise)
 *  C5 the DPAPI key cache: a second readCookieJarAsync spawns no powershell
 *     (< 150 ms where an uncached read costs > 200 ms)
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as desktop from "./claude-desktop.mjs";

let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};

async function worstLag(run) {
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 20);
    last = now;
  }, 20);
  await new Promise((r) => setTimeout(r, 60));
  const started = performance.now();
  const value = await new Promise((resolve, reject) => setImmediate(() => {
    Promise.resolve().then(run).then(resolve, reject);
  }));
  const took = performance.now() - started;
  await new Promise((r) => setTimeout(r, 60));
  clearInterval(timer);
  return { value, worst: Math.round(worst), took: Math.round(took) };
}

const fp = (session) => {
  const key = /(?:^|; )sessionKey=([^;]+)/.exec(session?.cookie || "")?.[1] || "";
  return `${session?.orgId}|${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
};

const syncCalls = [];
for (const name of ["claude-desktop.mjs", "claude-login.mjs", "claude-accounts.mjs"]) {
  const code = readFileSync(join(import.meta.dirname, name), "utf8")
    .split("\n").filter((line) => !/^\s*(\/\/|\*)/.test(line)).join("\n");
  for (const fn of ["execFileSync", "spawnSync", "execSync"]) if (new RegExp(`\\b${fn}\\s*\\(`).test(code)) syncCalls.push(`${name}:${fn}`);
}
check("C1 no synchronous child process in the session/login modules", syncCalls.length === 0, syncCalls.join(", ") || "none");

const asyncRun = await worstLag(() => desktop.loadLiveDesktopSessionAsync());
check("C2 async loader stalls the loop < 250 ms", asyncRun.worst < 250, `worst lag ${asyncRun.worst} ms, took ${asyncRun.took} ms`);

check("C3 org + sessionKey loaded", /sessionKey=/.test(asyncRun.value.cookie) && Boolean(asyncRun.value.orgId), fp(asyncRun.value).replace(/\|.*/, "|<hash>"));

const a = desktop.loadLiveDesktopSessionAsync();
const b = desktop.loadLiveDesktopSessionAsync();
check("C4 concurrent async calls share one read", a === b);
await a;

// C5: key cache. Take one copy, then time readCookieJarAsync on it (key cached by now).
const dir = mkdtempSync(join(tmpdir(), "claude-ck-proof-"));
try {
  const dest = join(dir, "Cookies");
  await desktop.snapshotLiveCookies(dest);
  const t0 = performance.now();
  const jar = await desktop.readCookieJarAsync(dest);
  const cachedMs = Math.round(performance.now() - t0);
  check("C5 cached DPAPI key: readCookieJarAsync < 150 ms (no powershell)", cachedMs < 150 && /sessionKey=/.test(jar.cookie), `${cachedMs} ms`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail === 0 ? 0 : 1);
