/**
 * §78 2026-11-08 — the bad-outcome census: what the logs say went wrong, per
 * local calendar day, in the classes the lifecycle matrix has a row for.
 *
 * Owner: "a census script over flash-slot.log + claude-wire.log +
 * context-pipeline.log counting bad outcomes per day, the number in the pill".
 * The judge for the matrix is this count: zero over seven days of real use, or
 * each non-zero class has a matrix row that reproduces it.
 *
 * Pure parsing lives here so a proof can feed it text; `_audit_outcomes.mjs`
 * reads the real files, prints the table and writes `outcomes-today.json`,
 * which `/control` serves and the Flash pill shows.
 *
 * A class is one regular expression over one source. `flat-replay` is the one
 * derived count: a memory wipe (any wipe reason) that no reopen-after-wipe
 * followed in the same request, i.e. the chat was replayed flat.
 */
import fs from "node:fs";
import path from "node:path";

export const OUTCOME_CLASSES = [
  { id: "idle-timeout", source: "slot", re: /turn-deadline session=/, why: "the provider went quiet past the content deadline (matrix: provider idle timeout)" },
  { id: "request-error", source: "slot", re: /request-error session=\S+ error="(?!provider stream idle timeout)(?!.*quota exceeded)/, why: "a turn ended as 'Pi slot failed' (matrix: 429, 529, in-stream error)" },
  // §78b: an account limit with no account left to move to is its own class: the
  // chat read the notice (account, reset, way out), the fix is on the panel, not in the slot
  { id: "limit-stuck", source: "slot", re: /(?:^|\s)(?:go-)?limit-stuck (?:session|account)=/, why: "every saved account of the provider was at its limit (matrix: limit, no other account)" },
  { id: "empty-reply", source: "slot", re: /empty-reply session=/, why: "the model settled with no text and no tool call (matrix: empty 200)" },
  { id: "flat-replay", source: "derived", why: "a memory wipe that no reopen-after-wipe followed: the chat was replayed flat (matrix: revert, restart, resend rows)" },
  { id: "tool-wait-orphaned", source: "slot", re: /cursor-tool-wait-orphaned session=/, why: "the extension dropped a tool wait before Cursor answered it (matrix: long tool wait)" },
  { id: "tool-409", source: "slot", re: /cursor-tool-409 session=/, why: "a tool call arrived with no open turn (the 2026-11-08 09:17Z shape)" },
  { id: "stale-tool-delivery", source: "slot", re: /stale-tool-delivery session=/, why: "a tool result was answered with an empty stop" },
  { id: "worker-exited", source: "slot", re: /worker-exited session=/, why: "a Pi worker died outside a reap (matrix: tool result after worker loss)" },
  { id: "event-loop-blocked", source: "slot", re: /event-loop-blocked lag_ms=/, why: "the slot froze (every chat waited)" },
  { id: "compact-failed", source: "slot", re: /compact failed: (?!Nothing to compact)/, why: "Pi could not compact a large session (matrix: compaction)" },
  // §88: a Claude request whose thinking shape had to be rewritten and that carried NO effort:
  // the picked level never reached the model (claude-fable-5-2, 2026-11-10). One line per
  // model per slot start (then every 50th), so the count is "models affected", not requests.
  { id: "effort-lost", source: "slot", re: /thinking-shape-rewritten model=\S+ from=\S+ to=adaptive effort=none/, why: "a model ran without the picked effort: its models.json entry lacks the request shape (matrix: model Pi's catalog lacks)" },
  { id: "provider-status", source: "wire", why: "an Anthropic answer with status 4xx/5xx (matrix: 429, 529)" },
  { id: "crash", source: "crash", why: "the slot process crashed (pi-slot-crash.log)" },
  // §79: the proxy (cursor-byok) flattened a chat into a summary on its own
  // token estimate. On the slot route that estimate is void (the slot owns the
  // window), so after §79 any count here is a regression; the fallback line is
  // the worse case, where the summary was a raw JSON tail of the history.
  { id: "proxy-compaction", source: "proxy", re: /automatic compaction: estimated context over budget/, why: "the proxy compacted a chat on its own estimate (owner 2026-11-08: 'summarization at 20%')" },
  { id: "proxy-compaction-fallback", source: "proxy", re: /automatic compaction (?:returned no usable summary|model failed); using fallback/, why: "a proxy compaction whose summary was the raw JSON tail of the history" },
];

const WIPE_RE = /pi-slot (?:stale-reopen|transcript-gap|rewind-detect|resend-finished(?:-ledger)?|resend-unfinished|edited-order|ledger-revert|sibling-revert)(?: users \S+)? session=(\S+)/;
// §80: `missing-from=N` names the first unfinished prompt whose turns rode in the order
const REOPEN_RE = /revert-scrub reopen-after-wipe session=(\S+) from-prompt=\d+(?: missing-from=\d+)? file=/;
const REQUEST_RE = /pi-slot request session=(\S+) /;

/** local calendar day (YYYY-MM-DD) of an ISO timestamp, or "" */
export function localDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function bump(days, day, id, n = 1) {
  if (!day) return;
  const row = days[day] || (days[day] = { total: 0, classes: {} });
  row.classes[id] = (row.classes[id] || 0) + n;
  row.total += n;
}

/**
 * Count the slot log. Each stamped line is `<iso> <text>`; unstamped lines
 * (before §75) carry no day and are skipped. A wipe opens a "pending flat
 * replay" for its session; a reopen-after-wipe for that session before its
 * next `request` line closes it; the next request line without a reopen
 * settles it as flat.
 */
export function countSlotLog(text, days = {}) {
  const pendingWipe = new Map(); // session -> day
  const settle = (session, flat) => {
    const day = pendingWipe.get(session);
    if (day === undefined) return;
    pendingWipe.delete(session);
    if (flat) bump(days, day, "flat-replay");
  };
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+) (.*)$/);
    if (!m) continue;
    const day = localDay(m[1]);
    const line = m[2];
    for (const cls of OUTCOME_CLASSES) {
      if (cls.source === "slot" && cls.re.test(line)) bump(days, day, cls.id);
    }
    const wipe = line.match(WIPE_RE);
    if (wipe) { settle(wipe[1], true); pendingWipe.set(wipe[1], day); continue; }
    const reopen = line.match(REOPEN_RE);
    if (reopen) { settle(reopen[1], false); continue; }
    const request = line.match(REQUEST_RE);
    if (request) settle(request[1], true);
  }
  for (const [, day] of pendingWipe) bump(days, day, "flat-replay");
  return days;
}

/** Count the Anthropic wire log: one row per line, `at` + `status`. */
export function countWireLog(text, days = {}) {
  for (const raw of String(text || "").split(/\r?\n/)) {
    if (!raw.startsWith("{")) continue;
    let row;
    try { row = JSON.parse(raw); } catch { continue; }
    const status = Number(row?.status);
    if (status >= 400) bump(days, localDay(row.at), "provider-status");
  }
  return days;
}

/** Count the crash log: `<iso> <stack>` per crash. */
export function countCrashLog(text, days = {}) {
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+) /);
    if (m) bump(days, localDay(m[1]), "crash");
  }
  return days;
}

/**
 * §79: count the proxy's daily logs (`~/.cursor-byok-v3/logs/cursor-byok.<day>.log`,
 * tracing lines `<iso> <LEVEL> <target>: <text>`). Only the proxy's own
 * compaction decisions are read here; everything else about a turn is in the
 * slot's logs.
 */
export function countProxyLog(text, days = {}) {
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.match(/^(\d{4}-\d{2}-\d{2}T[^ ]+)\s+\w+\s+(.*)$/);
    if (!m) continue;
    const day = localDay(m[1]);
    for (const cls of OUTCOME_CLASSES) {
      if (cls.source === "proxy" && cls.re.test(m[2])) bump(days, day, cls.id);
    }
  }
  return days;
}

/** The proxy's log folder; FLASH_PROXY_LOGS points a proof at a sandbox. */
export function proxyLogDir() {
  return process.env.FLASH_PROXY_LOGS || path.join(process.env.USERPROFILE || process.env.HOME || "", ".cursor-byok-v3", "logs");
}

/** The census over the real files (env overrides are the proof sandbox's). */
export function census(dir, { slotLog, wireLog, crashLog, proxyLogs } = {}) {
  const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
  const days = {};
  countSlotLog(read(slotLog || path.join(dir, "flash-slot.log")), days);
  countWireLog(read(wireLog || process.env.FLASH_WIRE_LOG || path.join(dir, "claude-wire.log")), days);
  countCrashLog(read(crashLog || path.join(dir, "pi-slot-crash.log")), days);
  const proxyDir = proxyLogs || proxyLogDir();
  let proxyFiles = [];
  try { proxyFiles = fs.readdirSync(proxyDir).filter((f) => /^cursor-byok\.\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort().slice(-8); } catch { /* no proxy logs: no proxy counts */ }
  for (const file of proxyFiles) countProxyLog(read(path.join(proxyDir, file)), days);
  return days;
}

/** The last `n` local days, oldest first, as rows { day, total, classes }. */
export function lastDays(days, n = 7, today = new Date()) {
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const day = localDay(d.toISOString());
    out.push({ day, total: days[day]?.total || 0, classes: days[day]?.classes || {} });
  }
  return out;
}

export function formatTable(rows) {
  const lines = [];
  for (const row of rows) {
    const detail = Object.entries(row.classes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(" ");
    lines.push(`${row.day}  ${String(row.total).padStart(4)}  ${detail}`);
  }
  return lines.join("\n");
}

/** The pill's file: today's row plus the seven-day total. */
export function todaySummary(days, now = new Date()) {
  const rows = lastDays(days, 7, now);
  const today = rows[rows.length - 1];
  return {
    day: today.day,
    total: today.total,
    classes: today.classes,
    week: rows.reduce((n, r) => n + r.total, 0),
    at: now.toISOString(),
  };
}
