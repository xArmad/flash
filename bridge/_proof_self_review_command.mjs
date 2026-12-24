#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * `/self-review`: one review of finished work, sent by the user. It is text only,
 * so what can break is where it lands, who gets it, and the rules the trial of
 * 2026-12-24 (docs/CHANGES.md 266) showed it cannot do without.
 *
 *   R1  it lands at user level and in the workspace, and a second install changes nothing
 *   R2  the front matter is one Cursor loads, and the name is not Cursor's own `review`
 *   R3  the user's words outrank an old test; a sentence is not a protection
 *   R4  the answer starts with the limits that were removed or weakened
 *   R5  it works in any project: no Flash path, no folder of the owner's
 *   R10 what is noticed during the review counts too, the shortest way is the one tried,
 *       and a note about a fault is not a fix (a real try on 2026-12-24 missed all three)
 *   R9  it never relies on $ARGUMENTS, which Cursor leaves in the text as it is
 *   R6  this repo's copy is the text the installer writes
 *   R7  a new install and an update both install it
 *   R8  --remove deletes only the user-level copy
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installSelfReviewCommand, removeUserSelfReviewCommand } from "./_install_self_review_command.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try { fn(); pass += 1; console.log(`PASS ${name}`); } catch (e) { fail += 1; console.log(`FAIL ${name}: ${e.message}`); }
};

const box = fs.mkdtempSync(path.join(os.tmpdir(), "self-review-"));
const [home, root] = ["home", "root"].map((d) => path.join(box, d));
const file = (base) => path.join(base, ".cursor", "commands", "self-review.md");

check("R1 it lands in both places and a second install changes nothing", () => {
  assert.deepEqual(installSelfReviewCommand({ root, home }), { written: [file(home), file(root)], unchanged: [], skipped: [] });
  assert.deepEqual(installSelfReviewCommand({ root, home }), { written: [], unchanged: [file(home), file(root)], skipped: [] });
});
const text = fs.readFileSync(file(home), "utf8");
const flat = text.replace(/\s+/g, " ");

check("R2 the front matter is one Cursor loads, under a name of its own", () => {
  const fm = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] || "";
  for (const key of ["name: self-review", "description: ", "argument-hint: "]) assert.ok(fm.includes(key), `missing ${key}`);
});

check("R3 the user's words outrank an old test, and a sentence is not a protection", () => {
  assert.match(flat, /What the person asked for outranks an existing test/);
  assert.match(flat, /A sentence that asks or warns is not a protection/);
});

check("R10 a fault seen during the review is fixed, not excused or explained", () => {
  assert.match(flat, /and over everything you noticed while reviewing it/);
  assert.match(flat, /a longer way that works does not answer for it/);
  assert.match(flat, /A new instruction or note about a fault is not a fix/);
});

check("R4 the answer starts with the limits that were removed or weakened", () => {
  const answer = flat.slice(flat.indexOf("Your answer"));
  const at = ["Limits removed or weakened", "Fixed", "Tests changed", "Left"].map((s) => answer.indexOf(`**${s}`));
  assert.ok(at.every((n) => n > 0), at.join(","));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});

check("R5 it works in any project", () => {
  assert.doesNotMatch(text, /<flash>|FLASH_|reversecursor|Users\\|bridge\//);
  assert.doesNotMatch(text, /\\`/);
});

check("R9 it never relies on $ARGUMENTS, which Cursor does not fill in", () => {
  assert.ok(!text.includes("$ARGUMENTS"), "the agent would read the placeholder itself");
  assert.match(flat, /typed with this command/);
});

check("R6 this repo's copy is the text the installer writes", () => {
  const own = path.join(HERE, "..", ".cursor", "commands", "self-review.md");
  assert.equal(fs.readFileSync(own, "utf8").replace(/\r\n/g, "\n"), text);
});

check("R7 a new install and an update both install it", () => {
  for (const name of ["install.ps1", "flash-update.mjs"]) assert.ok(fs.readFileSync(path.join(HERE, name), "utf8").includes("_install_self_review_command.mjs"), `${name} never installs it`);
});

check("R8 --remove deletes only the user-level copy", () => {
  assert.deepEqual(removeUserSelfReviewCommand({ home }), { removed: file(home) });
  assert.deepEqual([fs.existsSync(file(home)), fs.existsSync(file(root))], [false, true]);
});

fs.rmSync(box, { recursive: true, force: true });
console.log(`self-review command: ${pass}/${pass + fail} passed`);
process.exitCode = fail ? 1 : 0;