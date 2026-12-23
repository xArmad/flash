#!/usr/bin/env node
/**
 * @proof-kind offline
 *
 * §68 proof — one row per Claude account, plan re-read, dead login marked.
 * Pure functions + a temp accounts dir; no network, no live account touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { findSavedAccount } from "./claude-login.mjs";
import { authStatus } from "./claude-accounts.mjs";
import { pickAccount } from "./routing.mjs";

const require = createRequire(import.meta.url);
const { panelHtml } = require("./flash-switch/control.js");
let pass = true;
const check = (name, ok, detail = "") => { if (!ok) pass = false; console.log(`[${ok ? "OK  " : "FAIL"}] ${name}${detail ? "\n       " + detail : ""}`); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-s68-"));
const put = (id, meta) => { fs.mkdirSync(path.join(dir, id)); fs.writeFileSync(path.join(dir, id, "meta.json"), JSON.stringify({ id, ...meta })); };
put("old00001", { email: "owner@example.com", plan: "Free" });            // legacy, no orgId
put("new00002", { email: "other@x.com", orgId: "org-B", plan: "Pro" });

check("D1 legacy row matched by email when it has no org id", findSavedAccount(dir, { orgId: "org-A", email: "Owner@Example.com" })?.id === "old00001");
check("D2 row with org id matched by org id", findSavedAccount(dir, { orgId: "org-B", email: "" })?.id === "new00002");
check("D3 different account -> no match (new row)", findSavedAccount(dir, { orgId: "org-C", email: "c@x.com" }) === null);
check("D4 same email but different org id -> separate row", findSavedAccount(dir, { orgId: "org-Z", email: "other@x.com" }) === null);
check("D5 missing dir -> null", findSavedAccount(path.join(dir, "nope"), { orgId: "x" }) === null);

const e403 = new Error('Claude account lookup failed (403): {"type":"error","error":{"type":"permission_error","message":"Invalid authorization"');
check("A1 403 from accountIdentity counts as signed out", authStatus(e403) === 403);
check("A2 usage error with .status 401 counts", authStatus(Object.assign(new Error("Claude usage lookup failed"), { status: 401 })) === 401);
check("A3 500 / network error does not", authStatus(new Error("Claude account lookup failed (500): x")) === 0 && authStatus(new TypeError("fetch failed")) === 0);

// The bug as it stood: in-order routing picks rank 100 (the dead Free row) first.
const rows = [
  { id: "free", rank: 100, enabled: true, usage: { fiveHour: 18, week: 22 }, signedOut: true },
  { id: "max", rank: 101, enabled: true, usage: { fiveHour: 13, week: 94 } },
];
// 74d moved the signed-out filter into pickAccount itself, so the raw rows already skip the dead row.
check("R1 in-order never picks the signed-out rank-100 row", pickAccount(rows, "order")?.id === "max");
check("R2 after: signed-out rows filtered out, picks the live one", pickAccount(rows.filter((r) => !r.signedOut), "order")?.id === "max");

const html = panelHtml({ on: true, nonce: "n", error: "", control: { active: "max", accounts: [
  { id: "free", label: "Blooup", plan: "Free", signedOut: true, usage: { fiveHour: 18, week: 22 } },
  { id: "max", label: "Blooup", plan: "max 5x", usage: { fiveHour: 13, week: 94 } },
] } });
// §69 redesign: the per-account meter text and badges moved out of one flat
// label into a card with a usage summary and per-window bars. A signed-out
// row shows a "Signed out — click Sign in to renew" summary and renders no
// meter bars (the stale 18%/22% stays off the panel). A live row still
// prints the per-window percentages, in the summary line and inside
// each `.meter` element.
const freeCard = html.match(/<article[^>]*data-uid="claude:free"[\s\S]*?<\/article>/)?.[0] || "";
const maxCard = html.match(/<article[^>]*data-uid="claude:max"[\s\S]*?<\/article>/)?.[0] || "";
// §69b: the inline a11y chip "5h 13% · week 94%" moved into each meter's
// own .meter-value element (same percent text, just one per window). A
// signed-out row shows "Signed out — Sign in to renew" and renders no
// meters. A live row still carries both percentages in meter-values plus
// the correctly coloured fill widths.
check("P1 panel says signed out instead of the stale meter",
  /Signed out\s*—\s*Sign in to renew/.test(freeCard) &&
  !/18% used/.test(freeCard) && !/class="meters"/.test(freeCard));
check("P2 live row keeps its meter",
  /13% used/.test(maxCard) &&
  /94% used/.test(maxCard) &&
  /class="fill [a-z]+"[^>]*width:13%/.test(maxCard) &&
  /class="fill [a-z]+"[^>]*width:94%/.test(maxCard));

const src = fs.readFileSync(new URL("./claude-login.mjs", import.meta.url), "utf8");
check("S1 storeSignIn reuses the saved id", /const existing = findSavedAccount\(dir, \{ orgId: session\.orgId, email: identity\.email \}\);\s*const id = existing\?\.id \|\| randomUUID/.test(src));

fs.rmSync(dir, { recursive: true, force: true });
console.log(pass ? "PASS" : "FAIL");
process.exit(pass ? 0 : 1);
