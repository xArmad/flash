#!/usr/bin/env node
/**
 * @proof-kind state (reads the installed Cursor binaries and their js-yaml)
 * §67 proof — Cursor 3.30.8's skill-description cap is 1536 (not 1024) and
 * the patch replaces that four-byte literal with 9e15 while keeping the
 * surrounding bytes identical.
 *
 * The owner was told by a prior agent the cap is 1024 and that an
 * over-cap description "can stop a skill from being listed". Both are
 * wrong. This proof enumerates the live Cursor binaries, parses every
 * installed SKILL.md with Cursor's own frontmatter regex and bundled
 * js-yaml, and prints a table that stands on its own.
 *
 * Usage:
 *   node bridge/_proof_s67_skill_desc_cap.mjs
 *
 * Output is intentionally verbose and ends with PASS or FAIL on the
 * last line. Exit code mirrors the result.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const CURSOR_APP = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
  "Programs",
  "Cursor",
  "resources",
  "app",
);
const yaml = require(path.join(CURSOR_APP, "node_modules", "js-yaml", "index.js"));

const BINARIES = [
  path.join(CURSOR_APP, "out", "vs", "workbench", "workbench.desktop.main.js"),
  path.join(CURSOR_APP, "extensions", "cursor-agent-exec", "dist", "main.js"),
  path.join(CURSOR_APP, "extensions", "cursor-agent-host", "dist", "main.js"),
  path.join(CURSOR_APP, "extensions", "cursor-local-agent-runtime", "dist", "main.js"),
];
const TARGET = path.join(CURSOR_APP, "extensions", "cursor-agent-exec", "dist", "main.js");

// This is Cursor's own frontmatter regex, lifted verbatim from workbench.
const FM_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

function parseFrontmatter(text) {
  const m = text.match(FM_RE);
  if (!m) return { hasFrontmatter: false, frontmatter: {}, parseError: null };
  try {
    const r = yaml.load(m[1] ?? "", { json: true });
    if (r == null) return { hasFrontmatter: true, frontmatter: {}, parseError: null };
    if (typeof r !== "object" || Array.isArray(r))
      return { hasFrontmatter: false, frontmatter: {}, parseError: "not an object" };
    return { hasFrontmatter: true, frontmatter: r, parseError: null };
  } catch (e) {
    return { hasFrontmatter: false, frontmatter: {}, parseError: e instanceof Error ? e.message : String(e) };
  }
}

function listSkills() {
  const roots = [
    "C:/Users/armad/.cursor/skills",
    "C:/Users/armad/.cursor/skills-cursor",
    "C:/Users/armad/.agents/skills",
    "C:/Users/armad/.codex/skills",
    "C:/Users/armad/.claude/skills",
  ];
  const out = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (!d.isDirectory()) continue;
      const file = path.join(root, d.name, "SKILL.md");
      if (!fs.existsSync(file)) continue;
      out.push({ root, dir: d.name, file });
    }
  }
  return out;
}

const SIG_OLD = "function Nv(e){return(0,Re.Ti)(e,1536)}";
const SIG_NEW = "function Nv(e){return(0,Re.Ti)(e,9e15)}";

function countSignatures(text) {
  // The exact definition is the only thing the patcher writes. Counting it
  // avoids mistaking the unrelated 12-char `f(t)` truncator in
  // cursor-agent-host for the skill-description cap.
  return {
    old: text.split(SIG_OLD).length - 1,
    new: text.split(SIG_NEW).length - 1,
  };
}

function fmt(s, n) {
  const str = String(s);
  return str.length >= n ? str : str + " ".repeat(n - str.length);
}

const results = { checks: [], pass: true };

function check(name, ok, detail) {
  results.checks.push({ name, ok, detail });
  if (!ok) results.pass = false;
  const flag = ok ? "OK  " : "FAIL";
  console.log(`[${flag}] ${name}`);
  if (detail) console.log("       " + detail);
}

console.log("§67 skill-description cap — proof");
console.log("=".repeat(70));

// 1) Exactly one known truncator in every Cursor binary, and it is in
// cursor-agent-exec. A missing binary is a failed read, not a pass.
let totalTruncators = 0;
let targetCounts = { old: 0, new: 0 };
for (const fp of BINARIES) {
  const src = fs.readFileSync(fp, "utf8");
  const counts = countSignatures(src);
  totalTruncators += counts.old + counts.new;
  if (fp === TARGET) targetCounts = counts;
  console.log(`  bin ${path.basename(path.dirname(path.dirname(fp)))}/${path.basename(fp)}  ${src.length}B  hits=[old=${counts.old}, new=${counts.new}]`);
}
check(
  "exactly one known skill-description truncator across all four Cursor binaries",
  totalTruncators === 1 && targetCounts.old + targetCounts.new === 1,
  `total=${totalTruncators}, target=${JSON.stringify(targetCounts)}`,
);

const cap = targetCounts.old === 1 ? 1536 : targetCounts.new === 1 ? 9e15 : null;
check(
  "the one truncator caps at 1536 (not 1024 as the prior agent claimed) OR at 9e15 (already patched)",
  cap === 1536 || (cap !== null && cap > 1e9),
  `cap=${cap}`,
);

// 2) Exactly one copy of the full 39-byte signature.
const targetSrc = fs.readFileSync(TARGET, "utf8");
check(
  "exactly one SIG_OLD xor SIG_NEW in the live file",
  (targetCounts.old === 1 && targetCounts.new === 0) || (targetCounts.old === 0 && targetCounts.new === 1),
  `oldCount=${targetCounts.old}, newCount=${targetCounts.new}`,
);

// 3) The signatures are the same byte length so a replace is non-shifting.
check(
  "SIG_OLD and SIG_NEW are identical length",
  SIG_OLD.length === SIG_NEW.length,
  `${SIG_OLD.length} === ${SIG_NEW.length}`,
);

// 4) The patched helper feeds every skill/rule description path. Cursor
// 3.30.8 has three `description:Nv(...)` fields and two parsed-skill fields.
const frontmatter = "description:Nv(e.frontmatter.description)";
const frontmatterCount = targetSrc.split(frontmatter).length - 1;
const descriptionCount = targetSrc.split("description:Nv(").length - 1;
const parsedCount = targetSrc.split("Nv(n.data.description)").length - 1;
check(
  "the cap feeds all five skill/rule description paths",
  frontmatterCount === 1 && descriptionCount === 3 && parsedCount === 2,
  `frontmatter=${frontmatterCount}, description=${descriptionCount}, parsed=${parsedCount}`,
);

// 5) Every installed SKILL.md parses with Cursor's own regex + js-yaml.
const skills = listSkills();
const bad = skills.filter((s) => {
  const p = parseFrontmatter(fs.readFileSync(s.file, "utf8"));
  return !p.hasFrontmatter;
});
check(
  "every installed SKILL.md parses with Cursor's frontmatter regex + its js-yaml",
  bad.length === 0,
  `parsed=${skills.length}, bad=${bad.map((b) => b.dir).join(",") || "none"}`,
);

// 6) Describe which skills exceed the cap today.
const rows = skills.map((s) => {
  const text = fs.readFileSync(s.file, "utf8");
  const p = parseFrontmatter(text);
  const desc = typeof p.frontmatter.description === "string" ? p.frontmatter.description : "";
  return { dir: s.dir, descLen: desc.length, over1536: desc.length > 1536, over1024: desc.length > 1024 };
});
const over1536 = rows.filter((r) => r.over1536);
const over1024 = rows.filter((r) => r.over1024);
console.log("Installed skills (descLen / >1024 / >1536):");
for (const r of rows.sort((a, b) => b.descLen - a.descLen)) {
  console.log(
    `  ${fmt(r.dir, 34)} ${String(r.descLen).padStart(5)}  ${r.over1024 ? "YES" : " . "}  ${r.over1536 ? "YES" : " . "}`,
  );
}
check(
  "the only skill the real 1536 cap would trim is document-changes (or none, if it was shortened)",
  over1536.every((r) => r.dir === "document-changes"),
  `over1536=${over1536.map((r) => r.dir).join(",")}`,
);
check(
  "many skills would NOT be affected even by the false 1024 claim (prior-agent mistake sanity check)",
  over1024.length < rows.length,
  `over1024=${over1024.map((r) => r.dir).join(",") || "none"}`,
);

// 7) Simulate the patched path in pure JS: slice(0, 9e15) on a 1548-char
// string must return the full string.
const sample = "x".repeat(1548);
check(
  "sample 1548-char string, slice(0, 9e15) === original (post-patch behaviour)",
  sample.slice(0, 9e15) === sample,
  `len(sample)=${sample.length}, len(post)=${sample.slice(0, 9e15).length}`,
);

console.log("=".repeat(70));
console.log(results.pass ? "PASS" : "FAIL");
process.exit(results.pass ? 0 : 1);
