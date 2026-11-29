/**
 * @proof-kind offline
 * P3-K1/K5 — publish gate red-first proof (contract: docs/knowledge/contracts/publish-gate.md).
 *
 * The synthetic canaries below are constructed from repeated characters at run
 * time. No real key, token or cookie value is stored here or printed by the gate.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
let passed = 0;
const check = (name, run) => {
  try { run(); passed += 1; console.log(`PASS ${name}`); }
  catch (error) { console.log(`FAIL ${name} — ${error?.message || error}`); process.exitCode = 1; }
};
const fakeKeyShape = () => `oc_sk_${"A".repeat(40)}`;

const sandbox = mkdtempSync(path.join(os.tmpdir(), "publish-gate-proof-"));
try {
  const gatePath = path.join(sandbox, "_publish_gate.mjs");
  const allowlistPath = path.join(sandbox, "_publish_fixture_allowlist.json");
  const scannerPath = path.join(sandbox, "_audit_secret_scan.mjs");
  for (const name of ["_publish_gate.mjs", "_publish_fixture_allowlist.json", "_audit_secret_scan.mjs"]) {
    copyFileSync(path.join(here, name), path.join(sandbox, name));
  }
  writeFileSync(path.join(sandbox, "tmp-leak.txt"), `${fakeKeyShape()}\n`);
  writeFileSync(path.join(sandbox, "PROGRESS.md"), "");
  writeFileSync(path.join(sandbox, "masked-fixture.txt"), `key ${"o"}c_sk_AAAA...rl end\n`);
  mkdirSync(path.join(sandbox, "workspace"));
  writeFileSync(path.join(sandbox, "workspace", "notes.md"), "");
  writeFileSync(path.join(sandbox, "known-proof.txt"), `const token = "sk-ant-api03-PROOFA-${"a".repeat(32)}";\n`);
  writeFileSync(path.join(sandbox, "changed-proof.txt"), `const token = "sk-ant-api03-PROOFB-${"b".repeat(32)}";\n`);

  const { scanPublishSet } = await import(`${pathToFileUrl(gatePath)}?proof=${Date.now()}`);
  const originalAllowlist = readFileSync(allowlistPath, "utf8");
  const restoreAllowlist = () => writeFileSync(allowlistPath, originalAllowlist);
  const allowlist = JSON.parse(originalAllowlist);
  const fixture = allowlist.fixtures.find((entry) => entry.id === "s179-proof-keys");
  const fixturePath = "bridge/_proof_s179_claude_windows.mjs";
  const fixtureLine = 167;
  const oldScanner = spawnSync(process.execPath, ["-e",
    'const {readFileSync}=require("node:fs");const t=readFileSync(process.argv[1],"utf8");' +
    'console.log(/\\boc[-_][A-Za-z0-9]{24,}/.test(t)?"MATCH":"NO-MATCH");',
    path.join(sandbox, "tmp-leak.txt")], { encoding: "utf8" });

  check("R0 the old scanner regex is blind to the owner's real key shape", () => {
    assert.equal(oldScanner.stdout.trim(), "NO-MATCH", "baseline regex must miss the real shape");
  });

  const gateCli = (files, input = null) => spawnSync(process.execPath,
    [scannerPath, "--list", ...files], { cwd: sandbox, encoding: "utf8", input });
  const dryRunCli = () => spawnSync(process.execPath, [scannerPath], {
    cwd: sandbox, encoding: "utf8", input: "add 'tmp-leak.txt'\nadd 'PROGRESS.md'\n",
  });
  const assertNoKeyValue = (output) => {
    assert.ok(!output.includes(fakeKeyShape()), "gate output must never carry a key value");
  };

  check("K1.1 a real-shaped key in any candidate file is a secret finding, with no value in output", () => {
    const result = scanPublishSet({ files: ["tmp-leak.txt"], cwd: sandbox });
    assert.equal(result.ok, false);
    assert.deepEqual(result.findings.map((finding) => [finding.file, finding.line, finding.rule, finding.kind]),
      [["tmp-leak.txt", 1, "opencode-key-shape", "secret"]]);
    const cli = gateCli(["tmp-leak.txt"]);
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /^tmp-leak\.txt:1 opencode-key-shape$/m);
    assert.match(cli.stdout, /^scanned=1 hits=1$/m);
    assertNoKeyValue(cli.stdout + cli.stderr);
  });

  check("K1.2 dump paths fail independently of content, including workspace/**", () => {
    const result = scanPublishSet({ files: ["PROGRESS.md", "workspace/notes.md"], cwd: sandbox });
    assert.deepEqual(result.findings.map((finding) => [finding.file, finding.rule, finding.kind]), [
      ["PROGRESS.md", "dump-path", "path"],
      ["workspace/notes.md", "dump-path", "path"],
    ]);
    const cli = gateCli(["PROGRESS.md"]);
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /^PROGRESS\.md:null dump-path$/m);
    assertNoKeyValue(cli.stdout + cli.stderr);
  });

  check("K1.3 stdin dry-run input is parsed and both findings are reported", () => {
    const cli = dryRunCli();
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /^tmp-leak\.txt:1 opencode-key-shape$/m);
    assert.match(cli.stdout, /^PROGRESS\.md:null dump-path$/m);
    assert.match(cli.stdout, /^scanned=2 hits=2$/m);
    assertNoKeyValue(cli.stdout + cli.stderr);
  });

  check("K1.4 masked shapes are allowlisted as non-hits", () => {
    const result = scanPublishSet({ files: ["masked-fixture.txt"], cwd: sandbox });
    assert.equal(result.ok, true);
    assert.equal(result.findings.length, 0);
  });

  check("K1.5 a named fixture is suppressed only at its exact file and line", () => {
    assert.ok(fixture && fixture.id === "s179-proof-keys" && fixture.lines.includes(fixtureLine));
    const spoofed = JSON.parse(JSON.stringify(allowlist));
    spoofed.fixtures[0].file = "known-proof.txt";
    spoofed.fixtures[0].lines = [1];
    writeFileSync(allowlistPath, JSON.stringify(spoofed, null, 2) + "\n");
    const allowed = scanPublishSet({ files: ["known-proof.txt"], cwd: sandbox, allowlistPath });
    assert.equal(allowed.ok, true, "approved file and line must be suppressed");

    const shifted = JSON.parse(JSON.stringify(spoofed));
    shifted.fixtures[0].lines = [2];
    writeFileSync(allowlistPath, JSON.stringify(shifted, null, 2) + "\n");
    const denied = scanPublishSet({ files: ["known-proof.txt"], cwd: sandbox, allowlistPath });
    assert.equal(denied.ok, false, "a shifted line must fail closed");
    assert.deepEqual(denied.findings.map((finding) => finding.rule), ["anthropic-key-shape"]);
    assertNoKeyValue(JSON.stringify(denied));

    const wrongFile = scanPublishSet({ files: ["changed-proof.txt"], cwd: sandbox, allowlistPath });
    assert.equal(wrongFile.ok, false, "a different file must fail closed");
    restoreAllowlist();
  });

  check("K1.6 an expired fixture fails closed against an injected clock", () => {
    const expired = JSON.parse(JSON.stringify(allowlist));
    expired.fixtures[0].file = "known-proof.txt";
    expired.fixtures[0].lines = [1];
    expired.fixtures[0].expires = "2026-01-01T00:00:00.000Z";
    writeFileSync(allowlistPath, JSON.stringify(expired, null, 2) + "\n");
    const result = scanPublishSet({
      files: ["known-proof.txt"], cwd: sandbox, allowlistPath,
      nowMs: Date.parse("2026-11-19T00:00:00.000Z"),
    });
    assert.equal(result.ok, false);
    assert.equal(result.findings[0].rule, "anthropic-key-shape");

    const active = scanPublishSet({
      files: ["known-proof.txt"], cwd: sandbox, allowlistPath,
      nowMs: Date.parse("2025-12-01T00:00:00.000Z"),
    });
    assert.equal(active.ok, true, "the same entry suppresses before its expiry");
    restoreAllowlist();
  });

  check("K1.7 a malformed allowlist entry is an invalid finding", () => {
    writeFileSync(allowlistPath, JSON.stringify({ v: 1, fixtures: [{ id: "bad" }] }) + "\n");
    const result = scanPublishSet({ files: ["tmp-leak.txt"], cwd: sandbox, allowlistPath });
    assert.ok(result.findings.some((finding) => finding.rule === "invalid-allowlist" && finding.kind === "invalid"));
    assert.equal(result.ok, false);
    restoreAllowlist();
  });

  check("K1.8 a missing file and an oversized file are invalid, never a silent pass", () => {
    const missing = scanPublishSet({ files: ["does-not-exist.txt"], cwd: sandbox });
    assert.deepEqual(missing.findings.map((finding) => [finding.rule, finding.kind]), [["unreadable-file", "invalid"]]);
    writeFileSync(path.join(sandbox, "large.bin"), Buffer.alloc(5_000_001, 32));
    const large = scanPublishSet({ files: ["large.bin"], cwd: sandbox });
    assert.deepEqual(large.findings.map((finding) => [finding.rule, finding.kind]), [["SKIP-LARGE", "invalid"]]);
    const cli = gateCli(["large.bin"]);
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /^large\.bin:null SKIP-LARGE$/m);
  });

  check("K1.9 the reviewed s179 fixture is clean through the real allowlist", () => {
    const result = scanPublishSet({ files: [fixturePath], cwd: repo });
    assert.equal(result.ok, true, JSON.stringify(result.findings));
    assert.equal(result.scanned, 1);
  });

  check("K5.1 ignore rules cover agent dumps but not committed project knowledge", () => {
    const gitignore = path.join(sandbox, "test.gitignore");
    copyFileSync(path.join(repo, ".gitignore"), gitignore);
    const expectIgnored = [
      "PROGRESS.md",
      ".cursor/rules/workspace-state.mdc",
      "workspace/.id",
      "bridge/_cli_models.txt",
      "bridge/pi-stable-rules.md",
    ];
    for (const file of expectIgnored) {
      const result = spawnSync("git", ["check-ignore", "-q", "--no-index", file], {
        cwd: repo, encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: gitignore },
      });
      assert.equal(result.status, 0, `${file} should be ignored by the updated .gitignore`);
    }
    const knowledge = spawnSync("git", ["check-ignore", "-q", "--no-index", "docs/knowledge/VISION.md"], {
      cwd: repo, encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: gitignore },
    });
    assert.equal(knowledge.status, 1, "committed project knowledge must stay scannable");
  });
} finally {
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* Windows can hold a file briefly */ }
}

function pathToFileUrl(file) {
  return `file:///${file.replaceAll("\\", "/")}`;
}

console.log(`\n_proof_publish_gate: ${passed}/11 passed`);
