#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * The public one-liner is `irm …/install.ps1 | iex`. `irm` reads a GitHub
 * release asset (application/octet-stream) as Latin-1, so a UTF-8 byte-order
 * mark becomes the three characters "ï»¿" glued to the first token, and `iex`
 * fails on line 1: "The term 'ï»¿#' is not recognized" (the Clean install job,
 * runs 49321879295, 49343923432, 49387205037). The installer must start with
 * plain ASCII and contain nothing a Latin-1 read would change outside comments.
 *
 *   I1  install.ps1 has no byte-order mark
 *   I2  every non-ASCII character in it sits inside a comment
 *
 * Usage: node bridge/_proof_install_one_liner.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const raw = fs.readFileSync(path.join(HERE, "install.ps1"));
let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

check("I1 install.ps1 has no byte-order mark", () => {
  assert.notDeepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 BOM: `irm | iex` reads it as 'ï»¿' and fails on line 1");
  assert.notDeepEqual([...raw.subarray(0, 2)], [0xff, 0xfe], "UTF-16 BOM");
  assert.equal(raw[0], 0x23, "the first byte must be '#'");
});

check("I2 every non-ASCII character sits inside a comment", () => {
  const lines = raw.toString("utf8").split(/\r?\n/);
  const bad = [];
  lines.forEach((line, i) => {
    const at = line.search(/[^\x00-\x7F]/);
    if (at < 0) return;
    const hash = line.indexOf("#");
    if (hash < 0 || hash > at) bad.push(`line ${i + 1}: ${line.trim().slice(0, 60)}`);
  });
  assert.deepEqual(bad, [], "a Latin-1 read changes these outside a comment");
});

console.log(`install one-liner: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;
