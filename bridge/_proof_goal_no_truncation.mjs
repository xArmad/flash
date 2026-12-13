#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The live failure this pins: a 7,781-character master prompt was stored as exactly
 * 4,000 characters - cut mid-sentence - because `startGoal` and the CLI both sliced to
 * `MAX_CONDITION`. The judge then measured the owner against an objective they never
 * wrote.
 *
 * The owner's requirement is absolute: NO truncation, at any size. So this proves:
 *
 *   T1  a multi-thousand-character goal arrives byte-identical through argv
 *   T2  an amendment of the same size also survives whole
 *   T3  anything larger than the store's ceiling is REFUSED with the numbers (never
 *       silently shortened)
 *   T4  a goal too large for a command line arrives whole through --file
 *   T5  apostrophes, quotes, newlines and emoji survive intact
 *
 * T4 is the one that makes "any size" real: Windows caps a command line near 32,767
 * characters, so a file (or stdin) is the only honest carrier for a huge goal.
 *
 * Usage: node bridge/_proof_goal_no_truncation.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "goal.mjs");
const box = fs.mkdtempSync(path.join(os.tmpdir(), "no-trunc-"));
const env = { ...process.env, FLASH_GOAL_DIR: path.join(box, "goals"), FLASH_GOAL_CHECKS_DIR: path.join(box, "checks"), FLASH_GOAL_ROOT: box };

let pass = 0;
let fail = 0;
const checkAsync = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

/** Run the real CLI; returns stdout, stderr, status. */
function cli(args, stdin = null) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { err += d; });
    if (stdin !== null) c.stdin.end(stdin); else c.stdin.end();
    c.on("exit", (code) => resolve({ status: code, stdout: out, stderr: err }));
  });
}

const stored = (chat) => {
  const f = path.join(box, "goals", `${chat}.json`);
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, "utf8"));
};

/** A realistic brief: numbered rules, apostrophes, quotes, newlines, emoji. */
function brief(lines) {
  const out = [];
  for (let i = 1; i <= lines; i += 1) {
    out.push(`${i}. The owner's rule ${i}: "exact behaviour" must hold - don't skip it. Verify with a real command ✅ and paste the output.`);
  }
  return out.join("\n");
}

const MEDIUM = brief(60);      // ~7.8k chars - the live size that was cut
const HUGE = brief(2200);      // ~285k chars - genuinely above the 200k store ceiling

await checkAsync("T1 a multi-thousand-character goal arrives byte-identical through argv", async () => {
  const r = await cli(["set-any", "argv-chat", MEDIUM]);
  assert.equal(r.status, 0, `the CLI refused: ${r.stdout.slice(0, 200)}`);
  const g = stored("argv-chat");
  assert.ok(g, "no goal was written");
  assert.equal(g.condition.length, MEDIUM.length, `stored ${g.condition.length} of ${MEDIUM.length} chars`);
  assert.equal(g.condition, MEDIUM, "the stored goal differs from the source");
});

await checkAsync("T2 an amendment of the same size survives whole", async () => {
  const r = await cli(["amend", "argv-chat", MEDIUM]);
  assert.equal(r.status, 0, `the CLI refused the amendment: ${r.stdout.slice(0, 200)}`);
  const g = stored("argv-chat");
  const last = g.amendments.at(-1);
  assert.equal(last.text.length, MEDIUM.length, `amendment stored ${last.text.length} of ${MEDIUM.length}`);
  assert.equal(last.text, MEDIUM, "the stored amendment differs from the source");
});

await checkAsync("T3 an over-large goal is REFUSED with the numbers, never shortened", async () => {
  // A goal this large cannot even be spawned through argv on Windows (the OS refuses
  // the command line outright - ENAMETOOLONG), which is exactly why `--file` exists.
  // So the refusal is exercised through the file path, where the size is reachable.
  const file = path.join(box, "huge.md");
  fs.writeFileSync(file, HUGE, "utf8");
  const r = await cli(["set-any", "huge-chat", "--file", file]);
  assert.notEqual(r.status, 0, "an over-large goal was accepted");
  assert.equal(stored("huge-chat"), null, "a shortened goal was written anyway");
  const said = `${r.stdout}${r.stderr}`;
  assert.match(said, /characters/, `the refusal does not state the size: ${said.slice(0, 200)}`);
  assert.match(said, /[Nn]othing was saved/, `the refusal does not say nothing was saved: ${said.slice(0, 200)}`);
});

await checkAsync("T4 a goal too large for a command line arrives whole through --file", async () => {
  // Well above the Windows command-line ceiling, so only a file can carry it.
  const body = brief(1400);
  const file = path.join(box, "brief.md");
  fs.writeFileSync(file, body, "utf8");
  assert.ok(body.length > 32000, `fixture too small to prove the point: ${body.length}`);
  // T4a: above the command-line ceiling but under the store cap -> stored whole.
  const under = body.slice(0, Math.min(body.length, 150000));
  fs.writeFileSync(file, under, "utf8");
  const r = await cli(["set-any", "file-chat", "--file", file]);
  assert.equal(r.status, 0, `--file failed: ${r.stdout.slice(0, 240)}`);
  const g = stored("file-chat");
  assert.ok(g, "no goal was written from the file");
  assert.equal(g.condition.length, under.length, `stored ${g.condition.length} of ${under.length} chars`);
  assert.equal(g.condition, under, "the file-backed goal differs from the source");
});

await checkAsync("T5 apostrophes, quotes, newlines and emoji survive intact", async () => {
  // T1 already compares byte-for-byte on text containing all of these; assert the
  // specific characters are present, so a lossy transform cannot pass by accident.
  const g = stored("argv-chat");
  assert.match(g.condition, /owner's rule/, "an apostrophe was mangled");
  assert.match(g.condition, /"exact behaviour"/, "double quotes were mangled");
  assert.match(g.condition, /\n2\. /, "newlines were lost");
  assert.match(g.condition, /✅/, "an emoji was lost");
});

setTimeout(() => {
  fs.rmSync(box, { recursive: true, force: true });
  console.log(`goal no-truncation: ${pass}/${pass + fail} passed`);
  process.exit(fail ? 1 : 0);
}, 300);

