/**
 * §27 proof — E2 surface `~/.claude/skills/` to the Claude session.
 *
 * Build a tempdir that looks like `~/.claude/skills/`, point the scanner
 * at it via `loadClaudeCodeSkills(overrideRoot)`, and confirm:
 *   1. The returned block is wrapped in `<claude_code_skills>…</claude_code_skills>`.
 *   2. Each skill's path + description is on its own `- ` line.
 *   3. `apiRequestBody` appends the block into `body.system` when
 *      called with a request whose system does not already include it.
 *   4. A missing root returns null (graceful no-op).
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Build `<tmp>/.claude/skills/...` so the scanner's default
// `USERPROFILE/.claude/skills` path hits it when we point USERPROFILE at tmp.
const tmp = mkdtempSync(path.join(tmpdir(), "e2skills-"));
const skillsRoot = path.join(tmp, ".claude", "skills");
mkdirSync(path.join(skillsRoot, "alpha"), { recursive: true });
mkdirSync(path.join(skillsRoot, "beta"), { recursive: true });
mkdirSync(path.join(skillsRoot, "no-skill-md"), { recursive: true });
writeFileSync(
  path.join(skillsRoot, "alpha", "SKILL.md"),
  "---\nname: alpha\ndescription: >-\n  First skill, speaks about files and does things across\n  two lines.\n---\n\nBody.\n",
);
writeFileSync(
  path.join(skillsRoot, "beta", "SKILL.md"),
  "---\nname: beta\ndescription: Second skill, inline string.\n---\n\nBody.\n",
);

const mod = await import("./claude-desktop.mjs");

let pass = 0;
let fail = 0;
function check(label, cond, extra) {
  cond ? pass++ : fail++;
  process.stdout.write(`${cond ? "pass" : "FAIL"}  ${label}${extra ? ` — ${extra}` : ""}\n`);
}

const block = mod.loadClaudeCodeSkills(skillsRoot);
check("scanner returns a non-null block when the root exists", typeof block === "string" && block.length > 0);
check("block is wrapped in <claude_code_skills>", /^<claude_code_skills>\n/.test(block) && /\n<\/claude_code_skills>$/.test(block));
check("alpha skill appears with multi-line description collapsed", /alpha[\\\/]SKILL\.md: First skill, speaks about files and does things across two lines\./.test(block));
check("beta skill appears with inline description", /beta[\\\/]SKILL\.md: Second skill, inline string\./.test(block));
check("directory without SKILL.md is skipped", !/no-skill-md/.test(block));

// Missing root → null.
const miss = mod.loadClaudeCodeSkills(path.join(tmp, "does-not-exist"));
check("missing root returns null (graceful)", miss === null);

// apiRequestBody inlines the cached scan result. Set env so the cache
// picks up our tempdir on next miss. (The cache is populated when
// loadClaudeCodeSkills is called with no args; we've only called it with
// overrideRoot, so the cache is still unset. To test the apiRequestBody
// path, we re-point USERPROFILE and clear the module cache.)
process.env.USERPROFILE = tmp;
// Re-import with a cache-buster so the module runs its top-level again
// and the fresh USERPROFILE sticks.
const freshMod = await import(`./claude-desktop.mjs?v=${Date.now()}`);
const body = freshMod.apiRequestBody({
  model: "claude-opus-4-7",
  messages: [{ role: "user", content: "hi" }],
  system: "existing system text",
});
const sysTexts = body.system.map((b) => b.text || "");
check(
  "apiRequestBody appends the <claude_code_skills> block when USERPROFILE points at a dir with SKILL.md",
  sysTexts.some((t) => t.startsWith("<claude_code_skills>") && /alpha|beta/.test(t)),
);
check(
  "apiRequestBody does not duplicate the block on a re-pass",
  (() => {
    const body2 = freshMod.apiRequestBody({
      model: "claude-opus-4-7",
      messages: [{ role: "user", content: "hi" }],
      system: body.system,
    });
    const count = body2.system.filter((b) => String(b.text || "").startsWith("<claude_code_skills>")).length;
    return count === 1;
  })(),
);

rmSync(tmp, { recursive: true, force: true });
process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
