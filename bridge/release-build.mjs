#!/usr/bin/env node
/**
 * Build one Flash release from this checkout's tracked files.
 *
 *   node bridge/release-build.mjs --out <dir> [--version 1.0.<n>] [--engine-sha <hex> --engine-url <url>]
 *
 * Writes <dir>/tree/ (the shipped files, the snapshot the public repo carries),
 * <dir>/manifest.json (sha256 of every file) and <dir>/flash.zip (tree + manifest).
 * Refuses (exit 1) when a shipped file holds a credential shape (the publish
 * gate) or a path that only exists on the owner's machine: a release goes to
 * every user, so a leak there is a leak to everyone.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { releaseFiles, REPO_ROOT } from "./release-files.mjs";
import { scanPublishSet } from "./_publish_gate.mjs";
import { dirEntries, zipBuffer } from "./zip-write.mjs";

const OWNER_PATH = /[A-Za-z]:[\\/]{1,4}Users[\\/]{1,4}armad\b/i;
// GitHub push protection refuses these; the local gate must refuse them first.
const GOOGLE_OAUTH_SECRET = /GOCSPX-[A-Za-z0-9_-]{20,}/;

/** Shipped files that must not reach users; returns `file:line rule` strings. */
export function leakFindings(root, files, read = (f) => fs.readFileSync(path.join(root, f), "utf8")) {
  const out = [];
  const gate = scanPublishSet({ files, cwd: root });
  for (const f of gate.findings) out.push(`${f.file}:${f.line ?? "-"} ${f.rule}`);
  for (const file of files) {
    const text = read(file);
    text.split("\n").forEach((line, i) => {
      if (GOOGLE_OAUTH_SECRET.test(line)) out.push(`${file}:${i + 1} google-oauth-secret`);
      if (!OWNER_PATH.test(line)) return;
      if (/^\s*(\*|\/\/|#)/.test(line)) return;
      out.push(`${file}:${i + 1} owner-path`);
    });
  }
  return out;
}

export function buildRelease({ root = REPO_ROOT, out, version, tag = version ? `v${version}` : "", engine = null, files = releaseFiles(), commit = "", fromGit = false }) {
  if (!out) throw new Error("--out is required");
  if (!version) throw new Error("--version is required");
  const tree = path.join(out, "tree");
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(tree, { recursive: true });
  const entries = [];
  for (const rel of files) {
    // fromGit: the committed blob, byte for byte what raw.githubusercontent serves
    // (a Windows checkout can rewrite line endings in the working tree).
    const bytes = fromGit
      ? execFileSync("git", ["-C", root, "show", `HEAD:${rel}`], { maxBuffer: 256e6 })
      : fs.readFileSync(path.join(root, rel));
    const dst = path.join(tree, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, bytes);
    entries.push({ path: rel, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
  }
  const manifest = { v: 1, version, tag, commit, builtAt: new Date().toISOString(), files: entries };
  if (engine) manifest.engine = engine;
  fs.writeFileSync(path.join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const zip = path.join(out, "flash.zip");
  fs.writeFileSync(zip, zipBuffer(dirEntries(tree)));
  return { manifest, zip, tree };
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : "";
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  const files = releaseFiles();
  const leaks = leakFindings(REPO_ROOT, files);
  if (leaks.length) {
    for (const l of leaks) console.error(`LEAK ${l}`);
    console.error(`refused: ${leaks.length} finding(s) in the shipped files`);
    process.exit(1);
  }
  if (argv.includes("--check")) {
    console.log(`ok: ${files.length} shipped file(s), no leaks`);
    process.exit(0);
  }
  const engineSha = arg(argv, "--engine-sha");
  const engine = engineSha ? { sha256: engineSha.toLowerCase(), url: arg(argv, "--engine-url"), source: arg(argv, "--engine-source") || undefined } : null;
  const { manifest, zip } = buildRelease({
    out: path.resolve(arg(argv, "--out")),
    version: arg(argv, "--version"),
    engine,
    files,
    commit: arg(argv, "--commit"),
    fromGit: argv.includes("--from-git"),
  });
  console.log(`built ${manifest.version}: ${manifest.files.length} file(s) -> ${zip}`);
}
