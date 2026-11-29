/**
 * @proof-kind offline
 * §74 — copies of Claude Desktop's cookie database no longer pile up in %TEMP%
 * (measured before: 6437 claude-ck-* folders, 169 MB, since 2026-10-24).
 *
 *   K1 sweepCookieCopies removes old claude-ck-* folders under the given root
 *   K2 it keeps fresh ones (a copy being read right now) and unrelated folders
 *   K3 the live-copy reader removes its folder in `finally` (source contract),
 *      and readCookieJar closes the database in `finally`
 *   K4 the sweep runs only with background work on (in-process proofs pass
 *      { background: false } and never touch the real temp folder)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "s74-cookies-"));
process.env.FLASH_WIRE_LOG = path.join(root, "wire.log");
process.env.FLASH_CLAUDE_STATE = path.join(root, "state.json");
const { sweepCookieCopies } = await import("./claude-desktop.mjs");

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

const make = (name, ageMs) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "Cookies"), "x");
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(dir, t, t);
  return dir;
};
const old1 = make("claude-ck-old1", 3_600_000);
const old2 = make("claude-ck-old2", 86_400_000);
const fresh = make("claude-ck-fresh", 1_000);
const other = make("not-a-cookie-copy", 86_400_000);

const removed = sweepCookieCopies(root);
check("K1 old claude-ck-* folders removed", removed === 2 && !fs.existsSync(old1) && !fs.existsSync(old2), `removed=${removed}`);
check("K2 fresh copy and unrelated folder kept", fs.existsSync(fresh) && fs.existsSync(other));

const src = fs.readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");
// §74d: the only live-copy reader is now the async one.
const reader = src.slice(src.indexOf("export function loadLiveDesktopSessionAsync()"), src.indexOf("export async function accountIdentity"));
check("K3a live-copy reader deletes its folder in finally", /finally \{\s*try \{ rmSync\(dir, \{ recursive: true, force: true \}\); \}/.test(reader));
check("K3b readCookieJar closes the database in finally", /\} finally \{\s*db\.close\(\);\s*\}/.test(src));
check("K3c no caller left that copies without deleting", !/copyLiveCookieDb\(/.test(src));
check("K4 the sweep only runs with background work on", /if \(background\) \{\s*\/\/ §74: clear cookie-database copies[\s\S]{0,200}sweepCookieCopies\(\)/.test(src));

fs.rmSync(root, { recursive: true, force: true });
const failed = results.filter((ok) => !ok).length;
console.log(`§74 cookie copies: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
