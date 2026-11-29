/**
 * §74 2026-11-07 — the one rule for account ids that reach the filesystem.
 *
 * Found in the s74 audit: POST /control/forget {"id":".."} ran
 * rmSync(join(accountsDir, ".."), { recursive: true }) = the whole bridge/
 * folder ("..\\.." = the whole project). /control answered CORS with "*" and
 * parsed any body as JSON, so any web page (including one the agent opens in
 * the built-in browser) could send it as a no-preflight text/plain POST.
 *
 * Ids Flash creates are short hex/uuid slices or "desktop"; anything else is
 * refused before a path is built, and the built path must be a direct child
 * of its root.
 */
import path from "node:path";

export const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isAccountId(id) {
  return typeof id === "string" && ACCOUNT_ID_RE.test(id);
}

/** The folder of account `id` under `root`; throws for any id that could escape it. */
export function accountDir(root, id) {
  if (!isAccountId(id)) throw new Error("Unknown account id.");
  const base = path.resolve(root);
  const dir = path.resolve(base, id);
  if (path.dirname(dir) !== base) throw new Error("Unknown account id.");
  return dir;
}
