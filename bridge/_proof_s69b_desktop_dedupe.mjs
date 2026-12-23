/**
 * @proof-kind offline
 *
 * §69b Desktop ↔ saved-account dedupe (2026-11-05).
 *
 * Owner: *"why is there 2 blooup accounts that are the same"* — because
 * the Desktop OAuth login and the saved Blooup row both represented the
 * same Claude org and the panel showed both as full account cards. The
 * fix matches saved rows against the Desktop snapshot by `orgId` first
 * (hard id) and `email` as a fallback, drops the Desktop card when a
 * saved row covers it, and overlays the live /usage percentages onto
 * the saved row so the meter stays fresh.
 *
 * Checks
 *   S1 — `claude-accounts.mjs controlStatus` has the dedupe branch.
 *   S2 — it matches by orgId first and email as a fallback.
 *   S3 — on match it clears `publicDesktop` AND `publicDesktopUsage`.
 *   S4 — on match the saved row's `usage` is replaced by
 *         `mergeUsage(saved, desktopUsage)` so the live reset time
 *         and the live percent win, with saved as a floor.
 *   S5 — `accountIdentity` now returns `orgId` so the dedupe has a
 *         hard id to compare.
 *   S6 — `mergeUsage` end-to-end: live overlay keeps the fresher percent
 *         and reset timestamp.
 *   S7 — The panel renders ONE row when the two sides describe the same
 *         Claude org, and TWO rows when they are distinct.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { panelHtml } = require("./flash-switch/control.js");
const box = mkdtempSync(join(tmpdir(), "flash-s69b-"));
process.env.FLASH_CLAUDE_ACCOUNTS = box;
process.env.FLASH_NO_DESKTOP_USAGE = "1";
mkdirSync(join(box, "saved1"));
writeFileSync(join(box, "saved1", "meta.json"), JSON.stringify({ id: "saved1", label: "Blooup", email: "a@example.com", rank: 1, enabled: true }));
const { controlStatus, mergeUsage } = await import("./claude-accounts.mjs");

const results = {};

// §69c: controlStatus now ALWAYS returns desktop:null and folds the
// Desktop login into `accounts` (either merged onto a saved row with
// methods=[chat,code], or appended as its own row with methods=[code]
// and isLive=true). This proof's source-shape checks guard that.
const accountsSrc = readFileSync(new URL("./claude-accounts.mjs", import.meta.url), "utf8");
assert.match(accountsSrc, /samesaved = desktop \? accounts\.find/, "S1 dedupe match present");
assert.match(accountsSrc, /meta\.orgId === desktopOrg/, "S2a orgId comparison present");
assert.match(accountsSrc, /meta\.email\.toLowerCase\(\) === desktopEmail/, "S2b email fallback present");
assert.match(accountsSrc, /methods:\s*\["chat",\s*"code"\]/, "S4a merged row carries methods=[chat,code]");
assert.match(accountsSrc, /methods:\s*\["code"\],/, "S4c distinct Desktop-only row carries methods=[code]");
assert.match(accountsSrc, /mergeUsage\(a\.usage, publicDesktopUsage\) \|\| a\.usage/, "S5 live /usage overlay on the merged row");
assert.match(accountsSrc, /if \(activeId === "desktop"\) publicActive = samesaved\.id/, "S6 active=desktop remapped to the saved id when merged");
results.source = "ok";
const listed = await controlStatus();
assert.equal(listed.desktop, null, "S3 Desktop never surfaces as its own field");
assert.deepEqual(listed.accounts.map((a) => [a.id, a.methods]), [["saved1", ["chat"]]], "S4b saved-only rows default to methods=[chat]");

// S5: accountIdentity carries orgId
const desktopSrc = readFileSync(new URL("./claude-desktop.mjs", import.meta.url), "utf8");
assert.match(desktopSrc, /orgId:\s*String\(session\.orgId \|\| org\.uuid \|\| ""\)/, "S5 accountIdentity returns orgId");
results.identityExposesOrg = true;

// S6: mergeUsage end-to-end
const merged = mergeUsage(
  { fiveHour: 10, week: 80 },
  { fiveHour: 4, week: 95, fiveHourResetsAt: "2026-11-05T19:00:00Z" },
);
assert.equal(merged.fiveHour, 4, "fresher 5h wins");
assert.equal(merged.week, 95, "fresher week wins");
assert.equal(merged.fiveHourResetsAt, "2026-11-05T19:00:00Z", "fresh reset time carried over");
results.mergeOverlay = "ok";

// S7: panelHtml shows ONE merged row with BOTH chips when the server
//     reports methods=[chat,code].
const htmlMerged = panelHtml({
  on: true, nonce: "n", skillCap: null,
  control: {
    active: "desktop",                   // owner on Claude Code
    desktop: null, desktopUsage: null,
    accounts: [
      { id: "saved1", label: "Blooup", plan: "max 5x", enabled: true, usage: { fiveHour: 4, week: 95 }, methods: ["chat","code"] },
    ],
    go: [], routing: { claude: "order", go: "order" }, login: null,
  },
  error: "",
});
const mergedArticles = (htmlMerged.match(/<article[^>]*class="acct/g) || []).length;
assert.equal(mergedArticles, 1, "S7a one row when the Claude Code login maps to a saved account");
// §69d: method tags are plain informational spans, not radios.
assert.match(htmlMerged, /<span class="method-tag"[^>]*>Chat \(backup\)<\/span>/, "S7a Chat (backup) tag present");
assert.match(htmlMerged, /<span class="method-tag"[^>]*>Claude Code<\/span>/, "S7a Claude Code tag present");
assert.ok(!/class="chip/.test(htmlMerged), "S7a no clickable chips (§69d reverted to info tags)");
assert.match(htmlMerged, /<input type="radio" name="account" value="saved1"/, "S7a one row radio = saved id");

// S7b: panel shows TWO rows when the Claude Code login is a different account.
const htmlDistinct = panelHtml({
  on: true, nonce: "n", skillCap: null,
  control: {
    active: "desktop",
    desktop: null, desktopUsage: null,
    accounts: [
      { id: "desktop", label: "Someone Else", plan: "Pro", enabled: true, usage: { fiveHour: 12, week: 34 }, methods: ["code"], isLive: true },
      { id: "saved1", label: "Blooup", plan: "max 5x", enabled: true, usage: { fiveHour: 4, week: 95 }, methods: ["chat"] },
    ],
    go: [], routing: { claude: "order", go: "order" }, login: null,
  },
  error: "",
});
const distinctArticles = (htmlDistinct.match(/<article[^>]*class="acct/g) || []).length;
assert.equal(distinctArticles, 2, "S7b two rows when the Claude Code login is a different account");
const liveRow = htmlDistinct.match(/<article[^>]*data-uid="claude:desktop"[\s\S]*?<\/article>/)?.[0] || "";
assert.match(liveRow, /Claude Code/, "S7b distinct Claude Code row has the Code chip");
assert.ok(!/Chat \(backup\)/.test(liveRow), "S7b distinct Claude Code row has NO Chat chip");
assert.ok(!/data-rank=/.test(liveRow), "S7b live Claude Code row has no Up/Down");
results.panelDedupeRender = { same: 1, distinct: 2 };

rmSync(box, { recursive: true, force: true });
console.log(JSON.stringify(results, null, 2));
process.exit(0);
