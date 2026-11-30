/**
 * §72 2026-11-07 — Shared always-apply-skills loader.
 *
 * Owner, 2026-11-07:
 *   "Flash isn't just for Claude, it's for every system that we have in there.
 *    Flash should be modular where everything gets the benefits of everything
 *    we build… unless it's platform specific, there's no reason everything
 *    shouldn't get what we build into flash."
 *
 * Before §72 the always-skills block was defined inside `claude-desktop.mjs`
 * and only the Claude route (`apiRequestBody`) injected it. The owner asked
 * for every bridge-managed route (Claude AND the engine/DeepSeek on OpenCode Go) to
 * get the same benefit. Cursor-native routes (Grok, GPT models that go
 * straight from Cursor to the provider without hitting this proxy) are
 * genuinely out of scope — we never see those requests.
 *
 * This module is the single source of truth. `claude-desktop.mjs` and
 * `the old slot (removed)` both import `loadAlwaysApplyBlock()` and inject the same
 * byte-identical text. The old names re-exported from `claude-desktop.mjs`
 * (`loadAlwaysApplySkills`, `ALWAYS_APPLY_SKILLS`, `parseAlwaysSkillsMdc`,
 * `resolveAlwaysApplyList`) still work, so the §71 proof is unchanged.
 *
 * Source of truth for the list is the owner's always-on plugin mdc at
 * `~/.cursor/plugins/local/always-skills/rules/always-skills.mdc`. Parsing
 * accepts `- <name>` and `- <name>: <anything>` bullets. The hard-coded
 * `ALWAYS_APPLY_SKILLS` array is the fallback when the plugin file is
 * missing, empty, or malformed — never silently kills the block.
 *
 * Caches are process-lifetime. The owner already runs `flash.ps1
 * restart-slot` after editing a skill or the plugin list. Both routes share
 * this module, so the restart updates every route at once.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, sep as pathSep } from "node:path";

export const ALWAYS_APPLY_SKILLS = Object.freeze([
  "be-ambitious",
  "verification-before-completion",
  "prove-before-reporting",
  "insight-on-every-decision",
  "when-stuck",
  "inversion-exercise",
  "collision-zone-thinking",
  "scale-game",
  "simplification-cascades",
  "meta-pattern-recognition",
  "triz",
]);

export const ALWAYS_APPLY_OPENER = "<always_apply_skills>";
// §96 2026-11-11: the owner authorised trimming the block. The full 44,374
// chars (be-ambitious alone 13,557) rode in every Claude request, ~29% of a
// 152K-char turn; 4 KiB keeps each skill's frontmatter, trigger and core
// rules, and the block names the SKILL.md path for the rest. Both routes share
// the loader, so the §72 byte-identity contract still holds.
const ALWAYS_APPLY_PER_SKILL_CAP = 4 * 1024;
const ALWAYS_APPLY_PLUGIN_MDC = ["plugins", "local", "always-skills", "rules", "always-skills.mdc"];
const ALWAYS_APPLY_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function parseAlwaysSkillsMdc(overridePath) {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const mdcPath = overridePath || (home ? join(home, ".cursor", ...ALWAYS_APPLY_PLUGIN_MDC) : "");
  if (!mdcPath || !existsSync(mdcPath)) return [];
  let text = "";
  try { text = readFileSync(mdcPath, "utf8"); } catch { return []; }
  const names = [];
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const m = /^\s*-\s+([^\s:`]+)/.exec(rawLine);
    if (!m) continue;
    const name = m[1];
    if (!ALWAYS_APPLY_SKILL_NAME.test(name)) continue;
    if (name.includes("..") || name.includes(pathSep) || name.includes("/")) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

let alwaysApplyListCache;
export function resolveAlwaysApplyList() {
  if (alwaysApplyListCache !== undefined) return alwaysApplyListCache;
  const fromPlugin = parseAlwaysSkillsMdc();
  alwaysApplyListCache = fromPlugin.length ? Object.freeze(fromPlugin) : ALWAYS_APPLY_SKILLS;
  return alwaysApplyListCache;
}

let alwaysApplySkillsCache;
/**
 * Returns the fully-rendered `<always_apply_skills>…</always_apply_skills>`
 * block, or `null` when there is nothing to surface (no skills root, no
 * resolved names, or every named skill missing).
 *
 * `overrideRoot` / `overrideList` bypass the process-lifetime cache so proofs
 * can point at a sandbox home without poisoning subsequent production calls.
 */
export function loadAlwaysApplyBlock(overrideRoot, overrideList) {
  if (overrideRoot === undefined && overrideList === undefined && alwaysApplySkillsCache !== undefined) {
    return alwaysApplySkillsCache;
  }
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const root = overrideRoot || (home ? join(home, ".cursor", "skills") : "");
  const list = overrideList || resolveAlwaysApplyList();
  const commit = (value) => {
    if (overrideRoot === undefined && overrideList === undefined) alwaysApplySkillsCache = value;
    return value;
  };
  if (!root || !existsSync(root)) return commit(null);
  const sections = [];
  const skipped = [];
  for (const name of list) {
    if (typeof name !== "string" || !name || name.includes("..") || name.includes(pathSep)) {
      skipped.push(name);
      continue;
    }
    const skillPath = join(root, name, "SKILL.md");
    if (!existsSync(skillPath)) { skipped.push(name); continue; }
    let body = "";
    try { body = readFileSync(skillPath, "utf8"); } catch { skipped.push(name); continue; }
    if (!body.trim()) { skipped.push(name); continue; }
    const capped = body.length > ALWAYS_APPLY_PER_SKILL_CAP
      ? body.slice(0, ALWAYS_APPLY_PER_SKILL_CAP) + `\n…[truncated at ${ALWAYS_APPLY_PER_SKILL_CAP} bytes]`
      : body;
    sections.push(`<skill name="${name}" path="${skillPath}">\n${capped.trim()}\n</skill>`);
  }
  if (!sections.length) return commit(null);
  const header =
    `${ALWAYS_APPLY_OPENER}\n` +
    `The owner marks these skills always-on: they apply every turn, in every chat, not only when a task seems to call for them. ` +
    `The first 4 KiB of each SKILL.md is included below (frontmatter, trigger and core rules); Read the skill's path for the rest when its task comes up. ` +
    `Follow every skill's stated rules. On conflict, the later skill in this block wins.\n` +
    (skipped.length ? `[skipped: ${skipped.join(", ")}]\n` : "");
  return commit(`${header}\n${sections.join("\n\n")}\n</always_apply_skills>`);
}

// §73 2026-11-07 — One copy per payload, whichever hop injected it first.
// the engine puts the block in its first user message; the Claude egress
// (apiRequestBody) used to look only at system[] and added a second copy
// (~44 KB per Claude chat). Every hop now asks this one question about the
// WHOLE payload before injecting. The match is the opener plus the fixed
// header sentence at a line start, so a grep result or a chat message that
// merely quotes "<always_apply_skills>" does not count as a copy.
const ALWAYS_APPLY_HEADER_RE = /(^|\n)<always_apply_skills>\nThe owner marks these skills always-on/;
export function textHasAlwaysBlock(text) {
  return typeof text === "string" && text.length > 0 && ALWAYS_APPLY_HEADER_RE.test(text);
}

/**
 * True when an Anthropic-shaped body already carries the block in system[]
 * or in any user/assistant text block. tool_result blocks are skipped: their
 * text is file or command output, never an injected copy.
 */
export function bodyHasAlwaysBlock(system, messages) {
  const sys = Array.isArray(system) ? system : [system];
  for (const block of sys) {
    const text = typeof block === "string" ? block : block?.text;
    if (textHasAlwaysBlock(text)) return true;
  }
  for (const message of Array.isArray(messages) ? messages : []) {
    const content = message?.content;
    if (typeof content === "string") {
      if (textHasAlwaysBlock(content)) return true;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === "text" && textHasAlwaysBlock(block.text)) return true;
    }
  }
  return false;
}

// Legacy alias — the Claude route and the §71 proof import the old name.
export const loadAlwaysApplySkills = loadAlwaysApplyBlock;

// Test hook: drop the resolved-list and rendered-block caches so a proof can
// re-point USERPROFILE / write a new plugin mdc and see the effect without
// spawning a fresh process.
export function _resetAlwaysApplyCachesForTest() {
  alwaysApplyListCache = undefined;
  alwaysApplySkillsCache = undefined;
}
