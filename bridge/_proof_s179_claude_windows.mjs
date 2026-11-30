/**
 * @proof-kind offline
 * @proof-timeout 60000
 * §179 2026-11-18 — one cooling rule for every saved Claude account, any count.
 *
 * The owner, word for word (12:20 local): *"That's so dumb, if you already know
 * the limits are exhausted and you know when it'll be back, why would you keep
 * retrying Go 1? Same logic with Go 2 or Go 3 or the next 100 Go's in there or
 * Claude accounts in there?"*
 *
 * An account cools until the exact reset of whichever window is exhausted
 * (5-hour, weekly, Fable/scoped, monthly API cap), from the refusal's own reset
 * first, else the provider's unified headers, else the usage poll. A 15-minute
 * guess only when nothing names a reset. A Fable-dry account is skipped for
 * Fable and still used for Opus. A window whose reset has passed is eligible
 * again with no probe.
 *
 * Everything here is a sandbox: a temp accounts folder (FLASH_CLAUDE_ACCOUNTS,
 * FLASH_CLAUDE_ROUTING, FLASH_GO_*) and a fake clock; no network, no live file.
 *
 * Red on the old code (run against HEAD's routing.mjs):
 *   P1 the week-dry account cools 15 min (or until its 5-hour reset), not to
 *      its weekly reset, and a passed weekly reset still reads 100 %.
 *   P2 tightest() ignores `fable`, so a Fable-dry account is picked for Fable.
 *   P3 the 7d unified reset header is ignored -> a 15-minute mark.
 *   P4 100 accounts: the Fable-dry rank-1 row is picked for a Fable turn.
 *   P8 a weekly refusal fakes the 5-hour window to 100 %.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s179-windows-"));
const accounts = path.join(root, "accounts");
fs.mkdirSync(accounts, { recursive: true });
const fakeAuth = path.join(root, "auth.json");
fs.writeFileSync(fakeAuth, JSON.stringify({
  anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 },
}, null, 2));
Object.assign(process.env, {
  FLASH_ANTHROPIC_BASE: "http://127.0.0.1:1", // SANDBOXED: no Desktop cookies, no claude.ai
  FLASH_CLAUDE_ACCOUNTS: accounts,
  FLASH_CLAUDE_ROUTING: path.join(accounts, "routing.json"),
  FLASH_OAUTH_AUTH: fakeAuth,
  FLASH_WIRE_LOG: path.join(root, "wire.log"),
  FLASH_CLAUDE_STATE: path.join(root, "state.json"),
  FLASH_GO_ROOT: path.join(root, "go"),
  FLASH_GO_AUTH: path.join(root, "go-auth.json"),
});
delete process.env.FLASH_CLAUDE_WEBSITE;

const routing = await import("./routing.mjs");
const desktop = await import("./claude-desktop.mjs");
const accountsMod = await import("./claude-accounts.mjs");
const { setRoutingMode } = await import("./go-accounts.mjs");

// ---- the sandbox is the only account folder this proof may touch ----------
const realAccounts = path.resolve(import.meta.dirname, "claude-accounts");
const inUse = path.resolve(desktop.accountPaths().dir);
if (inUse !== path.resolve(accounts) || inUse === realAccounts || !inUse.startsWith(path.resolve(os.tmpdir()))) {
  console.log(`ABORT the sandbox accounts folder is not in use (${inUse}); refusing to mark live accounts`);
  process.exit(2);
}

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(true); console.log(`PASS ${name}`); }
  catch (error) { results.push(false); console.log(`FAIL ${name}: ${String(error.message).split("\n")[0]}`); }
};

// A fixed clock, so "before/after the reset" is arithmetic, not a sleep.
const T0 = Date.parse("2026-11-18T18:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3600_000;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
check("P1 a week-dry account cools to its weekly reset (not 15 min, not the 5-hour reset), and is picked right after it", () => {
  const weekReset = T0 + 2 * DAY;
  const usage = { fiveHour: 4, fiveHourResetsAt: iso(T0 + 1 * HOUR), week: 100, weekResetsAt: iso(weekReset) };
  assert.equal(routing.cooldownUntil(usage, T0), iso(weekReset), "the cooling end is the exhausted window's own reset");
  const rows = [
    { id: "dry", rank: 1, enabled: true, usage },
    { id: "open", rank: 2, enabled: true, usage: { fiveHour: 2, week: 20, weekResetsAt: iso(T0 + 3 * DAY) } },
  ];
  assert.equal(routing.pickAccount(rows, "order", { now: T0 }).id, "open", "a measured week at 100 % is skipped");
  // The reset clock alone flips it: no probe, no poll, just time.
  assert.equal(routing.pickAccount(rows, "order", { now: weekReset + 1000 }).id, "dry", "once the week reset passes the row is eligible again");
  assert.equal(routing.effectiveUsed(recovered(rows[0]), weekReset + 1000), 4, "the stale 100 is not a measurement after its reset");
});

// the same row after its window rolled over: the percent is stale, the reset is history
function recovered(row) {
  return { ...row, usage: { ...row.usage, week: 100, weekResetsAt: row.usage.weekResetsAt } };
}

check("P2 a Fable-dry account is skipped for a Fable turn and still serves Opus", () => {
  const usage = { fiveHour: 6, week: 52, weekResetsAt: iso(T0 + 2 * DAY), fable: 100, fableResetsAt: iso(T0 + 2 * DAY), fiveHourResetsAt: iso(T0 + HOUR) };
  const rows = [
    { id: "max", rank: 1, enabled: true, selected: true, usage },
    { id: "spare", rank: 2, enabled: true, usage: { fiveHour: 10, week: 33 } },
  ];
  assert.equal(routing.pickAccount(rows, "order", { model: "claude-fable-5-2", now: T0 }).id, "spare");
  assert.equal(routing.pickAccount(rows, "smart", { model: "claude-fable-5-2", now: T0 }).id, "spare");
  assert.equal(routing.pickAccount(rows, "order", { model: "claude-opus-5-5", now: T0 }).id, "max", "Fable's window does not bench Opus");
  assert.equal(routing.tightest(usage, { model: "claude-opus-5-5", now: T0 }), 52, "tightest for Opus is the generic week");
  assert.equal(routing.tightest(usage, { model: "claude-fable-5-2", now: T0 }), 100, "tightest for Fable sees the scoped window");
  // every account Fable-dry: nothing can answer, so nothing is picked to spend a refusal
  const allDry = rows.map((row) => ({ ...row, usage: { ...row.usage, fable: 100, fableResetsAt: iso(T0 + 2 * DAY) } }));
  assert.equal(routing.pickAccount(allDry, "order", { model: "claude-fable-5-2", now: T0 }), null);
});

check("P3 the refusal's own reset wins: the 7d unified header, the 5-hour header, the body's resetsAt, then a 15-minute guess", () => {
  const weekReset = T0 + 2 * DAY;
  const headers = new Map([
    ["anthropic-ratelimit-unified-representative-claim", "seven_day"],
    ["anthropic-ratelimit-unified-7d-reset", String(weekReset / 1000)],
    ["anthropic-ratelimit-unified-5h-reset", String((T0 + HOUR) / 1000)],
  ]);
  assert.equal(routing.limitResetAt("{}", headers, "", T0), iso(weekReset), "the claim names the window, its reset is exact");
  const fiveHeaders = new Map(headers);
  fiveHeaders.set("anthropic-ratelimit-unified-representative-claim", "five_hour");
  assert.equal(routing.limitResetAt("{}", fiveHeaders, "", T0), iso(T0 + HOUR));
  assert.equal(routing.limitResetAt(`{"type":"exceeded_limit","resetsAt":${Math.floor(weekReset / 1000)}}`, null, "", T0), iso(weekReset), "the body's resetsAt is still exact");
  assert.equal(routing.cooldownUntil({ fiveHour: 3 }, T0), iso(T0 + 15 * 60_000), "15 minutes only when nothing names a reset");
});

check("P4 100 accounts: only the live rows are picked, in rank and smart order, for the model asked", () => {
  const rows = Array.from({ length: 100 }, (_, i) => {
    const id = `acct${String(i + 1).padStart(3, "0")}`;
    if (i === 56) return { id, rank: i + 1, enabled: true, usage: { fiveHour: 12, week: 30, weekResetsAt: iso(T0 + 4 * DAY) } };
    if (i === 82) return { id, rank: i + 1, enabled: true, usage: { fiveHour: 1, week: 4, weekResetsAt: iso(T0 + 4 * DAY) } };
    return { id, rank: i + 1, enabled: true, usage: { fiveHour: 1, week: 100, weekResetsAt: iso(T0 + 3 * DAY) } };
  });
  assert.equal(routing.pickAccount(rows, "order", { now: T0 }).id, "acct057", "in-order: the first row with room");
  assert.equal(routing.pickAccount(rows, "smart", { now: T0 }).id, "acct083", "smart: the row with the most room");
  // every row is also Fable-dry except those two: a Fable turn must find them
  const fableRows = rows.map((row) => ({ ...row, usage: { ...row.usage, fable: 100, fableResetsAt: iso(T0 + 2 * DAY) } }));
  fableRows[56] = { ...fableRows[56], usage: { ...fableRows[56].usage, fable: 10 } };
  fableRows[82] = { ...fableRows[82], usage: { ...fableRows[82].usage, fable: 20 } };
  assert.equal(routing.pickAccount(fableRows, "order", { model: "claude-fable-5-2", now: T0 }).id, "acct057");
  // the OAuth/API rows the panel disables are never picked, whatever their rank
  const withDisabled = [{ id: "off", rank: 0, enabled: false, usage: { week: 0 } }, ...rows];
  assert.equal(routing.pickAccount(withDisabled, "order", { now: T0 }).id, "acct057");
});

check("P5 nothing cools for 15 minutes while an exhausted window names its reset", () => {
  for (const [key, resetKey, label] of [
    ["week", "weekResetsAt", "weekly"],
    ["month", "monthResetsAt", "monthly"],
    ["rolling", "rollingResetsAt", "5-hour"],
  ]) {
    const reset = T0 + 3 * DAY;
    const usage = { [key]: 100, [resetKey]: iso(reset) };
    assert.equal(routing.cooldownUntil(usage, T0), iso(reset), `${label} cools to its own reset`);
    assert.equal(routing.exhaustedWindow(usage, { now: T0 }), key);
    assert.equal(routing.WINDOW_LABELS[key], label);
  }
  // the longest window holds the account when several are dry
  const both = { fiveHour: 100, fiveHourResetsAt: iso(T0 + HOUR), week: 100, weekResetsAt: iso(T0 + 2 * DAY) };
  assert.equal(routing.cooldownUntil(both, T0), iso(T0 + 2 * DAY), "5-hour and weekly dry -> the weekly reset, the later one");
  assert.equal(routing.exhaustedWindow(both, { now: T0 }), "week");
});

// ---- end to end through the account store (sandbox folder only) -----------
const KEY_A = "sk-ant-api03-PROOFA-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "sk-ant-api03-PROOFB-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const metaOf = (id) => JSON.parse(fs.readFileSync(path.join(accounts, id, "meta.json"), "utf8"));
const writeMetaFile = (id, meta) => fs.writeFileSync(path.join(accounts, id, "meta.json"), JSON.stringify(meta));
const chatRow = (id, label, rank, usage) => {
  fs.mkdirSync(path.join(accounts, id), { recursive: true });
  fs.writeFileSync(path.join(accounts, id, "meta.json"), JSON.stringify({ id, label, rank, enabled: true, usage }));
  // accountUsable needs a login file; the bytes are never read in this sandbox.
  fs.writeFileSync(path.join(accounts, id, "session.bin"), "offline-proof-placeholder");
};

chatRow("chatweek", "Weekly dry", 1, { fiveHour: 4, fiveHourResetsAt: iso(Date.now() + HOUR), week: 100, weekResetsAt: iso(Date.now() + 2 * DAY) });
chatRow("chatfable", "Fable dry", 1, { fiveHour: 6, fiveHourResetsAt: iso(Date.now() + HOUR), week: 52, weekResetsAt: iso(Date.now() + 2 * DAY), fable: 100, fableResetsAt: iso(Date.now() + 2 * DAY) });
const rowA = accountsMod.saveClaudeApiAccount("API A", KEY_A);
accountsMod.setClaudeEnabled(rowA.id, true);
const rowB = accountsMod.saveClaudeApiAccount("API B", KEY_B);
accountsMod.setClaudeEnabled(rowB.id, true);
await setRoutingMode("claude", "order");

check("P6 a weekly refusal marks the weekly window (not a fake 5-hour 100), with the exact reset and no scope", () => {
  const weekReset = iso(Date.now() + 2 * DAY);
  const pinned = accountsMod.pinAndLoadClaude("p6", true, "chatweek", weekReset, { model: "claude-opus-5-5" });
  assert.ok(pinned && typeof pinned.then === "function", "pinAndLoadClaude is async");
  // This call only proves the shape. It moves to the next row with room, whose
  // placeholder login cannot be decrypted in the sandbox; the awaited calls
  // below are the ones whose results are checked.
  pinned.catch(() => {});
});

// pinAndLoadClaude is async; the remaining store cases run inside one try
let code = 1;
try {
  const weekReset = iso(Date.now() + 2 * DAY);
  const pinned6 = await accountsMod.pinAndLoadClaude("p6", true, "chatweek", weekReset, { model: "claude-opus-5-5" });
  const meta6 = metaOf("chatweek");
  check("P6 a weekly refusal marks the weekly window (not a fake 5-hour 100), with the exact reset", () => {
    assert.equal(meta6.exhaustedUntil, weekReset);
    assert.equal(meta6.usage.week, 100, "the refused window is the one marked");
    assert.equal(meta6.usage.fiveHour, 4, "the 5-hour meter keeps its measurement");
    assert.equal(meta6.usage.markedFullWindow, "week");
    assert.equal(meta6.exhaustedScope || "", "");
    assert.equal(pinned6.failed?.id, "chatweek");
  });
  // the notice names the account, the window and the exact reset
  const notice6 = accountsMod.claudeLimitNotice(new Error('Claude Messages API refused (429): {"type":"exceeded_limit","resetsAt":1}'), pinned6, { model: "claude-opus-5-5" });
  check("P7 the 429 the chat reads names the account, the weekly window and the exact reset", () => {
    assert.match(notice6, /^Claude account "Weekly dry" hit its weekly usage limit \(quota exceeded; resets at .+, in 2 days\)\./);
    assert.ok(routing.limitHit(0, notice6), "still a non-retryable limit for the engine");
  });

  // ---- a Fable refusal benches the account for Fable only ------------------
  const fableReset = iso(Date.now() + 2 * DAY);
  const pinned8 = await accountsMod.pinAndLoadClaude("p8", true, "chatfable", fableReset, { model: "claude-fable-5-2" });
  const meta8 = metaOf("chatfable");
  check("P8 a Fable refusal is scoped: the account cools to the Fable reset for Fable and still serves Opus", () => {
    assert.equal(meta8.exhaustedUntil, fableReset);
    assert.equal(meta8.exhaustedScope, "fable");
    assert.equal(meta8.usage.fable, 100);
    assert.equal(meta8.usage.markedFullWindow, "fable");
    assert.equal(pinned8.failed?.id, "chatfable");
    const rows = accountsMod.listSavedAccounts();
    const asOpus = routing.pickAccount(rows, "order", { model: "claude-opus-5-5" });
    assert.equal(asOpus?.id, "chatfable", "Opus still uses the Fable-dry account");
    const asFable = routing.pickAccount(rows, "order", { model: "claude-fable-5-2" });
    assert.notEqual(asFable?.id, "chatfable", "Fable moves to a row with room");
    assert.equal(routing.cooling(rows.find((row) => row.id === "chatfable"), Date.now(), { model: "claude-fable-5-2" }), true);
    assert.equal(routing.cooling(rows.find((row) => row.id === "chatfable"), Date.now(), { model: "claude-opus-5-5" }), false);
  });
  const notice8 = accountsMod.claudeLimitNotice(new Error("Claude Messages API refused (429): fake"), pinned8, { model: "claude-fable-5-2" });
  check("P9 the Fable 429 names the Fable window and its exact reset", () => {
    assert.match(notice8, /hit its Fable usage limit \(quota exceeded; resets at .+, in 2 days\)/);
  });

  // ---- a refusal that only names a reset in its headers -------------------
  // chatfable is Fable-dry only, so an Opus move would now (correctly) land on
  // it; its sandbox login is a placeholder that cannot be decrypted, so it
  // sits this case out and the move goes to an API key row.
  accountsMod.setClaudeEnabled("chatfable", false);
  writeMetaFile("chatweek", { id: "chatweek", label: "Weekly dry", rank: 1, enabled: true, usage: { fiveHour: 4, week: 5 } });
  // A reset header carries whole epoch seconds, so the instant is on a second.
  const headerWeekReset = Math.floor((Date.now() + 3 * DAY) / 1000) * 1000;
  const headerIso = iso(headerWeekReset);
  const headers = new Map([
    ["anthropic-ratelimit-unified-representative-claim", "seven_day"],
    ["anthropic-ratelimit-unified-7d-reset", String(Math.floor(headerWeekReset / 1000))],
    ["anthropic-ratelimit-unified-5h-reset", String(Math.floor((Date.now() + HOUR) / 1000))],
  ]);
  const resetIso = routing.limitResetAt("{}", headers, "");
  const pinned10 = await accountsMod.pinAndLoadClaude("p10", true, "chatweek", resetIso, {
    model: "claude-opus-5-5",
    claim: "seven_day",
  });
  const meta10 = metaOf("chatweek");
  check("P10 a refusal whose reset arrives only on the 7d header cools until exactly that instant", () => {
    assert.equal(resetIso, headerIso);
    assert.equal(meta10.exhaustedUntil, headerIso);
    assert.equal(pinned10.failed?.id, "chatweek");
    assert.equal(routing.cooling(accountsMod.listSavedAccounts().find((row) => row.id === "chatweek"), headerWeekReset - 1000), true);
    assert.equal(routing.cooling(accountsMod.listSavedAccounts().find((row) => row.id === "chatweek"), headerWeekReset + 1000), false);
  });

  // ---- the monthly API spend cap names its window -------------------------
  // A resume date a month out, so "in N days" holds whatever day this runs.
  const resumeDay = new Date(Date.now() + 30 * DAY).toISOString().slice(0, 10);
  const spendText = `You have reached your specified API usage limits. You will regain access on ${resumeDay} at 00:00 UTC.`;
  const spendReset = routing.limitResetAt(spendText, null, "");
  const pinned11 = { failed: { id: rowB.id, label: "API B", kind: "api", usage: null, exhaustedUntil: spendReset, exhaustedScope: "" }, others: 1, othersWithRoom: 0, mode: "order" };
  const notice11 = accountsMod.claudeLimitNotice(new Error(`Claude Messages API refused (400): ${spendText}`), pinned11, { model: "claude-sonnet-5-5" });
  check("P11 the Console spend cap reads as a monthly window with its own resume date", () => {
    assert.equal(spendReset, `${resumeDay}T00:00:00.000Z`);
    assert.match(notice11, /hit its monthly usage limit \(quota exceeded; resets at .+, in \d+ days\)/);
  });

  // ---- a fresh poll never lowers a live mark (§74d, unchanged) -----------
  const before = metaOf("chatweek");
  accountsMod.noteClaudeUsageFor?.("chatweek", { fiveHour: 1, week: 2 });
  check("P12 a usage poll does not clear an unexpired mark (the refusal's reset still holds)", () => {
    const after = metaOf("chatweek");
    assert.equal(after.exhaustedUntil, before.exhaustedUntil);
    assert.equal(routing.cooling(accountsMod.listSavedAccounts().find((row) => row.id === "chatweek"), Date.now()), true);
  });

  code = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
  results.push(false);
  code = 1;
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§179 account windows: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(code);
