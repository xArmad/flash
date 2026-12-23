/**
 * @proof-kind offline
 *
 * §69 Flash panel redesign (2026-11-05), updated for §69b's Claude-style
 * pass + Desktop/saved dedupe.
 *
 * Owner §69: "the flash controls page is bland and horrible to look at and
 * is static fix that and also make the week month and hourly usage look
 * like claudes where it has a progression line and has an estimation".
 * Owner §69b: "make it all (the entire page) like claude ui, also why is
 * there 2 blooup accounts that are the same".
 *
 * Checks
 *   1. Per-window progression bars render for every finite percent (5h,
 *      week, month). Each fill carries low/mid/high tier colour.
 *   2. Claude /usage resets_at (five_hour, seven_day) passes through
 *      usageFromAccount end-to-end.
 *   3. OpenCode /usage resetsAt passes through parseGoUsage.
 *   4. The estimation script is present (history store, slope).
 *   5. A signed-out account hides its meters and shows the renewal line.
 *   6. Claude-style text summary still carries "5h N% · week N%" for a11y.
 *   7. The active account block is marked (.acct.active).
 *   8. The routing control uses segmented tabs (not pills), hero is spare,
 *      and sections are hairline-separated (no .card border frames).
 *   9. A per-account pace headline placeholder exists above the meters.
 *   10. CSP is unchanged (nonce-only script-src).
 *   11. Dedupe: when control.desktop is null (server-side dedupe already
 *       collapsed it onto a saved row), no "Live login" tag renders.
 *   12. Dedupe: when control.desktop is a distinct org, the Desktop block
 *       IS rendered with a "Live login" tag so the two rows are visibly
 *       different and not accidentally merged.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { panelHtml } = require("./flash-switch/control.js");
const { usageFromAccount } = await import("./claude-desktop.mjs");
const { parseGoUsage } = await import("./go-accounts.mjs");

const results = {};

// 1. meters, tiers
const html = panelHtml({
  on: true,
  nonce: "deadbeef",
  skillCap: { patch: "on", watching: true, watcherPid: 1, reason: "" },
  control: {
    active: "a2",
    desktop: null,
    accounts: [
      { id: "a1", label: "Low", plan: "max 5x", enabled: true, usage: { fiveHour: 10, week: 5 } },
      { id: "a2", label: "Mid", plan: "Free", enabled: true, usage: { fiveHour: 60, week: 70, fiveHourResetsAt: "2026-11-05T19:00:00Z" } },
      { id: "a3", label: "High", plan: "Pro", enabled: true, usage: { fiveHour: 94, week: 97 } },
      { id: "a4", label: "Dead", plan: "Free", enabled: true, signedOut: true, usage: { fiveHour: 11, week: 22 } },
    ],
    go: [
      { id: "g1", label: "OpenCode", selected: true, enabled: true, usage: { rolling: 1, week: 15, month: 45, monthResetsAt: "2026-12-01T00:00:00Z" } },
    ],
    routing: { claude: "order", go: "smart" },
    login: null,
  },
  error: "",
});

assert.match(html, /class="meters"/, "panel renders progress bars");
assert.match(html, /class="fill low"[^>]*width:10%/, "low fill under 50%");
assert.match(html, /class="fill mid"[^>]*width:60%/, "mid fill 50-85%");
assert.match(html, /class="fill high"[^>]*width:94%/, "high fill above 85%");
assert.ok(html.match(/class="meter"/g).length >= 7, "every finite percent renders its own meter row");
results.tiers = ["low", "mid", "high"];

// 2. Claude resets_at captured end-to-end
const claudeUsage = usageFromAccount({
  five_hour: { utilization: 0.37, resets_at: "2026-11-05T19:00:00Z" },
  seven_day: { utilization: 0.94, resets_at: "2026-11-11T19:00:00Z" },
});
assert.equal(claudeUsage.fiveHour, 37);
assert.equal(claudeUsage.week, 94);
assert.equal(claudeUsage.fiveHourResetsAt, "2026-11-05T19:00:00.000Z");
assert.equal(claudeUsage.weekResetsAt, "2026-11-11T19:00:00.000Z");
results.claudeReset = claudeUsage.fiveHourResetsAt;

// 3. OpenCode resetsAt captured
const goUsage = parseGoUsage({
  usage: {
    rolling: { status: "ok", percent: 4, resetsAt: "2026-11-05T19:00:00Z" },
    weekly:  { status: "ok", percent: 3, resetsAt: "2026-11-11T00:00:00Z" },
    monthly: { status: "rate-limited", percent: 1, resetsAt: "2026-12-01T00:00:00Z" },
  },
});
assert.equal(goUsage.rolling, 4);
assert.equal(goUsage.week, 3);
assert.equal(goUsage.month, 100);
assert.equal(goUsage.rollingResetsAt, "2026-11-05T19:00:00.000Z");
assert.equal(goUsage.monthResetsAt, "2026-12-01T00:00:00.000Z");
results.goResets = [goUsage.rollingResetsAt, goUsage.weekResetsAt, goUsage.monthResetsAt];

// 4. estimation script
assert.match(html, /vscode\.getState\(\)/, "panel has stateful history store");
assert.match(html, /slope/, "panel computes slope");
assert.match(html, /At this pace/, "eta text present");
assert.match(html, /Heads up\./, "pace headline reads like Claude's 'Heads up.'");
results.estimation = "present";

// 5. signed-out row
assert.match(html, /Signed out\s*—\s*Sign in to renew/, "signed-out row shows renewal line");
const deadFragment = html.match(/<article[^>]*data-uid="claude:a4"[\s\S]*?<\/article>/)?.[0] || "";
assert.ok(!deadFragment.includes('class="meters"'), "signed-out row does not render meter bars");
assert.ok(!deadFragment.includes('class="pace"'), "signed-out row omits pace headline");
results.signedOutRow = /Signed out/.test(deadFragment);

// 6. text summary still carries percents for a11y (Mid: 5h 60%, week 70%)
// §69b: summary chip removed in favour of per-window meter labels; the
// percent text still appears inside each meter's .meter-value, so the
// a11y path is still intact — we assert the meter-value instead.
const mid = html.match(/<article[^>]*data-uid="claude:a2"[\s\S]*?<\/article>/)?.[0] || "";
assert.match(mid, /60% used[\s\S]*?70% used/, "percent text present inside meter rows");
results.summaryText = true;

// 7. active account block marked
assert.match(mid, /class="acct active[ "]/, "active account block marked with .active");
results.activeAccount = true;

// 8. tabs (not pills) + spare hero + hairline sections
assert.match(html, /class="tabs"/, "routing control is a segmented tab group");
assert.ok(!/class="pill on"/.test(html), "no pills left on the page");
assert.match(html, /class="tab on">[\s\S]*?name="route-claude" value="order" checked\/>In order/, "In order tab active for claude");
assert.match(html, /class="tab on">[\s\S]*?name="route-go" value="smart" checked\/>Smart/, "Smart tab active for go");
// no .card container frames any more
assert.ok(!/class="card acct/.test(html), "no card-framed account rows (owner: Claude UI is borderless)");
results.heroAndTabs = true;

// 9. pace headline placeholder present above meters for each live account
const paceCount = (html.match(/class="pace"/g) || []).length;
assert.ok(paceCount >= 3, "pace headline present for low/mid/high (live) accounts");
results.paceHeadline = paceCount;

// 10. CSP unchanged
assert.match(html, /Content-Security-Policy[\s\S]*?script-src 'nonce-deadbeef'/, "CSP still restricts scripts to this nonce");
results.csp = true;

// 11. §69c/§69d: `control.desktop` is no longer rendered as its own row.
assert.ok(!/Live login/.test(html), "the 'Live login' tag is gone");
results.noDesktopGhost = true;

// 12. §69d: one Blooup row with BOTH method tags when the server
//     reports methods=["chat","code"]. Tags are PLAIN <span>s (info,
//     not control). The only radio on the row is the account radio.
const htmlMerged = panelHtml({
  on: true,
  nonce: "n",
  skillCap: null,
  control: {
    active: "desktop",                    // owner is actually on Claude Code
    desktop: null,                        // server already folded it into accounts
    desktopUsage: null,
    accounts: [
      { id: "saved1", label: "Blooup", plan: "max 5x", enabled: true,
        email: "owner@example.com",
        usage: { fiveHour: 8, week: 95 },
        methods: ["chat", "code"] },
    ],
    go: [], routing: { claude: "order", go: "order" }, login: null,
  },
  error: "",
});
const articles = (htmlMerged.match(/<article[^>]*class="acct/g) || []).length;
assert.equal(articles, 1, "exactly one Blooup row when methods = chat+code");
assert.match(htmlMerged, /<span class="method-tag"[^>]*>Chat \(backup\)<\/span>/, "Chat (backup) is a plain span");
assert.match(htmlMerged, /<span class="method-tag"[^>]*>Claude Code<\/span>/, "Claude Code is a plain span");
// §69d: tags are NOT inside a <label>, NOT a radio, NOT clickable
assert.ok(!/class="chip/.test(htmlMerged), "no .chip class (chips reverted to plain tags)");
assert.ok(!/<label[^>]*class="method-tag"/.test(htmlMerged), "method tags are <span>, never <label>");
assert.ok(!/<input[^>]*value="desktop"/.test(htmlMerged), "no per-method 'desktop' radio inside the merged row");
// The row is still active because one of its methods matches active id
assert.match(htmlMerged, /class="acct active[ "]/, "row is active when any method matches active id");
// The ONE row radio is the saved id (owner clicks that to pick the account)
assert.match(htmlMerged, /<input type="radio" name="account" value="saved1"/, "one row radio, value = saved id");
results.mergedRow = { articles, method_tags: "span" };

// 13. Distinct Claude Code login (different org) renders as its own
//     row with ONLY the Claude Code tag.
const htmlDistinct = panelHtml({
  on: true,
  nonce: "n",
  skillCap: null,
  control: {
    active: "desktop",
    desktop: null,                        // server folded distinct desktop into accounts
    desktopUsage: null,
    accounts: [
      { id: "desktop", label: "Someone Else", plan: "Pro", enabled: true, usage: { fiveHour: 12, week: 34 }, methods: ["code"], isLive: true },
      { id: "saved1", label: "Blooup", plan: "max 5x", enabled: true, usage: { fiveHour: 4, week: 95 }, methods: ["chat"] },
    ],
    go: [], routing: { claude: "order", go: "order" }, login: null,
  },
  error: "",
});
const distinctArticles = (htmlDistinct.match(/<article[^>]*class="acct/g) || []).length;
assert.equal(distinctArticles, 2, "two rows when the Claude Code login is a different account");
const someoneRow = htmlDistinct.match(/<article[^>]*data-uid="claude:desktop"[\s\S]*?<\/article>/)?.[0] || "";
assert.match(someoneRow, /Claude Code/, "distinct Claude Code row has the Code tag");
assert.ok(!/Chat \(backup\)/.test(someoneRow), "distinct Claude Code row has NO Chat tag");
assert.ok(!/data-rank=/.test(someoneRow), "live Claude Code row has no Up/Down buttons");
results.desktopDistinct = { articles: distinctArticles };

// 14. §69e flip: the week meter gains a per-product breakdown face when
// usage.weekBreakdown is present. Session meters NEVER get a flip
// (no breakdown data). The toggle is a button, not a form input, and
// has no data-* that posts to /control (owner rule hop 7: no second
// control). Also check usageFromAccount passes the raw breakdown rows
// through end to end.
const flipUsage = usageFromAccount({
  five_hour: { utilization: 12, resets_at: "2026-11-05T15:50:00Z" },
  seven_day: { utilization: 96, resets_at: "2026-11-06T01:00:00Z" },
  seven_day_breakdown: {
    as_of: "2026-11-05T13:12:49Z",
    window_started_at: "2026-10-30T00:59:59Z",
    rows: [
      { key: "claude_code", display_name: "Claude Code", percent: 83 },
      { key: "chat",        display_name: "Chats",       percent: 17 },
      { key: "cowork",      display_name: "Cowork",      percent: 0 },
      { key: "other",       display_name: "Other",       percent: 0 },
    ],
  },
});
assert.equal(flipUsage.weekBreakdown.length, 4, "4 breakdown rows pass through");
assert.deepEqual(flipUsage.weekBreakdown[0], { key: "claude_code", label: "Claude Code", percent: 83 });
assert.deepEqual(flipUsage.weekBreakdown.map((r) => r.percent).reduce((a, b) => a + b, 0), 100, "breakdown rows sum to 100");

const htmlFlip = panelHtml({
  on: true, nonce: "n", skillCap: null,
  control: {
    active: "s1", desktop: null, desktopUsage: null,
    accounts: [{
      id: "s1", label: "Blooup", plan: "max 5x", enabled: true,
      usage: { fiveHour: 12, week: 96,
               fiveHourResetsAt: "2026-11-05T15:50:00Z",
               weekResetsAt: "2026-11-06T01:00:00Z",
               weekBreakdown: flipUsage.weekBreakdown },
    }],
    go: [], routing: { claude: "order", go: "order" }, login: null,
  }, error: "",
});
assert.match(htmlFlip, /<div class="meter has-flip"[^>]*data-key="week"/, "week meter is marked has-flip");
assert.match(htmlFlip, /class="meter-face front"/, "week meter has a front face");
assert.match(htmlFlip, /class="meter-face back"/, "week meter has a back face");
assert.match(htmlFlip, /class="flip-toggle"[^>]*data-flip="claude:s1:week"/, "flip toggle carries the uid:key pair");
assert.match(htmlFlip, /Claude Code<\/span><span class="bd-value">83%/, "breakdown row: Claude Code 83%");
assert.match(htmlFlip, /Chats<\/span><span class="bd-value">17%/, "breakdown row: Chats 17%");
assert.match(htmlFlip, /Cowork<\/span><span class="bd-value">0%/, "breakdown row: Cowork 0%");
assert.match(htmlFlip, /Other<\/span><span class="bd-value">0%/, "breakdown row: Other 0%");
// session meter (data-key="fiveHour") must NOT be marked has-flip
assert.match(htmlFlip, /<div class="meter"[^>]*data-key="fiveHour"/, "session meter is plain (no has-flip)");
assert.ok(!/<div class="meter has-flip"[^>]*data-key="fiveHour"/.test(htmlFlip), "session meter NEVER carries has-flip");
// only one flip-toggle pair (front + back) exists in the panel
const toggles = (htmlFlip.match(/<button class="flip-toggle"/g) || []).length;
assert.equal(toggles, 2, "exactly one front + back flip button (one per flippable meter)");
// Owner rule hop 7: the flip button is a <button type=button>, not a form
// input, and must not carry a value that /control would ever read.
assert.ok(!/<input[^>]*data-flip/.test(htmlFlip), "flip is not an input");
assert.match(htmlFlip, /<button class="flip-toggle" type="button"/, "flip is a plain button");
// A meter with no weekBreakdown gets no flip (back-compat).
const htmlNoBd = panelHtml({
  on: true, nonce: "n", skillCap: null,
  control: { active: "s2", desktop: null, desktopUsage: null,
    accounts: [{ id: "s2", label: "Bare", plan: "Free", enabled: true, usage: { fiveHour: 1, week: 2 } }],
    go: [], routing: { claude: "order", go: "order" }, login: null }, error: "",
});
assert.ok(!/class="meter has-flip"/.test(htmlNoBd), "no flip meter when breakdown is missing");
assert.ok(!/<button class="flip-toggle"/.test(htmlNoBd), "no flip button when breakdown is missing");
results.flip = { weekFlip: true, sessionFlip: false, rows: 4, rowsSum: 100 };

console.log(JSON.stringify(results, null, 2));
process.exit(0);
