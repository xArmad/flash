/**
 * @proof-kind offline
 * §78 2026-11-08 — the bad-outcome census counts what the matrix rows leave in
 * the logs, per local day, and derives "flat replay" (a wipe no reopen followed).
 * Pure functions of outcome-census.mjs on synthetic log text; no files, no ports.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OUTCOME_CLASSES, census, countCrashLog, countProxyLog, countSlotLog, countWireLog, lastDays, localDay, todaySummary } from "./outcome-census.mjs";

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(true); console.log(`PASS ${name}`); } catch (error) { results.push(false); console.log(`FAIL ${name}: ${error.message}`); }
};

const D1 = "2026-11-07T10:00:00.000Z";
const D2 = "2026-11-08T10:00:00.000Z";
const d1 = localDay(D1);
const d2 = localDay(D2);

check("every class has an id and a reason", () => {
  for (const c of OUTCOME_CLASSES) { assert.ok(c.id && c.why, c.id); assert.ok(c.source === "derived" || c.source === "wire" || c.source === "crash" || c.re instanceof RegExp, c.id); }
});

check("slot classes count per local day; unstamped lines are skipped", () => {
  const log = [
    `pi-slot turn-deadline session=old reason="no content for 150s"`, // unstamped: skipped
    `${D1} pi-slot turn-deadline session=a reason="no content for 150s"`,
    `${D1} pi-slot request-error session=a error="provider stream idle timeout: no content for 150s"`, // the idle one is not double counted
    `${D1} pi-slot request-error session=a error="Pi slot failed: 529"`,
    `${D2} pi-slot empty-reply session=b`,
    `${D2} pi-slot cursor-tool-409 session=b name=Shell turn=none`,
    `${D2} pi-slot cursor-tool-wait-orphaned session=b callId=x name=Shell after_ms=1`,
    `${D2} pi-slot worker-exited session=b`,
    `${D2} pi-slot event-loop-blocked lag_ms=900 phase=chat`,
    `${D2} pi-slot compact failed: Nothing to compact (session too small)`, // not a failure
    `${D2} pi-slot compact failed: timed out`,
    `${D2} pi-slot stale-tool-delivery session=b tools=1`,
    // §78b: a limit with nowhere to move is its own class (both routes' lines), not a request-error
    `${D2} claude-desktop limit-stuck account=2fb0eeae moves=0 others=0 notice="Claude account ..."`,
    `${D2} pi-slot go-limit-stuck session=c account=third moves=1`,
    // §88: a rewritten thinking shape that carried no effort counts; one that named its effort does not
    `${D2} claude-desktop thinking-shape-rewritten model=claude-fable-5-2 from=enabled+budget to=adaptive effort=none n=1 (no effort reaches the provider)`,
    `${D2} claude-desktop thinking-shape-rewritten model=claude-fable-5-2 from=enabled+budget to=adaptive effort=xhigh n=1`,
    `${D2} pi-slot request-error session=c error="DeepSeek (OpenCode Go) account \\"third\\" hit its usage limit (quota exceeded; resets at 9:00 AM, in 15 min). No other ..."`,
    `${D2} claude-desktop limit-move n=1 from=a to=b`, // a successful move is not an outcome
  ].join("\n");
  const days = countSlotLog(log);
  assert.deepEqual(days[d1].classes, { "idle-timeout": 1, "request-error": 1 });
  assert.deepEqual(days[d2].classes, { "empty-reply": 1, "tool-409": 1, "tool-wait-orphaned": 1, "worker-exited": 1, "event-loop-blocked": 1, "compact-failed": 1, "stale-tool-delivery": 1, "limit-stuck": 2, "effort-lost": 1 });
  assert.equal(days[d2].total, 10);
});

check("§80 a reopen-after-wipe that carried an order tail (missing-from=N) is a kept memory, not a flat replay", () => {
  const log = [
    `${D1} pi-slot stale-reopen session=t`,
    `${D1} pi-slot revert-scrub reopen-after-wipe session=t from-prompt=29 missing-from=28 file=f.jsonl messages=19 held=rules`,
    `${D1} pi-slot request session=t model=m thinking=high turns=30`,
  ].join("\n");
  const days = countSlotLog(log);
  assert.equal(days[d1]?.classes["flat-replay"], undefined);
});

check("flat replay = a wipe that no reopen-after-wipe followed before the session's next request", () => {
  const log = [
    `${D1} pi-slot stale-reopen session=a`,
    `${D1} pi-slot revert-scrub reopen-after-wipe session=a from-prompt=3 file=x.jsonl messages=5`, // kept: not flat
    `${D1} pi-slot request session=a model=m thinking=high turns=3`,
    `${D1} pi-slot rewind-detect users 5→4 session=a`,
    `${D1} pi-slot request session=a model=m thinking=high turns=4`, // next request, no reopen: flat
    `${D2} pi-slot resend-unfinished session=b`,
    `${D2} pi-slot request session=c model=m thinking=high turns=1`, // another chat's request does not settle b
  ].join("\n");
  const days = countSlotLog(log);
  assert.equal(days[d1].classes["flat-replay"], 1);
  assert.equal(days[d2].classes["flat-replay"], 1, "a wipe still pending at the end of the log counts");
});

check("wire rows with status >= 400 count; 200s do not", () => {
  const log = [
    JSON.stringify({ at: D1, model: "m", status: 200 }),
    JSON.stringify({ at: D1, model: "m", status: 429 }),
    JSON.stringify({ at: D2, model: "m", status: 529 }),
    "not json",
  ].join("\n");
  const days = countWireLog(log);
  assert.equal(days[d1].classes["provider-status"], 1);
  assert.equal(days[d2].classes["provider-status"], 1);
});

check("crash log lines count per day", () => {
  const days = countCrashLog(`${D1} Error: boom\n    at x\n${D1} Error: boom2\n`);
  assert.equal(days[d1].classes.crash, 2);
});

check("§79 proxy log: the proxy's own compaction decisions count, in both shapes; other WARNs do not", () => {
  // the exact tracing shapes from ~/.cursor-byok-v3/logs (2026-11-07) and the §79 decision line
  const log = [
    `${D1}  WARN run{run_id=1b8228e2:f2811ec3 conversation_id=4b9f47a2}: cursor_server::run::engine: automatic compaction returned no usable summary; using fallback`,
    `${D1}  WARN run{run_id=1b8228e2:f2811ec3 conversation_id=4b9f47a2}: cursor_server::run::compaction: automatic compaction: estimated context over budget estimated_tokens=2612345 budget=900000 messages=6725 anchor_tokens=116573 anchor_messages=6729 anchor_applies=false`,
    `${D2}  WARN run{run_id=x:y conversation_id=z}: cursor_server::run::engine: automatic compaction model failed; using fallback error=Provider("boom")`,
    `${D2}  WARN sqlx::query: slow statement: execution time exceeded alert threshold summary="UPDATE llm_calls SET input_tokens ."`,
    `${D2}  INFO run{run_id=x:y conversation_id=z}: cursor_server::run::tool_round: tool round started round_id=x calls=1`,
    `not a tracing line: automatic compaction: estimated context over budget`,
  ].join("\n");
  const days = countProxyLog(log);
  assert.deepEqual(days[d1].classes, { "proxy-compaction-fallback": 1, "proxy-compaction": 1 });
  assert.deepEqual(days[d2].classes, { "proxy-compaction-fallback": 1 });
  assert.equal(days[d2].total, 1);
});

check("§79 census reads the proxy's daily log folder (FLASH_PROXY_LOGS) and skips a folder that is not there", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "s79-census-"));
  writeFileSync(path.join(dir, "cursor-byok.2026-11-07.log"), `${D1}  WARN run{run_id=a:b conversation_id=c}: cursor_server::run::engine: automatic compaction returned no usable summary; using fallback\n`);
  writeFileSync(path.join(dir, "unrelated.log"), `${D1}  WARN x: automatic compaction returned no usable summary; using fallback\n`);
  const empty = mkdtempSync(path.join(tmpdir(), "s79-census-empty-"));
  // every source pinned into the empty folder: the suite's shared FLASH_WIRE_LOG is
  // being written by other proofs at the same time
  const own = { slotLog: path.join(empty, "slot.log"), wireLog: path.join(empty, "wire.log"), crashLog: path.join(empty, "crash.log") };
  const days = census(empty, { ...own, proxyLogs: dir });
  assert.deepEqual(days[d1]?.classes, { "proxy-compaction-fallback": 1 }, "only cursor-byok.<day>.log files are read");
  assert.equal(Object.keys(census(empty, { ...own, proxyLogs: path.join(empty, "missing") })).length, 0);
});

check("lastDays fills missing days with zero; todaySummary carries today and the 7-day total", () => {
  const days = { [d2]: { total: 3, classes: { "idle-timeout": 3 } }, [d1]: { total: 2, classes: { crash: 2 } } };
  const now = new Date(D2);
  const rows = lastDays(days, 7, now);
  assert.equal(rows.length, 7);
  assert.equal(rows.at(-1).day, d2);
  assert.equal(rows.at(-2).total, 2);
  assert.equal(rows[0].total, 0);
  const today = todaySummary(days, now);
  assert.equal(today.total, 3);
  assert.equal(today.week, 5);
  assert.deepEqual(today.classes, { "idle-timeout": 3 });
});

console.log(`§78 census: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
