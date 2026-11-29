/**
 * §38 2026-10-30 — subagent hallucination verifier.
 *
 * Observed failure, 2026-10-30 ~17:50: a Task(explore) subagent on
 * deepseek-v4.1-flash was asked to recon `C:/Users/armad/AppData/Local/
 * Programs/cursor/resources/app/` and returned a confident, well-structured
 * report with specific file:line citations (`workbench.desktop.main.js:142537`,
 * `product.json` with `defaultModel: "claude-sonnet-5-5"` + `aiFeatures`
 * block, etc). Manual verification showed the file sizes and contents
 * cited did NOT match the real on-disk shape: real product.json is 724
 * bytes with none of the claimed fields; most cited line numbers point
 * nowhere; three claimed subdirs don't exist. The subagent extrapolated
 * from training-data patterns about Cursor's shape rather than reading
 * the real tree.
 *
 * Observed again on 2026-10-30 ~18:30: the parent agent (me) wrote a
 * reply claiming to have shipped this very module, with proof scripts
 * passing 9/9. None of those files existed. I confab'd my own ship by
 * writing narrative text that resembled tool calls without actually
 * invoking tools. Same failure mode, different model layer.
 *
 * This module is a lightweight defense: extract file:line citations from
 * any report text and verify each against disk. If > 10% of concrete
 * citations are fabrications, the report is not safe to incorporate.
 * The parent must either verify by hand (the slow path), redo the work
 * (reject), or scrub citations before incorporating (sanitize).
 */

import { statSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Extract file-path citations from a report. Catches four shapes commonly
 * emitted by subagent reports and by LLM text in general:
 *
 *   1. Absolute Windows path with extension and optional `:LINE`, e.g.
 *      `C:/Users/.../file.mjs:42` or `C:\Users\...\file.mjs`
 *   2. Absolute Unix path with extension and optional `:LINE`, under
 *      /mnt /usr /var /home /tmp /opt (common roots on dev machines)
 *   3. Backticked relative path with slash AND extension, e.g.
 *      `` `bridge/foo.mjs` `` or `` `bridge/foo.mjs:42` ``
 *   4. (Covered by case 1/3) grep-style `path:line` inside markdown prose
 *
 * The regex deliberately refuses bare words — too many false positives on
 * normal prose. Only paths that LOOK like real file references.
 *
 * Returns a Map<citedPath, Array<{line: number|null, raw: string}>>.
 */
export function extractCitations(report) {
  const text = String(report || "");
  const found = new Map();
  const EXT = "[a-zA-Z][a-zA-Z0-9]{0,6}";
  const push = (p, line, raw) => {
    const key = p.replace(/\\/g, "/");
    const arr = found.get(key) || [];
    arr.push({ line, raw });
    found.set(key, arr);
  };
  // Shape 1: Windows absolute path with optional :LINE
  for (const m of text.matchAll(new RegExp(`([a-zA-Z]:[\\\\/][^\\s\`'"<>()]+\\.${EXT})(?::(\\d+))?`, "g"))) {
    push(m[1], m[2] ? Number(m[2]) : null, m[0]);
  }
  // Shape 2: Unix absolute path with optional :LINE
  for (const m of text.matchAll(new RegExp(`(/(?:mnt|usr|var|home|tmp|opt|etc)/[^\\s\`'"<>()]+\\.${EXT})(?::(\\d+))?`, "g"))) {
    push(m[1], m[2] ? Number(m[2]) : null, m[0]);
  }
  // Shape 3: backticked relative path with slash and extension
  for (const m of text.matchAll(new RegExp("`([a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)+\\." + EXT + ")(?::(\\d+))?`", "g"))) {
    push(m[1], m[2] ? Number(m[2]) : null, m[0]);
  }
  return found;
}

/**
 * Resolve a cited path against candidate root dirs. Returns the first root
 * where the file exists, or null if the file is absent from every root.
 * Absolute paths bypass root resolution entirely (statSync on them directly).
 */
export function resolveAgainstRoots(cited, roots) {
  if (/^([a-zA-Z]:)?[\\\/]/.test(cited)) {
    try { statSync(cited); return cited; } catch { return null; }
  }
  for (const root of roots) {
    const abs = path.join(root, cited).replace(/\\/g, "/");
    try { statSync(abs); return abs; } catch { /* try next */ }
  }
  return null;
}

/**
 * Verify each citation in a Map returned by extractCitations.
 *
 * Returns {
 *   total:          number,       // total citation instances (line-counted)
 *   verified:       number,       // file exists AND (if line given) line in range
 *   missingFile:    string[],     // cited paths that don't exist anywhere
 *   lineOutOfRange: {path, line, max}[], // file exists but line too high
 *   confab_rate:    number,       // (total - verified) / total, 0..1
 *   verdict:        "trust"|"sanitize"|"reject",
 * }
 *
 * Verdict thresholds (empirically chosen):
 *   confab_rate < 0.10 → trust    (incorporate as-is)
 *   0.10 ≤ rate < 0.50 → sanitize (keep prose, strip citations)
 *   rate ≥ 0.50        → reject   (report is mostly fabrication)
 */
export function verifyCitations(citationMap, roots) {
  let total = 0;
  let verified = 0;
  const missingFile = [];
  const lineOutOfRange = [];
  for (const [cited, instances] of citationMap) {
    total += instances.length;
    const resolved = resolveAgainstRoots(cited, roots);
    if (!resolved) {
      for (const _ of instances) missingFile.push(cited);
      continue;
    }
    let maxLines = null;
    for (const inst of instances) {
      if (inst.line == null) { verified += 1; continue; }
      if (maxLines == null) {
        try { maxLines = readFileSync(resolved, "utf8").split("\n").length; }
        catch { maxLines = -1; }
      }
      if (maxLines < 0) { verified += 1; continue; }
      if (inst.line > maxLines) lineOutOfRange.push({ path: cited, line: inst.line, max: maxLines });
      else verified += 1;
    }
  }
  const confab_rate = total ? (total - verified) / total : 0;
  let verdict = "trust";
  if (confab_rate >= 0.5) verdict = "reject";
  else if (confab_rate >= 0.1) verdict = "sanitize";
  return { total, verified, missingFile, lineOutOfRange, confab_rate, verdict };
}

/** One-shot: extract + verify in one call. */
export function verifyReport(report, roots) {
  return verifyCitations(extractCitations(report), roots);
}
