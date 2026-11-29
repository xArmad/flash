// s74: red test for _proof_s74_control_security.mjs on a COPY of bridge/ with
// the id checks removed (account-ids.mjs: every id accepted, plain join) and
// the origin policy removed. The proof's own interlock still forces the
// sandbox accounts folder, so the deletions it provokes stay inside a temp dir.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const dir = mkdtempSync(path.join(os.tmpdir(), "s74-ctlred-"));
for (const f of readdirSync(here)) {
  const full = path.join(here, f);
  if (statSync(full).isFile() && /\.(mjs|ts|md|json)$/.test(f)) copyFileSync(full, path.join(dir, f));
}
const ids = path.join(dir, "account-ids.mjs");
writeFileSync(ids, readFileSync(ids, "utf8")
  .replace("return typeof id === \"string\" && ACCOUNT_ID_RE.test(id);", "return true;")
  .replace("if (!isAccountId(id)) throw new Error(\"Unknown account id.\");", "")
  .replace("if (path.dirname(dir) !== base) throw new Error(\"Unknown account id.\");", ""));
const acc = path.join(dir, "claude-accounts.mjs");
writeFileSync(acc, readFileSync(acc, "utf8").replace("const access = controlAccess(req);", "const access = { headers: {} };"));
const run = spawnSync(process.execPath, [`--import=${pathToFileURL(path.join(dir, "_proof_net_guard.mjs")).href}`, "_proof_s74_control_security.mjs"], { cwd: dir, encoding: "utf8", timeout: 120_000 });
rmSync(dir, { recursive: true, force: true });
const out = String(run.stdout);
console.log(out.split("\n").filter((l) => /PASS|FAIL|ABORT|passed/.test(l)).join("\n"));
const red = /FAIL C1/.test(out) && /FAIL C4/.test(out) && !/ABORT/.test(out);
console.log(red ? "RED as expected: without the checks the sandbox canaries are deleted and a foreign origin is obeyed" : "NOT RED");
process.exit(red ? 0 : 1);
