/**
 * P3-K1 publish gate (contract: docs/knowledge/contracts/publish-gate.md, D8).
 *
 * One read-only decision on a candidate file set: known secret shapes, named
 * test fixtures, dump paths, and files that could not be scanned. Findings
 * carry a file, a line and a rule id, never the matched text, so the gate can
 * run with its output pasted anywhere.
 *
 * It never writes to disk and never touches git, the network or a process.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_SCAN_BYTES = 5_000_000;

/** Pattern rules from the contract, in report order. */
export const PATTERN_RULES = [
  { rule: "opencode-key-shape", regexes: [/oc_sk_[A-Za-z0-9_-]{16,}/, /oc[-_]?sk[-_][A-Za-z0-9_-]{16,}/] },
  { rule: "anthropic-key-shape", regexes: [/sk-ant-[A-Za-z0-9_-]{20,}/] },
  { rule: "openai-style-key", regexes: [/\bsk-[A-Za-z0-9]{32,}/] },
  { rule: "bearer-literal", regexes: [/Bearer\s+[A-Za-z0-9._-]{30,}/] },
  { rule: "sessionKey-value", regexes: [/sessionKey["'=:\s]+[A-Za-z0-9%._-]{30,}/] },
  { rule: "oauth-token-value", regexes: [/"(?:access|refresh)_token"\s*:\s*"[A-Za-z0-9._-]{20,}"/] },
  { rule: "google-api-key", regexes: [/AIza[0-9A-Za-z_-]{35}/] },
  { rule: "github-token", regexes: [/gh[pousr]_[A-Za-z0-9]{36,}/] },
  { rule: "private-key", regexes: [/-----BEGIN [A-Z ]*PRIVATE KEY-----/] },
];

// A masked tail (`oc_sk_…rl`) is how the owner and the docs name a key without
// publishing it: it is not secret, and it clears the opencode rules on its line.
const MASKED_TAIL = /oc_sk_[A-Za-z0-9_-]{0,3}(?:\.{2,}|…)[A-Za-z0-9]{1,4}\b/;
const MASKED_SUPPRESSES = new Set(["opencode-key-shape"]);

/** Path rules from the contract. A file matching any one is a `path` finding. */
export const DENY_PATHS = [
  { rule: "dump-path", test: (p) => basename(p) === "PROGRESS.md" },
  { rule: "dump-path", test: (p) => /_answer/i.test(basename(p)) },
  { rule: "dump-path", test: (p) => basename(p) === "_cli_models.txt" },
  { rule: "dump-path", test: (p) => basename(p) === "pi-stable-rules.md" },
  { rule: "dump-path", test: (p) => p === "workspace" || p.startsWith("workspace/") },
  { rule: "dump-path", test: (p) => p === ".cursor/rules/workspace-state.mdc" },
  { rule: "dump-path", test: (p) => p === "docs/source-chats" || p.startsWith("docs/source-chats/") },
  { rule: "dump-path", test: (p) => p === "bridge/pi-sessions" || p.startsWith("bridge/pi-sessions/") },
  { rule: "dump-path", test: (p) => p === "bridge/go-accounts" || p.startsWith("bridge/go-accounts/") },
  { rule: "dump-path", test: (p) => /^bridge\/[^/]+\.log$/.test(p) },
  { rule: "dump-path", test: (p) => p === "bridge/transcript-watcher-state.json" },
];

/**
 * The one profile that may deliberately publish the owner's private
 * diagnostics. It is a declaration, never a default, and covers exactly the
 * paths the gate denies.
 */
export const OWNER_PRIVATE_PROFILE = "owner-private-diagnostics-v1";

const DEFAULT_ALLOWLIST = path.join(here, "_publish_fixture_allowlist.json");

function basename(p) {
  const cut = p.lastIndexOf("/");
  return cut === -1 ? p : p.slice(cut + 1);
}

function normalize(file) {
  return String(file).replaceAll("\\", "/").replace(/^\.\//, "");
}

function parseExpiry(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NaN : parsed;
}

/**
 * Load and validate the fixture allowlist. A missing file, bad JSON or a
 * malformed entry is an `invalid-allowlist` finding: the gate fails closed.
 */
export function loadAllowlist(allowlistPath, cwd) {
  const file = allowlistPath
    ? (path.isAbsolute(allowlistPath) ? allowlistPath : path.join(cwd || process.cwd(), allowlistPath))
    : DEFAULT_ALLOWLIST;
  const shown = cwd ? path.relative(cwd, file).replaceAll("\\", "/") || normalize(file) : normalize(file);
  const invalid = { file: shown, line: null, rule: "invalid-allowlist", kind: "invalid" };
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { entries: [], findings: [invalid] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: [], findings: [invalid] };
  }
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.fixtures)) {
    return { entries: [], findings: [invalid] };
  }
  const entries = [];
  const findings = [];
  for (const entry of parsed.fixtures) {
    const complete = entry && typeof entry.id === "string" && entry.id.trim() &&
      typeof entry.file === "string" && entry.file.trim() &&
      Array.isArray(entry.lines) && entry.lines.length > 0 &&
      entry.lines.every((line) => Number.isInteger(line) && line > 0) &&
      typeof entry.reason === "string" && entry.reason.trim() &&
      typeof entry.added_by === "string" && entry.added_by.trim() &&
      (entry.expires === null || entry.expires === undefined ||
        typeof entry.expires === "string" || typeof entry.expires === "number");
    if (!complete) {
      findings.push(invalid);
      continue;
    }
    const expiresMs = parseExpiry(entry.expires);
    if (Number.isNaN(expiresMs)) {
      findings.push(invalid);
      continue;
    }
    entries.push({
      id: entry.id,
      file: normalize(entry.file),
      lines: new Set(entry.lines),
      expiresMs,
    });
  }
  return { entries, findings };
}

/**
 * True when a finding at (file, line) is covered by a complete, unexpired
 * fixture entry. An entry without a parseable expiry never suppresses.
 */
export function fixtureVerdict(entries, file, line, nowMs) {
  const target = normalize(file);
  for (const entry of entries) {
    if (entry.file !== target) continue;
    if (!entry.lines.has(line)) continue;
    if (entry.expiresMs === null) return true;
    if (nowMs < entry.expiresMs) return true;
  }
  return false;
}

function denied(file) {
  return DENY_PATHS.some((rule) => rule.test(file));
}

/**
 * Scan a candidate publish set. Pure: the same files, sandbox and clock give
 * the same findings in the same order.
 *
 * @param {{files: string[], cwd?: string, nowMs?: number,
 *          allowlistPath?: string, publishProfile?: string}} input
 */
export function scanPublishSet(input) {
  const files = Array.isArray(input?.files) ? input.files : [];
  const cwd = input?.cwd || process.cwd();
  const nowMs = Number.isFinite(input?.nowMs) ? input.nowMs : Date.now();
  const profile = input?.publishProfile;
  const allow = loadAllowlist(input?.allowlistPath, cwd);
  const findings = [...allow.findings];

  for (const given of files) {
    const file = normalize(given);
    if (!(profile === OWNER_PRIVATE_PROFILE && denied(file))) {
      if (denied(file)) {
        findings.push({ file, line: null, rule: "dump-path", kind: "path" });
      }
    }

    const absolute = path.isAbsolute(file) ? file : path.join(cwd, file);
    let size;
    try {
      const stat = statSync(absolute);
      if (!stat.isFile()) throw new Error("not a regular file");
      size = stat.size;
    } catch {
      findings.push({ file, line: null, rule: "unreadable-file", kind: "invalid" });
      continue;
    }
    if (size > MAX_SCAN_BYTES) {
      findings.push({ file, line: null, rule: "SKIP-LARGE", kind: "invalid" });
      continue;
    }
    let text;
    try {
      text = readFileSync(absolute, "utf8");
    } catch {
      findings.push({ file, line: null, rule: "unreadable-file", kind: "invalid" });
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const lineNumber = index + 1;
      const masked = MASKED_TAIL.test(line);
      for (const pattern of PATTERN_RULES) {
        if (masked && MASKED_SUPPRESSES.has(pattern.rule)) continue;
        if (!pattern.regexes.some((regex) => regex.test(line))) continue;
        if (fixtureVerdict(allow.entries, file, lineNumber, nowMs)) continue;
        findings.push({ file, line: lineNumber, rule: pattern.rule, kind: "secret" });
      }
    }
  }

  return { ok: findings.length === 0, scanned: files.length, findings };
}

/**
 * Parse `git add -A --dry-run` output. Only additions are candidates; git's
 * own quoting (including C-quoted non-ASCII paths) is removed.
 */
export function parseDryRun(text) {
  const files = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /^add\s+(?:'(.+)'|"(.+)")$/.exec(line.trim());
    if (match) files.push(match[1] ?? match[2]);
  }
  return files;
}

function formatFinding(finding) {
  return `${finding.file}:${finding.line === null ? "null" : finding.line} ${finding.rule}`;
}

/** CLI: `git add -A --dry-run` on stdin, or `--list <paths>`. */
export function main(argv, stdinText) {
  const args = argv.slice(2);
  const listIndex = args.indexOf("--list");
  const files = listIndex === -1 ? parseDryRun(stdinText) : args.slice(listIndex + 1);
  const result = scanPublishSet({ files, cwd: process.cwd() });
  for (const finding of result.findings) console.log(formatFinding(finding));
  console.log(`scanned=${result.scanned} hits=${result.findings.length}`);
  return result.ok ? 0 : 1;
}

const invokedDirectly = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  let stdinText = "";
  if (!process.stdin.isTTY) {
    try {
      stdinText = readFileSync(0, "utf8");
    } catch {
      stdinText = "";
    }
  }
  process.exit(main(process.argv, stdinText));
}
