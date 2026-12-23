#!/usr/bin/env node
/**
 * Mirror the whole Flash source to the public repository (github.com/xArmad/flash).
 * Nothing is hidden: every tracked file of this repo plus the full cursor-byok
 * engine source (cursor-byok/) is pushed. GitHub Actions in that repo
 * (.github/workflows/release.yml) then builds the engine from source, gates the
 * release and publishes it; every installed Flash pulls it (flash-update.mjs).
 *
 *   node bridge/flash-publish.mjs            mirror HEAD now
 *   node bridge/flash-publish.mjs --dry-run  build the mirror and scan it, push nothing
 *   node bridge/flash-publish.mjs --schedule what the post-commit hook runs (debounced)
 *   node bridge/flash-publish.mjs --install-hook
 *
 * The mirror is built from committed blobs (`git archive`), never the working
 * tree, so an uncommitted edit never ships. One gate blocks the push: a
 * credential-shaped string anywhere in the mirror (GitHub push protection is
 * the second line, not the first).
 *
 * Push uses `gh` signed in as an account that can push to the repo; the token
 * stays in the environment, never argv or disk. State lives in
 * %LOCALAPPDATA%\flash-publish, outside the project folder.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pidAlive } from "./pid-alive.mjs";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.resolve(HERE, "..");
const REPO = process.env.FLASH_PUBLISH_REPO || "xArmad/flash";
const ACCOUNT = process.env.FLASH_PUBLISH_ACCOUNT || "xArmad";
const STATE_DIR = process.env.FLASH_PUBLISH_STATE || path.join(process.env.LOCALAPPDATA || os.tmpdir(), "flash-publish");
const QUIET_MS = Number(process.env.FLASH_PUBLISH_QUIET_MS) || 60_000;
const LOG = path.join(STATE_DIR, "publish.log");

fs.mkdirSync(STATE_DIR, { recursive: true });
const log = (line) => {
  const text = `${new Date().toISOString()} ${line}`;
  fs.appendFileSync(LOG, `${text}\n`);
  console.log(text);
};

/** A git hook exports GIT_DIR / GIT_INDEX_FILE / GIT_WORK_TREE; inherited, they aim every git call at the hook's repo. */
function cleanGitEnv(base = process.env) {
  const env = { ...base };
  for (const k of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[k];
  return env;
}

async function sh(cmd, args, opts = {}) {
  const r = await run(cmd, args, { maxBuffer: 512e6, windowsHide: true, ...opts, env: cleanGitEnv(opts.env) });
  return String(r.stdout).trim();
}

async function token() {
  if (process.env.FLASH_PUBLISH_TOKEN) return process.env.FLASH_PUBLISH_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  return sh("gh", ["auth", "token", "--user", ACCOUNT]);
}

function gitEnv(tok) {
  const basic = Buffer.from(`x-access-token:${tok}`).toString("base64");
  return { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`, GIT_TERMINAL_PROMPT: "0" };
}

export const SECRET_RULES = {
  "anthropic-key": /sk-ant-[A-Za-z0-9_-]{20,}/g,
  "openai-key": /\bsk-[A-Za-z0-9]{32,}/g,
  "opencode-key": /oc[-_]?sk[-_][A-Za-z0-9_-]{16,}/g,
  "oauth-token": /"(?:access|refresh)_token"\s*:\s*"[A-Za-z0-9._-]{20,}"/g,
  "google-api-key": /AIza[0-9A-Za-z_-]{35}/g,
  "google-oauth-secret": /GOCSPX-[A-Za-z0-9_-]{20,}/g,
  "github-token": /gh[pousr]_[A-Za-z0-9]{36,}/g,
  "private-key": /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  "session-key": /sessionKey["'=:\s]+[A-Za-z0-9%._-]{30,}/g,
};
// Proofs carry constructed tokens that say so in the token itself.
const FIXTURE = /fake|proof|sample|not-real|example|test|aaaa|bbbb|xxxx|PROOF/i;

/** Credential-shaped strings in the files under `dir`; returns `file rule` strings, never the value. */
export function secretFindings(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (fs.statSync(full).size > 8e6) continue;
      const text = fs.readFileSync(full, "latin1");
      for (const [rule, re] of Object.entries(SECRET_RULES)) {
        for (const m of text.matchAll(re)) {
          if (FIXTURE.test(m[0])) continue;
          out.push(`${path.relative(dir, full).split(path.sep).join("/")} ${rule}`);
          break;
        }
      }
    }
  };
  walk(dir);
  return [...new Set(out)];
}

async function extract(repoDir, ref, dest, prefix = "") {
  const tar = path.join(STATE_DIR, "archive.tar");
  await sh("git", ["-C", repoDir, "archive", "--format=tar", `--output=${tar}`, ...(prefix ? [`--prefix=${prefix}`] : []), ref]);
  // Under a git hook PATH puts Git's GNU tar first, which reads "C:" as a remote
  // host; Windows' own bsdtar takes the path as-is.
  const tarExe = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  await sh(tarExe, ["-xf", tar, "-C", dest]);
  fs.rmSync(tar, { force: true });
}

export async function publish({ dryRun = false } = {}) {
  const branch = await sh("git", ["-C", SOURCE, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== "main") return log(`skip: on branch ${branch}, the public repo mirrors main`);
  const commit = await sh("git", ["-C", SOURCE, "rev-parse", "HEAD"]);
  const short = commit.slice(0, 7);
  const count = await sh("git", ["-C", SOURCE, "rev-list", "--count", "HEAD"]);
  const engineRepo = path.join(SOURCE, "cursor-byok");
  const engineCommit = await sh("git", ["-C", engineRepo, "rev-parse", "HEAD"]);
  const subject = await sh("git", ["-C", SOURCE, "log", "-1", "--format=%s"]);

  const stage = path.join(STATE_DIR, "stage");
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  await extract(SOURCE, commit, stage);
  await extract(engineRepo, engineCommit, stage, "cursor-byok/");
  fs.copyFileSync(path.join(stage, "docs", "PUBLIC-README.md"), path.join(stage, "README.md"));
  // The dev repo ignores /cursor-byok/ because it is a separate git repo here;
  // in the mirror it is ordinary source and must be committed.
  const ignore = path.join(stage, ".gitignore");
  fs.writeFileSync(ignore, fs.readFileSync(ignore, "utf8").split(/\r?\n/).filter((l) => l.trim() !== "/cursor-byok/").join("\n"));
  fs.writeFileSync(path.join(stage, ".flash-source.json"), `${JSON.stringify({ version: `1.0.${count}`, commit, engineCommit }, null, 2)}\n`);

  const leaks = secretFindings(stage);
  if (leaks.length) throw new Error(`secret gate: ${leaks.slice(0, 8).join("; ")}`);
  log(`mirror of ${short} (engine ${engineCommit.slice(0, 7)}) passed the secret gate`);
  if (dryRun) return log(`dry run: mirror staged at ${stage}`);

  const tok = await token();
  const env = gitEnv(tok);
  const clone = path.join(STATE_DIR, "repo");
  if (!fs.existsSync(path.join(clone, ".git"))) {
    fs.rmSync(clone, { recursive: true, force: true });
    await sh("git", ["clone", "--quiet", `https://github.com/${REPO}.git`, clone], { env });
  }
  await sh("git", ["-C", clone, "config", "core.autocrlf", "false"]);
  await sh("git", ["-C", clone, "fetch", "--quiet", "origin"], { env });
  await sh("git", ["-C", clone, "checkout", "--quiet", "-B", "main", "origin/main"]);
  for (const e of fs.readdirSync(clone)) if (e !== ".git") fs.rmSync(path.join(clone, e), { recursive: true, force: true });
  fs.cpSync(stage, clone, { recursive: true });
  await sh("git", ["-C", clone, "add", "-A"]);
  const committed = await sh("git", ["-C", clone, "ls-files", "--", "cursor-byok/server/build.rs", "bridge/native-operating-contract.md"]);
  if (committed.split("\n").filter(Boolean).length !== 2) throw new Error("the mirror would not contain the engine source; nothing pushed");
  const changed = await sh("git", ["-C", clone, "status", "--porcelain"]);
  if (!changed) return log(`skip: the public repo already holds ${short}`);
  const msg = path.join(STATE_DIR, "commit-msg.txt");
  fs.writeFileSync(msg, `${subject}\n\nSource ${commit}\nEngine ${engineCommit}\n`);
  await sh("git", ["-C", clone, "-c", "user.name=Flash agent", "-c", "user.email=flash-agent@users.noreply.github.com", "commit", "--quiet", "-F", msg]);
  await sh("git", ["-C", clone, "push", "--quiet", "origin", "main"], { env });
  log(`pushed ${short} to ${REPO}; GitHub Actions builds the release`);
  return { commit };
}

/** Post-commit: note the commit, and make sure one waiter mirrors after a quiet spell. */
async function schedule() {
  const stamp = path.join(STATE_DIR, "last-commit.json");
  fs.writeFileSync(stamp, JSON.stringify({ at: Date.now() }));
  const pidFile = path.join(STATE_DIR, "waiter.pid");
  try {
    if (pidAlive(Number(fs.readFileSync(pidFile, "utf8")))) return;
  } catch { /* no waiter yet */ }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--wait"], { detached: true, stdio: "ignore", windowsHide: true, cwd: SOURCE, env: cleanGitEnv() });
  fs.writeFileSync(pidFile, String(child.pid));
  child.unref();
}

async function waitThenPublish() {
  const stamp = path.join(STATE_DIR, "last-commit.json");
  const pidFile = path.join(STATE_DIR, "waiter.pid");
  try {
    for (;;) {
      const at = Number(JSON.parse(fs.readFileSync(stamp, "utf8")).at) || 0;
      const left = at + QUIET_MS - Date.now();
      if (left <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(left + 1000, 60_000)));
    }
    await publish();
  } catch (e) {
    log(`FAILED: ${e instanceof Error ? e.message : e}`);
  } finally {
    fs.rmSync(pidFile, { force: true });
  }
}

function installHook() {
  for (const repo of [SOURCE, path.join(SOURCE, "cursor-byok")]) {
    const hooks = path.join(repo, ".git", "hooks");
    if (!fs.existsSync(hooks)) continue;
    fs.copyFileSync(path.join(SOURCE, "scripts", "git-hooks", "post-commit"), path.join(hooks, "post-commit"));
    console.log(`installed ${path.join(hooks, "post-commit")}`);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  if (argv.includes("--install-hook")) installHook();
  else if (argv.includes("--schedule")) await schedule();
  else if (argv.includes("--wait")) await waitThenPublish();
  else {
    try { await publish({ dryRun: argv.includes("--dry-run") }); } catch (e) { log(`FAILED: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; }
  }
}
