/**
 * Saved Claude accounts for the Flash panel.
 *
 * Two kinds share one list, one radio and one routing policy (§84):
 *   chat — the Claude website login (Cookies copy or session.bin). Used for
 *          the website backup and account identity; the API path's OAuth lives
 *          in bridge/state/credentials.json (credentials.mjs), not in this jar.
 *   api  — an Anthropic Console API key in key.bin (Windows-protected). Sent
 *          as x-api-key to the same Messages API and billed per token. It is
 *          a saved account like any other: rank, enable, select, fail over.
 * The panel shows both; routing (off / in order / smart) walks both.
 * OpenCode Go keys are their own accounts (go-accounts.mjs).
 * "Follow Desktop" is only a leftover for a machine that still has the
 * Store app signed in. Flash does not need that app open, and it does
 * not swap Desktop's files.
 *
 * meta.json holds the name and plan. It does not hold the cookie or the key.
 * The Go key is never written to a log; neither is a Claude key.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  accountIdentity,
  accountPaths,
  accountUsable,
  accountUsage,
  activeAccountId,
  clearSessionCache,
  hasClaudeLogin,
  loadAccountSessionAsync,
  loadLiveDesktopSessionAsync,
  snapshotLiveCookies,
} from "./claude-desktop.mjs";
import { findSavedAccount, loginStatus, startSignIn } from "./claude-login.mjs";
import { WINDOW_LABELS, cooldownUntil, cooling, effectiveUsed, exhaustedWindow, isUnfundedKey, limitHit, limitNotice, limitResetAtForModel, nextAccountAfterLimit, otherAccounts, pickAccount, tightest } from "./routing.mjs";
import { SNAPSHOT_FILE as MODELS_SNAPSHOT_PATH } from "./claude-models.mjs";
import { writeJsonFile } from "./atomic-json.mjs";
import { clearSecretCache, protectText, unprotectTextAsync } from "./claude-secret.mjs";
import { accountDir, isAccountId } from "./account-ids.mjs";
import {
  addGoAccount,
  forgetGoAccount,
  listGoAccounts,
  moveGo,
  refreshGoSoon,
  routingStatus,
  setGoEnabled,
  setRoutingMode,
  useGoAccount,
} from "./go-accounts.mjs";


function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** §84: one list, two kinds. A row without a kind is a website login (all rows before §84). */
function accountKind(meta) {
  return meta?.kind === "api" ? "api" : "chat";
}

function publicAccount(meta) {
  const usage = meta.usage || null;
  return {
    id: meta.id,
    kind: accountKind(meta),
    // §84: an API key is identified by its last four characters in the panel.
    // The key itself never leaves key.bin.
    tail: String(meta.tail || ""),
    label: meta.label,
    displayName: meta.displayName,
    plan: meta.plan,
    email: meta.email || "",
    savedAt: meta.savedAt,
    rank: Number(meta.rank) || 100,
    enabled: meta.enabled !== false,
    signedOut: meta.signedOut === true,
    usage,
    // §69r 2026-11-06 — the burn-rate estimator was losing its history
    // every time the webview was destroyed (Cursor evicts panel state on
    // close). Owner (15:58 local): *"why does it say 'measuring burn
    // rate' for a long a time and i have to come back to see where it's
    // at"*. Carry the server-recorded usage history onto each row so the
    // panel can seed its hist on open and show a rate immediately.
    usageHistory: Array.isArray(meta.usageHistory) ? meta.usageHistory : [],
    // §69s 2026-11-07 — ground-truth input-token limit per model, captured
    // from every real Anthropic response via recordAnthropicLimits(). The
    // context-usage popover hijack uses this to show "Anthropic limit for
    // Opus 4.7: 1,000,000 input" as a cross-check on whatever denominator
    // Cursor's api2.cursor.sh server shows (which is opaque to the
    // client). Null-safe: pre-§69s installs have no field and the hijack
    // falls back to a static 200K baseline for the Claude family.
    anthropicLimits: meta.anthropicLimits && typeof meta.anthropicLimits === "object"
      ? meta.anthropicLimits : null,
    // §74d: set when a turn on this account hit its limit; routing skips it
    // until then even if a usage poll reads lower (routing.mjs cooling).
    exhaustedUntil: meta.exhaustedUntil || null,
    // §179: a scoped mark ("fable") benches the row for that model only
    exhaustedScope: typeof meta.exhaustedScope === "string" && meta.exhaustedScope ? meta.exhaustedScope : null,
    // §88: why an API key is benched ("unfunded" = Anthropic said out of
    // credit; it is re-checked every few minutes until it serves again)
    limitReason: accountKind(meta) === "api" && typeof meta.limitReason === "string" ? meta.limitReason : null,
    used: tightest(usage),
    // §86: what a Console key has cost (USD, from every response's usage
    // priced with claude-models.mjs FAMILY_FACTS) and the per-minute room
    // Anthropic reported on its last answer. A subscription row has none.
    spend: accountKind(meta) === "api" ? spendSummary(meta.spend) : null,
    apiRoom: accountKind(meta) === "api" && meta.apiRoom && typeof meta.apiRoom === "object" ? meta.apiRoom : null,
  };
}

// ----- §86: API-key spend ledger ---------------------------------------------
// meta.spend = { days: { "2026-11-10": { usd, requests, inputTokens, outputTokens } }, byModel: { id: usd } }
// Days older than 62 are dropped; the month figure is the sum of the current
// calendar month's days (local time, like the census).
function localDayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function spendSummary(spend) {
  const days = spend && typeof spend === "object" && spend.days && typeof spend.days === "object" ? spend.days : {};
  const today = localDayKey();
  const month = today.slice(0, 7);
  let usdToday = 0; let usdMonth = 0; let requestsToday = 0;
  for (const [day, row] of Object.entries(days)) {
    const usd = Number(row?.usd) || 0;
    if (day === today) { usdToday += usd; requestsToday += Number(row?.requests) || 0; }
    if (day.startsWith(month)) usdMonth += usd;
  }
  return { usdToday: Number(usdToday.toFixed(4)), usdMonth: Number(usdMonth.toFixed(4)), requestsToday, byModel: spend?.byModel && typeof spend.byModel === "object" ? spend.byModel : {} };
}

/**
 * §86: record one API-key response. `usage` is Anthropic's message usage
 * (input_tokens, output_tokens, cache_read_input_tokens,
 * cache_creation_input_tokens); `room` the rate-limit headers' remaining
 * figures, kept as the latest. Fire-and-forget from the transport.
 */
export async function noteClaudeApiSpend(id, { model, usage, room } = {}) {
  if (!id || !usage || typeof usage !== "object") return null;
  const { factsFor } = await import("./claude-models.mjs");
  const facts = factsFor(model);
  const input = Number(usage.input_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  const cacheRead = Number(usage.cache_read_input_tokens) || 0;
  const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
  const cost = facts.cost
    ? (input * facts.cost.input + output * facts.cost.output + cacheRead * facts.cost.cacheRead + cacheWrite * facts.cost.cacheWrite) / 1_000_000
    : 0;
  const day = localDayKey();
  writeMeta(id, (row) => {
    const spend = row.spend && typeof row.spend === "object" ? row.spend : {};
    const days = spend.days && typeof spend.days === "object" ? { ...spend.days } : {};
    const cutoff = new Date(Date.now() - 62 * 86_400_000);
    for (const key of Object.keys(days)) if (new Date(`${key}T00:00:00`) < cutoff) delete days[key];
    const today = days[day] && typeof days[day] === "object" ? days[day] : { usd: 0, requests: 0, inputTokens: 0, outputTokens: 0 };
    days[day] = {
      usd: Number(((Number(today.usd) || 0) + cost).toFixed(6)),
      requests: (Number(today.requests) || 0) + 1,
      inputTokens: (Number(today.inputTokens) || 0) + input + cacheRead + cacheWrite,
      outputTokens: (Number(today.outputTokens) || 0) + output,
    };
    const byModel = spend.byModel && typeof spend.byModel === "object" ? { ...spend.byModel } : {};
    if (model) byModel[model] = Number(((Number(byModel[model]) || 0) + cost).toFixed(6));
    const next = { spend: { days, byModel } };
    if (room && typeof room === "object") next.apiRoom = { ...room, at: new Date().toISOString() };
    return next;
  });
  return { cost, priced: Boolean(facts.cost) };
}

/** §74d: a parsed meta.json Flash could have written (else the row is skipped). */
function validMeta(meta) {
  return Boolean(meta && typeof meta === "object" && typeof meta.id === "string" && meta.id
    && (meta.rank === undefined || Number.isFinite(Number(meta.rank))));
}

// §69r 2026-11-06 — rolling usage history, per saved Claude account,
// persisted to meta.json so a cold panel open already has samples for
// the Theil-Sen regression.
//
// Shape: `[[tMs, fiveHourExact|null, weekExact|null], ...]` ascending t.
// Numeric tuple rather than object keys so the JSON is tiny — 500 entries
// × 3 numbers ≈ 10 KB per account instead of ~40 KB with field names.
//
// Caps match the webview's in-memory ring: 24 h of samples, 500 points
// max. At the refresh cadence (every ~60 s) that holds ~24 h cleanly.
const USAGE_HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const USAGE_HISTORY_MAX_SAMPLES = 500;
// Dedupe threshold so a long idle run doesn't fill the ring with
// identical samples. If the fraction has not moved by >= 0.0005 AND the
// prior sample is < 2 min old, replace it in place.
const USAGE_HISTORY_EPSILON = 0.0005;
const USAGE_HISTORY_REPLACE_WITHIN_MS = 2 * 60 * 1000;

function nearlyEqual(a, b) {
  if (a == null || b == null) return a == null && b == null;
  return Math.abs(Number(a) - Number(b)) < USAGE_HISTORY_EPSILON;
}

export function appendUsageHistory(prior, usage, now = Date.now()) {
  const buf = Array.isArray(prior) ? prior.slice() : [];
  const five = usage?.fiveHourExact == null ? null : Number(usage.fiveHourExact);
  const week = usage?.weekExact == null ? null : Number(usage.weekExact);
  // A refresh that failed to produce either exact value is skipped —
  // writing `[t, null, null]` would poison the regression with a fake
  // zero sample.
  if (!Number.isFinite(five) && !Number.isFinite(week)) return buf;
  const sample = [now, Number.isFinite(five) ? five : null, Number.isFinite(week) ? week : null];
  const last = buf.length ? buf[buf.length - 1] : null;
  if (last && now - last[0] < USAGE_HISTORY_REPLACE_WITHIN_MS
      && nearlyEqual(last[1], sample[1]) && nearlyEqual(last[2], sample[2])) {
    // Replace the last sample in place — the number didn't move, but we
    // still want the latest timestamp so dedupe keeps collapsing idle time.
    buf[buf.length - 1] = sample;
  } else {
    buf.push(sample);
  }
  const cutoff = now - USAGE_HISTORY_MAX_AGE_MS;
  let drop = 0;
  while (drop < buf.length && buf[drop][0] < cutoff) drop += 1;
  if (drop > 0) buf.splice(0, drop);
  if (buf.length > USAGE_HISTORY_MAX_SAMPLES) {
    buf.splice(0, buf.length - USAGE_HISTORY_MAX_SAMPLES);
  }
  return buf;
}

export function listSavedAccounts() {
  const { dir } = accountPaths();
  if (!existsSync(dir)) return [];
  const accounts = [];
  for (const id of readdirSync(dir)) {
    const metaPath = join(dir, id, "meta.json");
    if (!existsSync(metaPath)) continue;
    const meta = readJson(metaPath, null);
    if (validMeta(meta)) accounts.push(publicAccount(meta));
  }
  accounts.sort((a, b) => a.rank - b.rank || String(a.label).localeCompare(String(b.label)));
  return accounts;
}

// §69n 2026-11-06 — "hot provider" signal from the workbench renderer.
//
// Owner: *"if I change a model that's opencode for example, it will hot
// update to that provider limits and same with the flash extension for
// it's 1-liner but on hover, it should show both in its ascii thing"*.
//
// The IIFE that hijacks Cursor's native usage footer lives in the renderer
// and can see the composer's model-picker button. When that picker shows
// an OpenCode-routed model (Qwen, Deepseek, GPT, Grok, Kimi, etc.), the
// IIFE POSTs { provider: "go" } to /control/hot. The pill in the
// extension host cannot read the composer DOM through any public vscode
// API, so it reads this value back from /control to keep the 1-liner in
// sync with whichever provider the next chat message will spend on.
//
// TTL: 120 s. Longer than the extension's 15 s refresh so one slow network
// tick does not drop the pill back to Claude mid-chat; short enough that
// an idle laptop lid-close does not strand a stale "go" reading forever.
// On expiry the field becomes null and `activePair` falls back to its
// prior Claude-only behaviour (safest default — the Claude accounts are
// the ones with real rate caps).
let hotProviderState = { provider: null, at: 0 };
const HOT_TTL_MS = 120000;

function hotProviderNow() {
  if (!hotProviderState.provider) return null;
  if (Date.now() - hotProviderState.at > HOT_TTL_MS) return null;
  return hotProviderState.provider;
}

function setHotProvider(provider) {
  if (provider !== "claude" && provider !== "go") {
    return { ok: false, error: "provider must be 'claude' or 'go'" };
  }
  hotProviderState = { provider, at: Date.now() };
  return { ok: true, hot: provider, ttlMs: HOT_TTL_MS };
}

// §86: the Claude model list as last fetched from Anthropic (claude-models.mjs,
// written by _sync_claude_models.mjs). The panel shows it and offers a refresh.
function claudeModelsSnapshot() {
  const row = readJson(MODELS_SNAPSHOT_PATH, null);
  if (!row || typeof row !== "object" || !Array.isArray(row.models) || !row.models.length) return null;
  return { at: String(row.at || ""), source: String(row.source || ""), count: row.models.length, models: row.models.map((m) => ({ id: m.id, displayName: m.displayName || "", contextWindow: m.contextWindow, maxTokens: m.maxTokens, cost: m.cost || null })), synced: row.synced || null };
}

export async function controlStatus({ fresh = false } = {}) {
  const pending = Promise.all([refreshClaudeSoon(), refreshGoSoon(), warmDesktop(), warmDesktopUsage()]);
  if (fresh) await Promise.all([refreshClaudeSoon(), refreshGoSoon(), warmDesktopUsage(true)]);
  else void pending;
  const accounts = overlayClaude(listSavedAccounts());
  const go = listGoAccounts();
  // §69c 2026-11-05 — owner: *"bro the dupe blooup account is still an
  // issue, the method used to get the account should NOT show seperately,
  // if anything it should say that chat (the backup) + claude code is
  // avaliable for this account"*.
  //
  // The two rows were never two accounts — they were two login METHODS
  // for the same Claude account:
  //   - "chat" = the saved website session cookies (sessionKey), used by
  //     the Messages API fallback. This is the backup in the owner's
  //     words. In Flash state this is a row in `claude-accounts/<id>/`.
  //   - "code" = the transport OAuth in `auth.json`, imported from the
  //     Desktop cache when absent or expired (§106). In Flash state this is
  //     the `desktop` snapshot cached from `/api/account` on that OAuth.
  //
  // One Claude account can carry one or both methods. The panel now shows
  // one row per account with tags for the methods available. The dedupe
  // matches by orgId first (hard id), then by email as a fallback for a
  // legacy saved row that was written before §69b started saving orgId.
  const desktop = desktopCache.value;
  const desktopEmail = desktop?.email ? desktop.email.toLowerCase() : "";
  const desktopOrg = desktop?.orgId || "";
  const samesaved = desktop ? accounts.find((a) => {
    const meta = readJson(join(accountPaths().dir, a.id, "meta.json"), {});
    if (desktopOrg && meta.orgId && meta.orgId === desktopOrg) return true;
    if (desktopEmail && meta.email && meta.email.toLowerCase() === desktopEmail) return true;
    return false;
  }) : null;
  const activeId = activeAccountId();
  let publicDesktopUsage = desktopUsageCache.value;
  let publicActive = activeId;
  let publicAccounts = accounts.map((a) => ({ ...a, methods: a.kind === "api" ? ["api"] : ["chat"] }));
  if (samesaved) {
    // Saved row owns the slot; tag the row with BOTH methods and overlay
    // the live /usage percentages so the meter is fresh when Claude Code
    // is the actual bill payer. If `active = "desktop"`, remap it onto
    // the saved row so the merged row's radio shows as selected; the
    // owner picked "this account", not "this method".
    // §84: an API-key row has no website login to merge with Desktop.
    if (activeId === "desktop") publicActive = samesaved.id;
    publicAccounts = publicAccounts.map((a) => {
      if (a.id !== samesaved.id || a.kind === "api") return a;
      const merged = mergeUsage(a.usage, publicDesktopUsage) || a.usage;
      return { ...a, usage: merged, used: tightest(merged), methods: ["chat", "code"] };
    });
    publicDesktopUsage = null;
  } else if (desktop) {
    // A different Claude org is signed into Claude Code (e.g. owner
    // switched Desktop to a work account). Keep the row, but render it
    // through the normal account flow with a `code`-only method tag and
    // a stable id ("desktop") so routing continues to work.
    publicAccounts = [
      {
        id: "desktop",
        label: desktop.displayName || "Claude Code login",
        displayName: desktop.displayName || "",
        plan: desktop.plan || "",
        email: desktop.email || "",
        rank: 0,                     // float above saved rows; the live
                                     // login is what Claude Code actually
                                     // uses, so it sorts first by default
        enabled: true,
        signedOut: false,
        usage: publicDesktopUsage,
        used: tightest(publicDesktopUsage),
        methods: ["code"],
        // The live Desktop login has no saved directory on disk, so Up/
        // Down and Forget do not apply. The panel suppresses those for
        // rows whose id === "desktop".
        isLive: true,
      },
      ...publicAccounts,
    ];
    publicDesktopUsage = null;
  }
  // §69s-v6 2026-11-07 — mirror the ACTIVE account's anthropicLimits to the
  // top level so the Context Usage overlay (IIFE in the Cursor renderer)
  // can read `/control`.anthropicLimits directly without first joining on
  // `active`. Without this mirror the overlay sees no field at all and
  // falls back to its "unverified / 300K cap" caption even when a real
  // 883K-token Opus 5.5 sample is already on disk proving the 1M beta is
  // live. Picks the active row; falls back to the first account with a
  // non-null anthropicLimits so a mid-restart with `active = "desktop"`
  // still exposes a meaningful limits blob.
  let topAnthropicLimits = null;
  const activeRow = publicAccounts.find((a) => a.id === publicActive)
                 || publicAccounts.find((a) => a.anthropicLimits)
                 || null;
  if (activeRow && activeRow.anthropicLimits) {
    topAnthropicLimits = activeRow.anthropicLimits;
  }
  // Freebuff Desktop usage as last read by the transport or /control/freebuff
  // (freebuff-accounts.mjs). Read from memory only: an offline proof's GET
  // /control must never unlock the vault or start a child process.
  let freebuff = null;
  try {
    const fb = await import("./freebuff-accounts.mjs");
    freebuff = fb.telemetrySnapshot();
  } catch { /* none yet */ }
  return {
    active: publicActive,
    // §69c: `desktop` stays in the payload for backwards compatibility
    // (tests and older clients still look at it) but it is always null
    // from now on — the row is folded into `accounts` so the panel
    // has exactly one list to render.
    desktop: null,
    desktopUsage: publicDesktopUsage,
    accounts: publicAccounts,
    anthropicLimits: topAnthropicLimits,
    go,
    goKey: go.length > 0,
    routing: routingStatus(),
    login: loginStatus(),
    hot: hotProviderNow(),
    claudeModels: claudeModelsSnapshot(), // §86
    freebuff,
  };
}

// Exposed for the proof so a test can drive the TTL without waiting 120 s.
export const _hotProviderInternals = {
  setHotProvider,
  hotProviderNow,
  _reset() { hotProviderState = { provider: null, at: 0 }; },
  _getRaw() { return { ...hotProviderState }; },
  HOT_TTL_MS,
};

// §69o 2026-11-06 — "Open Flash controls on click of the chat strip."
//
// Owner, screenshot + sentence:
//   > clicking it right now takes u to the cursor settings, can u make it
//   > open flash controls page if clicked
//
// The native Cursor footer we hijacked has a click handler on an ancestor
// span that opens Cursor's own settings. Our root span lives inside that
// ancestor; we can't just change its command because it's not a VS Code
// StatusBarItem. We instead intercept the click in the renderer (capture
// phase + stopPropagation), fire a loopback POST /control/open, and the
// extension host — the only side that CAN invoke vscode.commands — picks
// it up via a long-poll on /control/open-wait and runs flash.controls.
//
// Design choices, each with a reason the next agent can audit:
//   - Long-poll not short-poll: click latency < 50 ms (perceived instant)
//     vs the 15 s usage poll. One held conn per extension host.
//   - 25 s server-side timeout: shorter than Windows' TCP keepalive on
//     loopback (no risk of silent reset) and short enough that a fresh
//     poller gets a seat within a reasonable window if a race drops one.
//   - Resolvers in an array: the extension host is the only consumer in
//     practice, but a renderer-side debug tool or a second window could
//     be listening too — resolve all waiters on every signal so none get
//     stranded. `splice` on timeout removes the one that timed out.
//   - No persistence: a click is ephemeral. Dropping the signal on a
//     restart is fine (next click re-fires it).
let pendingOpenResolvers = [];

function signalOpenPanel() {
  const waiters = pendingOpenResolvers;
  pendingOpenResolvers = [];
  for (const resolve of waiters) {
    try { resolve(); } catch { /* resolver can't actually throw */ }
  }
  return { ok: true, delivered: waiters.length };
}

function waitForOpenPanel(timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const resolver = () => {
      if (settled) return;
      settled = true;
      resolve({ open: true });
    };
    pendingOpenResolvers.push(resolver);
    setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = pendingOpenResolvers.indexOf(resolver);
      if (idx >= 0) pendingOpenResolvers.splice(idx, 1);
      resolve({ open: false });
    }, Math.min(60000, Math.max(50, Number(timeoutMs) || 25000)));
  });
}

export const _openSignalInternals = {
  signalOpenPanel,
  waitForOpenPanel,
  _pending() { return pendingOpenResolvers.length; },
  _reset() {
    for (const resolver of pendingOpenResolvers.splice(0)) {
      try { resolver(); } catch {}
    }
  },
};

const usageCache = new Map();
let claudeFlight = null;
let desktopFlight = null;
let desktopUsageFlight = null;
const desktopCache = { at: 0, value: null, ok: false };
const desktopUsageCache = { at: 0, value: null, ok: false };

// A name that loaded stays for five minutes. A failed lookup retries in
// 15 seconds. Stamping the long hold before the lookup returns left the
// panel blank for five minutes after one blip.
export function identityHoldMs(ok) {
  return ok ? 5 * 60 * 1000 : 15 * 1000;
}

function warmDesktop() {
  const hold = identityHoldMs(desktopCache.ok);
  if (desktopCache.at && Date.now() - desktopCache.at < hold) return Promise.resolve(desktopCache.value);
  if (desktopFlight) return desktopFlight;
  // §66f 2026-11-01: loadLiveDesktopSession() is sync and throws when Claude
  // Desktop isn't running (copyCookieDb: "No claude.exe process found"). The
  // old shape called it directly inside setImmediate — a throw there escapes
  // past `resolve()` and hits process.on("uncaughtException") → process.exit(1).
  // On a fresh boot with Desktop closed, the panel's /control poll triggered
  // this every ~8 s and Cursor saw "error decoding response body". Wrapping
  // the sync call in a .then() callback catches the throw into the chain.
  desktopFlight = new Promise((resolve) => {
    setImmediate(() => {
      resolve(
        Promise.resolve()
          .then(() => loadLiveDesktopSessionAsync())
          .then((session) => accountIdentity(session))
          .then((value) => {
            desktopCache.value = value;
            desktopCache.ok = true;
            desktopCache.at = Date.now();
            return value;
          })
          .catch(() => {
            desktopCache.ok = false;
            desktopCache.at = Date.now();
            return desktopCache.value;
          })
          .finally(() => { desktopFlight = null; }),
      );
    });
  });
  return desktopFlight;
}

/**
 * Poll /organizations/{org}/usage for the live Desktop account so the panel
 * can show percentages when the Messages API path is serving turns (that
 * path does not emit the website message_limit events noteClaudeUsage
 * reads). Mirrors warmDesktop: 60 s hold on success, 15 s retry on failure,
 * one in-flight request shared by concurrent callers. A failed poll keeps
 * the last percentage, so a transient hiccup does not blank the meter.
 */
export function warmDesktopUsage(force = false) {
  const hold = desktopUsageCache.ok ? 60 * 1000 : 15 * 1000;
  if (!force && desktopUsageCache.at && Date.now() - desktopUsageCache.at < hold) {
    return Promise.resolve(desktopUsageCache.value);
  }
  if (desktopUsageFlight) return desktopUsageFlight;
  // §66f: same sync-throw-in-setImmediate hazard as warmDesktop. Chain it.
  desktopUsageFlight = new Promise((resolve) => {
    setImmediate(() => {
      resolve(
        Promise.resolve()
          .then(() => loadLiveDesktopSessionAsync())
          .then((session) => accountUsage(session))
          .then((value) => {
            desktopUsageCache.value = mergeUsage(desktopUsageCache.value, value) || value;
            desktopUsageCache.ok = true;
            desktopUsageCache.at = Date.now();
            return desktopUsageCache.value;
          })
          .catch(() => {
            desktopUsageCache.ok = false;
            desktopUsageCache.at = Date.now();
            return desktopUsageCache.value;
          })
          .finally(() => { desktopUsageFlight = null; }),
      );
    });
  });
  return desktopUsageFlight;
}

/**
 * §69s 2026-11-07 — Record Anthropic's ground-truth rate-limit headers
 * onto the ACTIVE Claude account's meta.json, so the Flash panel + the
 * Context Usage popover hijack can display the authoritative input-token
 * limit (200K base, 1M with the beta granted) as a cross-check on the
 * opaque denominator Cursor's server picks.
 *
 * Called fire-and-forget from `claude-desktop.mjs` on every 200 that
 * carries `anthropic-ratelimit-input-tokens-limit`. The caller never
 * awaits — a disk hiccup must not block the user's turn. Silently
 * swallows errors because losing one limit update is cheap (the next
 * response will record it again).
 *
 * Shape persisted (merged under `meta.anthropicLimits`):
 *   inputTokenLimit:   Anthropic-side input-tokens-limit (e.g. 200000 or 1000000)
 *   outputTokenLimit:  Anthropic-side output-tokens-limit
 *   model:             which model id produced this limit (limits can be
 *                       per-model: Opus+beta=1M, Haiku=200K, etc.)
 *   seenAt:            ISO timestamp of the response we observed
 *
 * The previous value is NOT replaced if the new one is less specific —
 * limit stays stable across refreshes, even if a non-Opus call records
 * a lower limit for a different model. We keep the LAST observation PER
 * model so the popover can show the limit for whichever model is now
 * selected.
 */
/**
 * §69s-v5 2026-11-07 — Record one actual request-size observation to
 * meta.json so the overlay can prove 1M is REALLY in flight (not just
 * claimed by Cursor) even on OAT responses that don't carry the
 * `anthropic-ratelimit-input-tokens-limit` header.
 *
 * Owner, 2026-11-07 02:57 local: *"dude im not paying for cursor, idgaf
 * about cursor itself, just the cursor IDE"*. That revealed Flash's
 * routing has been shipping real 1M through `claude-desktop.mjs` →
 * `api.anthropic.com` the whole time — the wire log showed a 307,687-
 * token cache read on Opus 4.7, well above Cursor's 300K hidden cap.
 * The overlay just didn't know because OAT responses don't expose the
 * limit header, so `recordAnthropicLimits` never got called.
 *
 * Fix: observe the request-size itself. Every noteWire call hands us
 * `cacheRead + cacheWrite + inputTokens` for a REAL Anthropic response
 * that succeeded. If that total exceeds 300K on any model, we KNOW the
 * 300K cap is not in effect for this account → real 1M is active →
 * overlay flips to `flash-verified`.
 *
 * Shape persisted (merged under `meta.anthropicLimits.usageObserved`):
 *   byModel[modelId]: {
 *     maxTotalInputTokens: int,  // max (cacheRead+cacheWrite+inputTokens)
 *     maxSampleAt: ISO,          // when we saw it
 *     requestId: string,         // the Anthropic request id
 *   }
 *   lastSampleAt: ISO            // most recent sample across all models
 *
 * Only the MAX per model is kept (not a sliding window) because the
 * question is "has this ever succeeded?", not "what's the average?". A
 * single >300K success is permanent proof the cap isn't applied to this
 * account's OAT path.
 */
export function recordUsageSample({ model, cacheRead, cacheWrite, inputTokens, requestId, at } = {}) {
  const total = Math.max(0, Number(cacheRead) || 0)
              + Math.max(0, Number(cacheWrite) || 0)
              + Math.max(0, Number(inputTokens) || 0);
  if (!(total > 0)) return;
  const activeId = activeAccountId();
  if (!activeId) return;
  const modelId = String(model || "");
  if (!modelId) return;
  try {
    writeMeta(activeId, (meta) => {
      const prior = (meta && typeof meta.anthropicLimits === "object" && meta.anthropicLimits) || {};
      const priorObs = (prior.usageObserved && typeof prior.usageObserved === "object") ? prior.usageObserved : {};
      const byModel = { ...(priorObs.byModel || {}) };
      const priorRow = byModel[modelId];
      // Only update on a new maximum. Equal-value callers would just
      // overwrite the timestamp — skip those to minimise disk writes on
      // a steady-state keepalive pattern. (§74d: null = no write at all;
      // `{}` used to rewrite the file anyway.)
      if (priorRow && Number(priorRow.maxTotalInputTokens) >= total) return null;
      byModel[modelId] = {
        maxTotalInputTokens: total,
        maxSampleAt: new Date(Number.isFinite(Number(at)) ? Number(at) : Date.now()).toISOString(),
        requestId: String(requestId || ""),
      };
      return {
        anthropicLimits: {
          ...prior,
          usageObserved: {
            byModel,
            lastSampleAt: new Date().toISOString(),
          },
        },
      };
    });
  } catch { /* best-effort */ }
}

export function recordAnthropicLimits({ inputTokenLimit, outputTokenLimit, model, at } = {}) {
  if (!Number.isFinite(Number(inputTokenLimit)) || Number(inputTokenLimit) <= 0) return;
  const activeId = activeAccountId();
  if (!activeId) return;
  const limitRow = {
    inputTokenLimit: Number(inputTokenLimit),
    outputTokenLimit: Number.isFinite(Number(outputTokenLimit)) ? Number(outputTokenLimit) : undefined,
    model: String(model || ""),
    seenAt: new Date(Number.isFinite(Number(at)) ? Number(at) : Date.now()).toISOString(),
  };
  try {
    writeMeta(activeId, (meta) => {
      const prior = (meta && typeof meta.anthropicLimits === "object" && meta.anthropicLimits) || {};
      // Keep the most-recent observation PER model. byModel is a small
      // map; a Max account typically sees 2-4 model ids total (Opus 4.7,
      // Sonnet 5.5, Haiku 5.5, maybe Opus 4.8).
      const byModel = { ...(prior.byModel || {}) };
      if (limitRow.model) byModel[limitRow.model] = limitRow;
      return {
        anthropicLimits: {
          // §74: keep the other keys (usageObserved, written by
          // recordUsageSample); without the spread the first header-bearing
          // reply erased them and the overlay fell back to "unverified".
          ...prior,
          latest: limitRow, // the single most recent observation
          byModel,          // model → last observation (for the popover)
        },
      };
    });
  } catch { /* best-effort; a failed write is not a user-visible event */ }
}

export function refreshClaudeSoon() {
  if (claudeFlight) return claudeFlight;
  claudeFlight = new Promise((resolve) => {
    setImmediate(() => resolve(refreshClaudeUsage().catch(() => [])));
  }).finally(() => { claudeFlight = null; });
  return claudeFlight;
}

/**
 * Every website login is answered by the one Claude login Flash holds
 * (credentials.json). So they reach a limit together, and one whose own cookie
 * has expired still answers.
 */
function sharedLogin(accounts) {
  const [held] = accounts
    .filter((row) => row.kind !== "api" && row.enabled !== false && cooling({ exhaustedUntil: row.exhaustedUntil }))
    .sort((a, b) => Boolean(a.exhaustedScope) - Boolean(b.exhaustedScope) || Date.parse(b.exhaustedUntil) - Date.parse(a.exhaustedUntil));
  return {
    limit: held ? { exhaustedUntil: held.exhaustedUntil, exhaustedScope: held.exhaustedScope } : null,
    works: hasClaudeLogin(),
  };
}

function overlayClaude(accounts) {
  const active = activeAccountId();
  // §88: `selected` = serving now (unchanged); `preferred` = the owner's pick
  // when routing has moved the turns off it (false on every row otherwise)
  const preferred = preferredAccountId();
  const login = sharedLogin(accounts);
  return accounts.map((account) => {
    const cached = usageCache.get(account.id);
    // §88: a limit mark's synthetic 100 ends with the mark (currentUsage)
    const usage = currentUsage(cached?.usage || account.usage);
    return {
      ...account,
      usage,
      used: tightest(usage),
      selected: account.id === active,
      preferred: preferred !== active && account.id === preferred,
      ...(account.kind === "api" ? {} : { ...login.limit, signedOut: account.signedOut && !login.works }),
      enabled: account.enabled !== false,
    };
  });
}

/**
 * Read-change-write of one account's meta.json. §74d: written atomically
 * (temp file + rename; a crash mid-write used to leave truncated JSON and the
 * account vanished from the panel while still active), and a change that
 * returns null writes nothing.
 */
function writeMeta(id, change) {
  const { dir } = accountPaths();
  const metaPath = join(accountDir(dir, id), "meta.json");
  const meta = readJson(metaPath, null);
  if (!validMeta(meta)) throw new Error("That saved account is not on this machine.");
  const patch = change(meta);
  if (patch === null) return meta;
  const next = { ...meta, ...patch };
  writeJsonFile(metaPath, next);
  return next;
}

/**
 * §68 2026-11-05. Owner: "remove that free blooup account, it's the same
 * account as the max 5x so i'm confused why it didn't detect that upgrade".
 * The plan was read once, at sign-in, and never again: the Oct 24 login
 * kept saying Free after the account moved to Max 5x, and when that login
 * expired (Claude answers 403 "Invalid authorization") nothing showed it.
 * Now every saved login's name, plan and org are re-read every 10 minutes,
 * and a 401/403 marks it signed out (shown in the panel, skipped by
 * routing). A good answer clears the mark.
 */
const identityAt = new Map();
const IDENTITY_EVERY_MS = 10 * 60 * 1000;

export function authStatus(error) {
  const status = Number(error?.status) || Number(/\((\d{3})\)/.exec(String(error?.message || ""))?.[1]) || 0;
  return status === 401 || status === 403 ? status : 0;
}

async function refreshIdentity(account, session) {
  // §74d: the 10-minute hold starts only after an answer (good, or a 401/403
  // that is itself the answer). A network blip used to start it too and
  // hid the account's name/plan for 10 minutes; now it retries in 15 s.
  const next = identityAt.get(account.id) || 0;
  if (Date.now() < next) return;
  identityAt.set(account.id, Date.now() + identityHoldMs(false));
  try {
    const identity = await accountIdentity(session);
    writeMeta(account.id, (meta) => ({
      displayName: identity.displayName || meta.displayName,
      plan: identity.plan || meta.plan,
      email: identity.email || meta.email || "",
      orgId: session.orgId || meta.orgId || "",
      signedOut: false,
      checkedAt: new Date().toISOString(),
    }));
    identityAt.set(account.id, Date.now() + IDENTITY_EVERY_MS);
  } catch (error) {
    if (authStatus(error)) {
      writeMeta(account.id, () => ({ signedOut: true, checkedAt: new Date().toISOString() }));
      identityAt.set(account.id, Date.now() + IDENTITY_EVERY_MS);
    }
  }
}

export async function refreshClaudeUsage() {
  // §88: a key benched as out of credit is asked again on this cycle
  // (self-limited to once per UNFUNDED_RECHECK_MS per key; never awaited here)
  void recheckUnfundedKeys().catch(() => {});
  const active = activeAccountId();
  const rows = [];
  for (const account of listSavedAccounts()) {
    // §84: an API key has no website login and no subscription window, so the
    // cookie/usage refreshers below do not apply. Its row keeps whatever the
    // last request left on it (exhaustedUntil, anthropicLimits).
    if (account.kind === "api") {
      rows.push({
        ...account,
        usage: account.usage,
        used: tightest(account.usage),
        selected: account.id === active,
        enabled: account.enabled !== false,
      });
      continue;
    }
    const cached = usageCache.get(account.id);
    const started = Date.now();
    let usage = account.usage;
    let session = null;
    try {
      session = await loadAccountSessionAsync(account.id);
      await refreshIdentity(account, session);
    } catch { /* no readable login on disk */ }
    if (session && (!cached || Date.now() - cached.at >= 60_000)) {
      try {
        const fetched = await accountUsage(session);
        const latest = usageCache.get(account.id);
        if (latest && latest.at > started) usage = latest.usage;
        else {
          // A window the page left out must not erase a percent the reply already saved.
          usage = mergeUsage(usage, fetched) || usage;
          usageCache.set(account.id, { at: Date.now(), usage });
          if (usage) {
            // §69r: append this refresh to the persisted usage history
            // so the panel can seed its burn-rate regression on open.
            // Reads prior history from meta on the same tick to avoid
            // racing a concurrent writer — writeMeta's change callback
            // receives the fresh meta.
            writeMeta(account.id, (meta) => ({
              usage,
              usageHistory: appendUsageHistory(meta.usageHistory, usage, Date.now()),
            }));
          }
        }
      } catch {
        // keep the last percentage
      }
    } else {
      // §74: no readable login AND nothing cached yet threw a TypeError here,
      // which ended the refresh for every account after this one.
      usage = cached?.usage ?? usage;
    }
    rows.push({
      ...account,
      usage,
      used: tightest(usage),
      selected: account.id === active,
      enabled: account.enabled !== false,
    });
  }
  return rows;
}

/**
 * A reply event often carries only the 5-hour window. Replacing the saved
 * meter with that event dropped the week, and the account looked open.
 * A missing window keeps the percent already saved. A real 0 replaces it.
 */
export function mergeUsage(prior, next) {
  const base = prior && typeof prior === "object" ? prior : {};
  const incoming = next && typeof next === "object" ? next : null;
  if (!incoming) return base.fiveHour == null && base.week == null ? null : {
    fiveHour: base.fiveHour ?? null,
    fiveHourExact: base.fiveHourExact ?? null,
    week: base.week ?? null,
    weekExact: base.weekExact ?? null,
    fiveHourResetsAt: base.fiveHourResetsAt ?? null,
    weekResetsAt: base.weekResetsAt ?? null,
    ...(base.fable != null ? { fable: base.fable, fableExact: base.fableExact ?? null, fableResetsAt: base.fableResetsAt ?? null } : {}),
    ...(base.markedFullUntil ? { markedFullUntil: base.markedFullUntil } : {}),
  };
  const usage = {
    fiveHour: incoming.fiveHour == null ? (base.fiveHour ?? null) : incoming.fiveHour,
    // §69q: the exact 0..1 fraction powers the burn-rate estimator. A
    // merge event (reply header / /usage poll) carries the fresher value;
    // null means the event didn't provide one, keep what we had.
    fiveHourExact: incoming.fiveHourExact == null ? (base.fiveHourExact ?? null) : incoming.fiveHourExact,
    week: incoming.week == null ? (base.week ?? null) : incoming.week,
    weekExact: incoming.weekExact == null ? (base.weekExact ?? null) : incoming.weekExact,
    // §69: keep the newer reset time when the event carries one. The 5-hour
    // reset slides along with every reply, so dropping the fresher one loses
    // the only thing that lets the panel show "Resets at 7:00 PM".
    fiveHourResetsAt: incoming.fiveHourResetsAt || base.fiveHourResetsAt || null,
    weekResetsAt: incoming.weekResetsAt || base.weekResetsAt || null,
  };
  if (incoming.fable != null || base.fable != null) {
    usage.fable = incoming.fable == null ? (base.fable ?? null) : incoming.fable;
    usage.fableExact = incoming.fableExact == null ? (base.fableExact ?? null) : incoming.fableExact;
    usage.fableResetsAt = incoming.fableResetsAt || base.fableResetsAt || null;
  }
  // §88: an event that brought no 5-hour figure leaves the mark's synthetic
  // 100 in place, so its tag stays with it; a measured figure replaces both.
  const marked = base.markedFullWindow || "fiveHour";
  if (base.markedFullUntil && incoming[marked] == null) {
    usage.markedFullUntil = base.markedFullUntil;
    if (base.markedFullWindow) usage.markedFullWindow = base.markedFullWindow;
    // a window mergeUsage does not carry (month) is kept with the mark
    if (usage[marked] == null && base[marked] != null) usage[marked] = base[marked];
  }
  return usage.fiveHour == null && usage.week == null ? null : usage;
}

export function noteClaudeUsage(usage) {
  const id = activeAccountId();
  if (!id || id === "desktop" || !usage) return;
  const saved = listSavedAccounts().find((row) => row.id === id)?.usage;
  const merged = mergeUsage(usageCache.get(id)?.usage || saved, usage);
  if (!merged) return;
  usageCache.set(id, { at: Date.now(), usage: merged });
  try {
    // §69r: carry reply-stream usage into the persisted history too. A
    // quiet polling tick plus an active Agent conversation gives the
    // estimator its best resolution — the reply header lands within
    // seconds of an actual spend, finer-grained than the 60-s poll.
    writeMeta(id, (meta) => ({
      usage: merged,
      usageHistory: appendUsageHistory(meta.usageHistory, merged, Date.now()),
    }));
  } catch { /* not a saved account */ }
}

export function limitFailure(message) {
  // §74d: the status is the "(NNN)" right after "refused"/"failed"; the first
  // number anywhere used to be taken, so a 400 quoting "(429)" counted.
  const match = String(message || "").match(/(?:refused|failed)\s*\((\d{3})\)/i);
  return limitHit(match ? Number(match[1]) : 0, message);
}

/** §74d: mark one saved account full until its cooldown ends (routing skips it). */
/**
 * §84: `resetsAt` is the provider's own answer when it gave one (routing.mjs
 * limitResetAt: a rate-limit reset, or the Console spend cap's "regain access
 * on …"). It replaces the 15-minute guess, so a capped API key is not retried
 * every quarter hour. An API-key row has no subscription window, so it gets no
 * synthetic 100 % in `usage`; only `exhaustedUntil` (effectiveUsed reads it).
 */
/**
 * §179: which window refused, from the provider's own words first: the unified
 * claim header ("seven_day" / "five_hour"), a Fable model against a full Fable
 * window, then the window the usage already shows exhausted, else 5-hour.
 */
export function refusedWindow(usage, { model = "", claim = "", now = Date.now() } = {}) {
  if (/seven_day/.test(String(claim))) return "week";
  if (/five_hour/.test(String(claim))) return "fiveHour";
  const held = exhaustedWindow(usage, { model, now });
  if (held) return held;
  return "fiveHour";
}

function markExhausted(id, resetsAt = "", why = null) {
  const reason = String(why?.reason || "");
  const model = String(why?.model || "");
  if (!id || id === "desktop") return;
  const meta = readJson(join(accountDir(accountPaths().dir, id), "meta.json"), null);
  const api = accountKind(meta) === "api";
  const until = resetsAt || cooldownUntil(meta?.usage, Date.now(), { model });
  const windowKey = refusedWindow(meta?.usage, { model, claim: why?.claim || "" });
  // a Fable refusal benches the row for Fable only; Opus keeps using it
  const scope = windowKey === "fable" ? "fable" : null;
  const resetKey = { fiveHour: "fiveHourResetsAt", week: "weekResetsAt", month: "monthResetsAt", fable: "fableResetsAt", rolling: "rollingResetsAt" }[windowKey];
  const fullMark = (usage) => ({ ...(usage || {}), [windowKey]: 100, [resetKey]: until, markedFullUntil: until, markedFullWindow: windowKey });
  // §88: the 100 written here is the mark's, not a measurement, so it carries
  // the mark's end (`markedFullUntil`) and stops counting when the mark does
  // (currentUsage). Untagged, it outlived the cooldown until a usage poll
  // happened to return that window; with the poll failing, routing kept
  // reading the row as full and a later limit had "nowhere to move".
  if (!api) {
    usageCache.set(id, { at: Date.now(), usage: fullMark(usageCache.get(id)?.usage || meta?.usage) });
  }
  try {
    writeMeta(id, (row) => (accountKind(row) === "api"
      // §88: WHY a key is benched travels with the mark ("unfunded" is
      // re-checked by recheckUnfundedKeys; a rate limit just waits its reset)
      ? { exhaustedUntil: until, exhaustedScope: null, limitReason: reason || null, limitModel: model || null, limitAt: new Date().toISOString() }
      : { usage: fullMark(row.usage), exhaustedUntil: until, exhaustedScope: scope, limitModel: model || null }));
  } catch { /* not a saved account */ }
}

/**
 * §88: a row's usage as it counts now. The 5-hour 100 a limit mark wrote is
 * dropped once that mark has ended (the window it stood for has reset); the
 * percent is then unknown until the next poll or reply measures it, and an
 * unknown row is one routing may use. A measured value is returned as is.
 */
export function currentUsage(usage, now = Date.now()) {
  if (!usage || typeof usage !== "object" || !usage.markedFullUntil) return usage || null;
  const until = Date.parse(String(usage.markedFullUntil));
  if (Number.isFinite(until) && until > now) return usage;
  // absent, not null: routing's tightest() reads Number(null) as 0 %, and an
  // unknown window must read as unknown. §179: the window the mark wrote.
  const windowKey = usage.markedFullWindow || "fiveHour";
  const { markedFullUntil, markedFullWindow, ...rest } = usage;
  delete rest[windowKey];
  delete rest[`${windowKey}Exact`];
  return rest;
}

/**
 * §88 2026-11-10: an API key Anthropic called out of credit is re-checked,
 * not benched for a day.
 *
 * "Your credit balance is too low" has no reset time, so §86 cooled the key
 * for 24 hours (routing.mjs UNFUNDED_KEY_COOLDOWN_MS) and relied on the owner
 * picking the row again to clear it. Live 2026-11-10: the key answered that
 * 400 at 05:59:24Z and served every model at 06:15Z (a purchase can take
 * minutes to hours to reach the API: anthropics/claude-code#31537), yet it
 * stayed benched until the next day while the owner watched a $100 balance
 * that "hasn't moved". The mark is now a question asked again: every
 * UNFUNDED_RECHECK_MS one request with max_tokens 1 goes to the model that was
 * refused. A refusal costs nothing; the first 200 costs a fraction of a cent,
 * clears the mark and ends the checking. Anything else (a network error, a
 * 5xx) leaves the mark for the next round. Fire-and-forget from the usage
 * refresh; never throws.
 */
export const UNFUNDED_RECHECK_MS = 5 * 60 * 1000;
const unfundedCheckedAt = new Map();
const API_MESSAGES_URL = process.env.FLASH_ANTHROPIC_BASE
  ? `${String(process.env.FLASH_ANTHROPIC_BASE).replace(/\/+$/, "")}/v1/messages`
  : "https://api.anthropic.com/v1/messages";

export async function recheckUnfundedKeys(now = Date.now(), { fetchImpl = fetch } = {}) {
  const cleared = [];
  for (const account of listSavedAccounts()) {
    if (account.kind !== "api") continue;
    const meta = readJson(join(accountDir(accountPaths().dir, account.id), "meta.json"), null);
    if (!meta || meta.limitReason !== "unfunded") continue;
    const until = Date.parse(String(meta.exhaustedUntil || ""));
    if (!Number.isFinite(until) || until <= now) continue; // the mark has run out by itself
    if (now - (unfundedCheckedAt.get(account.id) || Date.parse(String(meta.limitAt || "")) || 0) < UNFUNDED_RECHECK_MS) continue;
    unfundedCheckedAt.set(account.id, now);
    let status = 0;
    let detail = "";
    try {
      const key = await readClaudeApiKey(account.id);
      const res = await fetchImpl(API_MESSAGES_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: String(meta.limitModel || "claude-haiku-5-5"), max_tokens: 1, messages: [{ role: "user", content: "." }] }),
        signal: AbortSignal.timeout(15_000),
      });
      status = res.status;
      detail = (await res.text().catch(() => "")).slice(0, 300);
    } catch (error) {
      detail = String(error?.message || error).slice(0, 120);
    }
    if (status === 200) {
      try { writeMeta(account.id, () => ({ exhaustedUntil: null, limitReason: null, limitAt: null, limitModel: null })); } catch { /* row gone */ }
      unfundedCheckedAt.delete(account.id);
      cleared.push(account.id);
      process.stderr.write(`claude-accounts key-funded id=${account.id} (served a 1-token check; the out-of-credit mark is cleared)\n`);
    } else if (!isUnfundedKey(detail)) {
      // a different answer (bad model, rate limit, network): say so once per round, keep the mark
      process.stderr.write(`claude-accounts key-recheck id=${account.id} status=${status || "none"} detail="${detail.replace(/\s+/g, " ").slice(0, 100)}"\n`);
    }
  }
  return cleared;
}

/**
 * Pick the account and load its login in one stretch, before anything waits.
 * A second chat can switch the saved account as soon as this function waits,
 * so the caller must use the returned login for this turn.
 * A follow-up stays on the account that owns the website thread while that
 * account still has room. A limit still moves once.
 */
/**
 * §74d: `servedId` is the account the failed turn actually used. The
 * globally selected account was marked before, so with two chats a limit in
 * chat A could mark chat B's healthy account full and move B mid-turn.
 * The full account is marked with a cooldown (not just a 100 % the next
 * poll overwrote). The pick and the switch happen before the first await, so
 * no other chat can move the selection in between; the returned session is
 * then loaded for exactly the account picked.
 */
export async function pinAndLoadClaude(sessionId, failed = false, servedId = "", resetsAt = "", why = null) {
  const before = activeAccountId();
  const mode = routingStatus().claude;
  // §78b: the account that hit its limit is marked whatever the routing mode
  // (the panel shows it full with its reset time); only the MOVE needs routing.
  // §88: `why` = { reason: "unfunded" | "", model } travels with an API key's mark.
  const full = failed ? String(servedId || before || "") : "";
  if (full) markExhausted(full, resetsAt, why);
  // §88: the Desktop login has no row to mark; remember its cooldown so
  // returnToPreferred does not send the next turn straight back into the limit
  if (full === "desktop") desktopCoolUntil = Date.parse(String(resetsAt || "")) || Date.now() + 15 * 60 * 1000;
  const saved = overlayClaude(listSavedAccounts());
  const failedRow = full ? saved.find((row) => row.id === full) || null : null;
  const model = String(why?.model || "");
  // After a limit on the subscription, another website login would ask the same
  // Claude login again.
  const onSubscription = Boolean(full) && failedRow?.kind !== "api";
  const elsewhere = saved.filter((row) => row.id !== full && !(onSubscription && row.kind !== "api"));
  const counts = failed ? otherAccounts(elsewhere, full, Date.now(), { model }) : { others: 0, othersWithRoom: 0 };
  if (mode !== "off") {
    refreshClaudeSoon();
    // §68: a login Claude refuses (401/403) cannot serve a turn (pickAccount
    // also skips signed-out and cooling rows).
    const rows = elsewhere.filter((row) => !row.signedOut);
    // §88: each of these moves who SERVES; the owner's pick (active.json
    // `preferred`) is untouched, and returnToPreferred() comes back to it.
    if (failed) {
      // §78b: never onto a row that is cooling itself (live 11:52Z: one account,
      // four repeats); a failed turn with nowhere to go is reported, not retried.
      const picked = nextAccountAfterLimit(rows, mode, full, Date.now(), { model });
      if (picked && picked.id !== activeAccountId()) useAccount(picked.id, { by: "limit-move" });
    } else {
      const picked = pickAccount(rows, mode, { model });
      if (picked && picked.id !== activeAccountId()) useAccount(picked.id, { by: "routing" });
    }
  }
  const pinned = activeAccountId();
  const moved = pinned !== before;
  const kind = pinned === "desktop" ? "code" : accountKind(readJson(join(accountDir(accountPaths().dir, pinned), "meta.json"), null));
  const result = { id: pinned, kind, moved, mode, failed: failedRow, ...counts };
  // §84: an API-key row is served by its key. Every other row is served by the
  // shared login, so there is nothing to load for it.
  if (kind === "api" && (moved || !failed)) result.key = await readClaudeApiKey(pinned);
  return result;
}

/**
 * §78b: the sentence for a Claude limit with nowhere to move. The transport
 * answers the engine with it as a non-retryable 429 (routing.mjs limitNotice: the
 * words carry the engine's own "quota exceeded" marker), so the chat reads one line
 * with the account, the reset time and the way out, instead of the raw 502
 * after four silent repeats (live 2026-11-08 11:52Z).
 */
export function claudeLimitNotice(error, pinned, { model = "" } = {}) {
  const row = pinned?.failed || null;
  const label = row
    ? String(row.label || row.displayName || row.email || row.id || "")
    : (activeAccountId() === "desktop" ? "Claude Desktop login" : "");
  const usage = row?.usage || null;
  const message = String(error?.message || "");
  // §179: the window that refused names the sentence. An API key's monthly
  // Console cap says so in its text; a subscription row carries the window its
  // mark wrote (markedFullWindow), else the one its usage shows exhausted.
  const windowKey = /reached your (?:specified |workspace )?api usage limits/i.test(message)
    ? "month"
    : (usage?.markedFullWindow || exhaustedWindow(usage, { model }) || "");
  const fallback = row?.exhaustedUntil || usage?.fiveHourResetsAt || "";
  const resetsAt = limitResetAtForModel(message, error?.headers || null, fallback, { model, usage });
  const scope = windowKey && windowKey !== "fiveHour" && windowKey !== "rolling" ? WINDOW_LABELS[windowKey] : "";
  return limitNotice({
    provider: "anthropic",
    label,
    resetsAt,
    scope,
    others: Number(pinned?.others) || 0,
    othersWithRoom: Number(pinned?.othersWithRoom) || 0,
    mode: pinned?.mode || routingStatus().claude,
    // §86: the Console key is out of credit, not out of window
    unfunded: isUnfundedKey(error?.message),
  });
}

export function setClaudeEnabled(id, enabled) {
  writeMeta(id, () => ({ enabled: Boolean(enabled) }));
  return { id, enabled: Boolean(enabled) };
}

export function moveClaude(id, direction) {
  const delta = direction === "up" ? -1 : 1;
  writeMeta(id, (meta) => ({ rank: (Number(meta.rank) || 100) + delta }));
  return { id };
}

/**
 * §84: save an Anthropic Console API key as a Claude account beside the
 * website logins. The key is Windows-protected in key.bin (the same treatment
 * as a Go key), and only its last four characters go into meta.json, which is
 * what the panel shows. It is not selected here: the panel's one radio per row
 * does that, exactly as it does for a website login.
 */
export function saveClaudeApiAccount(label, key) {
  const next = String(key || "").trim();
  if (next.length < 20 || /[\r\n]/.test(next)) throw new Error("Paste the Claude API key.");
  if (/^sk-ant-oat/i.test(next)) throw new Error("That is a Claude subscription token, not an API key.");
  // No literal "sk-" in this text: send() refuses any control response that
  // contains it, so the message would be replaced by a 500 (the secret guard).
  if (!/^sk-ant-/i.test(next)) throw new Error("That does not look like an Anthropic API key (Console → API keys).");
  const name = String(label || "Claude API").trim().slice(0, 60) || "Claude API";
  const id = randomUUID().slice(0, 8);
  const { dir } = accountPaths();
  const folder = join(dir, id);
  const ranks = listSavedAccounts().map((account) => Number(account.rank) || 100);
  const meta = {
    id,
    label: name,
    kind: "api",
    tail: next.slice(-4),
    rank: ranks.length ? Math.max(...ranks) + 1 : 1,
    enabled: true,
    savedAt: new Date().toISOString(),
  };
  // Everything that can fail runs before the row exists: the protected blob and
  // the folder, then meta.json last, so a failed write leaves no half row.
  const sealed = protectText(next);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "key.bin"), sealed);
  writeJsonFile(join(folder, "meta.json"), meta);
  return publicAccount(meta);
}

/** §84: the plaintext key of one saved API account (in memory, never on /control). */
export async function readClaudeApiKey(id) {
  if (!isAccountId(String(id || ""))) throw new Error("Unknown account id.");
  const file = join(accountDir(accountPaths().dir, id), "key.bin");
  if (!existsSync(file)) throw new Error("That saved Claude API key is not on this machine.");
  return unprotectTextAsync(readFileSync(file, "utf8"));
}

/**
 * §84: the source the next Claude request must use, read once at the start of
 * that request. `code` is the live Desktop / OAuth login (activeAccountId's
 * fallback), `chat` a saved website login, `api` a saved Console key. The
 * transport hands an `api` route to openApiCompletion with its key and never
 * touches the OAuth token or the website, so the selected key is what pays.
 */
export async function activeClaudeRoute() {
  const id = activeAccountId();
  if (id === "desktop") return { id, kind: "code" };
  const meta = readJson(join(accountDir(accountPaths().dir, id), "meta.json"), null);
  if (accountKind(meta) === "api") return { id, kind: "api", key: await readClaudeApiKey(id) };
  return { id, kind: "chat" };
}

/** §84: a key Anthropic refused (401/403) is shown signed out and skipped by routing. */
export function markClaudeApiRefused(id) {
  try {
    writeMeta(id, (meta) => (accountKind(meta) === "api" ? { signedOut: true, checkedAt: new Date().toISOString() } : null));
  } catch { /* removed meanwhile */ }
  return { id, signedOut: true };
}

export async function saveDesktopAccount(label) {
  const name = String(label || "").trim().slice(0, 60);
  if (!name) throw new Error("Name the account before saving it.");
  const session = await loadLiveDesktopSessionAsync();
  const identity = await accountIdentity(session);
  const { dir } = accountPaths();
  // §68: the same account saved again updates its row instead of adding one.
  const existing = findSavedAccount(dir, { orgId: session.orgId, email: identity.email });
  const id = existing?.id || randomUUID().slice(0, 8);
  const folder = join(dir, id);
  mkdirSync(folder, { recursive: true });
  await snapshotLiveCookies(join(folder, "Cookies"));
  const meta = {
    ...(existing || {}),
    id,
    label: name,
    displayName: identity.displayName,
    plan: identity.plan,
    email: identity.email,
    orgId: session.orgId || "",
    signedOut: false,
    savedAt: new Date().toISOString(),
    rank: existing?.rank ?? listSavedAccounts().reduce((max, account) => Math.max(max, account.rank), 0) + 1,
    enabled: existing ? existing.enabled !== false : true,
  };
  writeJsonFile(join(folder, "meta.json"), meta);
  return publicAccount(meta);
}

/**
 * §88 2026-11-10: the owner's pick and the account serving a turn are two
 * facts. active.json holds both: `id` (serving; what every reader used
 * already) and `preferred` (the row the owner picked in the panel, written
 * only when it differs from `id`).
 *
 * Until §88 a limit move called useAccount and that was the pick from then
 * on: the subscription hit its 5-hour limit, routing moved the turn to the
 * API key, and every later turn stayed on the key after the limit had long
 * reset (limit-moves 2fb0eeae -> d8f186a7 on 11-09 12:36Z, 15:13Z and 11-10
 * 01:18Z; the owner and a second agent kept finding "API selected again").
 * On a pay-per-token key that is money spent while the paid subscription
 * sits idle. Now `by` says who is choosing: the panel sets the pick; routing
 * ("limit-move", "sticky", "routing", "return") changes only who serves, and
 * returnToPreferred() brings turns back when the picked row has room again.
 * Every change is one log line with its cause.
 */
function readActiveDoc() {
  const doc = readJson(accountPaths().active, null);
  return doc && typeof doc === "object" ? doc : {};
}

/** The row the owner picked (the serving row when routing has not moved off it). */
export function preferredAccountId() {
  const doc = readActiveDoc();
  return String(doc.preferred || doc.id || "desktop");
}

export function useAccount(id, { by = "panel" } = {}) {
  const picked = String(id || "desktop");
  const { dir, active } = accountPaths();
  if (picked !== "desktop") accountDir(dir, picked); // §74: no id may leave the accounts folder
  // §74d: the same test activeAccountId uses (claude-desktop accountUsable),
  // so an account this accepts is the one the next turn really uses.
  if (picked !== "desktop" && !accountUsable(picked)) {
    throw new Error("That saved account is not on this machine.");
  }
  mkdirSync(dir, { recursive: true });
  const before = readActiveDoc();
  const was = String(before.id || "desktop");
  const preferred = by === "panel" ? picked : String(before.preferred || was);
  writeJsonFile(active, preferred === picked ? { id: picked } : { id: picked, preferred });
  clearSessionCache();
  if (was !== picked || String(before.preferred || was) !== preferred) {
    process.stderr.write(`claude-accounts select id=${picked} by=${by} was=${was} preferred=${preferred}\n`);
  }
  return { active: picked, preferred };
}

// The Desktop login has no meta.json to carry a cooldown; a limit that moved
// a turn off it is remembered here until its reset.
let desktopCoolUntil = 0;

/**
 * §88: before a turn's first attempt, go back to the row the owner picked
 * when routing had moved off it and it can serve again: still saved, enabled,
 * signed in, and not cooling (routing.mjs effectiveUsed: its limit's reset has
 * passed and no window reads full). Routing "off" never moves, so it never
 * returns either. Returns the id returned to, or "".
 */
export function returnToPreferred(now = Date.now()) {
  const doc = readActiveDoc();
  const current = String(doc.id || "desktop");
  const preferred = String(doc.preferred || "");
  if (!preferred || preferred === current) return "";
  if (routingStatus().claude === "off") return "";
  if (preferred === "desktop") {
    if (now < desktopCoolUntil) return "";
  } else {
    const row = overlayClaude(listSavedAccounts()).find((r) => r.id === preferred) || null;
    if (!row) {
      // the picked row was forgotten: the pick is whoever serves now
      writeJsonFile(accountPaths().active, { id: current });
      return "";
    }
    if (row.enabled === false || row.signedOut) return "";
    // the one rule routing uses everywhere: 100 while its mark runs, else the
    // tightest measured window (the mark's synthetic 100 has ended with it:
    // overlayClaude -> currentUsage)
    const used = effectiveUsed(row, now);
    if (used !== null && used >= 100) return "";
  }
  try {
    useAccount(preferred, { by: "return" });
    return preferred;
  } catch {
    return ""; // its login is no longer on this machine: stay where the turn is served
  }
}

export function forgetAccount(id) {
  const picked = String(id || "");
  if (!picked || picked === "desktop") throw new Error("The Desktop login is not a saved copy.");
  const { dir, active } = accountPaths();
  // §74: `{"id":".."}` used to resolve to bridge/ and rmSync removed it.
  const folder = accountDir(dir, picked);
  if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  usageCache.delete(picked);
  clearSecretCache(); // §74d: the forgotten login's plaintext leaves memory too
  if (activeAccountId() === picked) {
    writeJsonFile(active, { id: "desktop" });
    clearSessionCache();
  }
  return { active: activeAccountId() };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw new Error("Control body is too large.");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  // §74: every handler that takes an id builds a path from it; refuse any id
  // that is not one Flash could have made, before a handler runs.
  if (body && typeof body === "object" && body.id !== undefined && body.id !== null && body.id !== "" && !isAccountId(String(body.id))) {
    throw new Error("Unknown account id.");
  }
  return body;
}

// §69j 2026-11-05 — owner report: *"It's stuck on 'Flash - waiting for
// control server', the hover and flash itself is showing stats"*. The
// workbench pill (A+E) talks to /control from the **extension host**
// (Node, same-process → no CORS applies), but the injected chat-strip
// IIFE talks to /control from the **workbench renderer** (Electron
// browser context, cross-origin from vscode-file:// to http://127.0.0.1:8771).
// Without `Access-Control-Allow-Origin` on the response, the renderer's
// fetch Promise rejects with "Failed to fetch" and the strip stays on
// its "waiting for control server…" fallback forever.
//
// Fix: emit CORS headers on every /control response. `*` is safe because
// the control server only listens on 127.0.0.1 (loopback) and refuses to
// return any secret value (the `sessionKey` / `sk-` guard below).
//
// §74 2026-11-07: "*" was not safe. Loopback does not stop a web page: a
// browser lets any site send a text/plain POST (no preflight) to
// 127.0.0.1:8771, and readBody parsed it as JSON, so a page could switch or
// forget accounts, and {"id":".."} deleted bridge/ (see account-ids.mjs).
// Now: the extension host (Node fetch, no Origin header) and the workbench
// renderer (Origin vscode-file://vscode-app) are the only callers allowed;
// any other Origin gets 403 and no CORS grant, mutating POSTs must be JSON,
// and every id is checked before a handler runs.
export const CONTROL_ORIGINS = Object.freeze(new Set(["vscode-file://vscode-app"]));
const CORS_BASE = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "600",
  vary: "origin",
};
const refusedOrigins = new Set();

/** §74: null = allowed (headers to send), or a reason string to refuse. */
export function controlAccess(req) {
  const origin = req.headers?.origin;
  if (origin === undefined) return { headers: {} };
  if (CONTROL_ORIGINS.has(origin)) return { headers: { ...CORS_BASE, "access-control-allow-origin": origin } };
  return { refuse: `origin ${String(origin).slice(0, 80)}` };
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  const cors = res.flashCors || {};
  if (text.includes("sessionKey") || text.includes("sk-")) {
    res.writeHead(500, { "content-type": "application/json", ...cors });
    res.end(JSON.stringify({ error: "Refusing to send a secret on the control response." }));
    return;
  }
  res.writeHead(status, { "content-type": "application/json", ...cors });
  res.end(text);
}

export async function handleControl(req, res) {
  const path = String(req.url || "").split("?")[0];
  if (!path.startsWith("/control")) return false;
  const access = controlAccess(req);
  if (access.refuse) {
    if (!refusedOrigins.has(access.refuse) && refusedOrigins.size < 50) {
      refusedOrigins.add(access.refuse);
      process.stderr.write(`claude-accounts control refused ${access.refuse} ${req.method} ${path}\n`);
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Flash control only answers Cursor and the Flash extension." }));
    return true;
  }
  res.flashCors = access.headers;
  try {
    // §69j: CORS preflight for the workbench renderer. The renderer sends
    // an OPTIONS for any POST with a JSON content-type; GET /control stays
    // a "simple" request and skips preflight, but a 204 here keeps the
    // next-wave POSTs from the IIFE working too.
    if (req.method === "OPTIONS") {
      res.writeHead(204, access.headers);
      res.end();
      return true;
    }
    // §74: a mutating request must say it is JSON (a browser cannot send
    // that cross-origin without the preflight above, which only grants the
    // workbench origin).
    if (req.method === "POST" && !/^application\/json\b/i.test(String(req.headers?.["content-type"] || ""))) {
      send(res, 415, { error: "Flash control expects application/json." });
      return true;
    }
    if (req.method === "GET" && path === "/control") {
      const fresh = String(req.url || "").includes("fresh=1");
      send(res, 200, await controlStatus({ fresh }));
      return true;
    }
    // Google AI Pro accounts (Antigravity gateway). Same rules as the Claude
    // rows: the list never contains a token, and signing in opens the browser.
    if (path.startsWith("/control/google")) {
      const google = await import("./google-accounts.mjs");
      const transport = await import("./google-transport.mjs");
      if (req.method === "GET" && path === "/control/google") {
        send(res, 200, {
          active: transport.activeAccountId(),
          accounts: google.listAccounts().map((account) => ({
            id: account.id,
            email: account.email,
            plan: account.plan,
            project: account.project,
            updated_at: account.updated_at,
          })),
        });
        return true;
      }
      if (req.method === "POST" && path === "/control/google/use") {
        const body = await readBody(req);
        const account = google.listAccounts().find((row) => row.id === body.id || row.email === body.id);
        if (!account) {
          send(res, 404, { error: "No such Google account." });
          return true;
        }
        const { mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { writeJsonFile } = await import("./atomic-json.mjs");
        mkdirSync(google.accountsDir(), { recursive: true });
        writeJsonFile(join(google.accountsDir(), "active.json"), { id: account.id });
        send(res, 200, { active: account.id });
        return true;
      }
      if (req.method === "POST" && path === "/control/google/remove") {
        const body = await readBody(req);
        const account = google.listAccounts().find((row) => row.id === body.id || row.email === body.id);
        if (!account) {
          send(res, 404, { error: "No such Google account." });
          return true;
        }
        google.removeAccount(account.id);
        send(res, 200, { removed: account.id });
        return true;
      }
      send(res, 404, { error: "Unknown Google control route." });
      return true;
    }
    // Freebuff Desktop transport: real account usage and its catalog, plus a
    // refresh that re-reads Freebuff's catalog and reconciles the engine rows.
    if (path.startsWith("/control/freebuff")) {
      const fb = await import("./freebuff-accounts.mjs");
      const transport = await import("./freebuff-transport.mjs");
      if (req.method === "GET" && path === "/control/freebuff") {
        let telemetry = null;
        try {
          telemetry = await fb.refreshTelemetry({ force: String(req.url || "").includes("fresh=1") });
        } catch (error) {
          telemetry = { error: String(error?.message || error).slice(0, 200) };
        }
        send(res, 200, { telemetry, sessions: transport.activeSessions(), catalog: fb.catalogSummary() });
        return true;
      }
      if (req.method === "POST" && path === "/control/freebuff/refresh") {
        const { syncFreebuffRows } = await import("./freebuff-rows.mjs");
        const rows = await syncFreebuffRows({ log: (line) => process.stderr.write(`${line}\n`), forceCatalog: true }).catch((error) => ({ ok: false, reason: String(error?.message || error) }));
        const telemetry = await fb.refreshTelemetry({ force: true }).catch((error) => ({ error: String(error?.message || error).slice(0, 200) }));
        send(res, 200, { rows, telemetry });
        return true;
      }
      send(res, 404, { error: "Unknown Freebuff control route." });
      return true;
    }
    if (req.method === "POST" && path === "/control/use") {
      const body = await readBody(req);
      // §86: picking a row by hand says "this one is good now": an unfunded
      // key's day-long cooldown (and any other cooldown) is cleared, so the
      // owner can try again right after buying credits.
      if (body.id && body.id !== "desktop") {
        try { writeMeta(String(body.id), () => ({ exhaustedUntil: null, limitReason: null, limitAt: null, limitModel: null })); } catch { /* not a saved row */ }
      }
      // §88: the panel's click is the owner's pick (active.json `preferred`)
      send(res, 200, useAccount(body.id, { by: "panel" }));
      return true;
    }
    if (req.method === "POST" && path === "/control/save") {
      const body = await readBody(req);
      send(res, 200, await saveDesktopAccount(body.label));
      return true;
    }
    // §84: save an Anthropic Console key as a Claude row. The reply is the
    // public row (last four characters), never the key.
    if (req.method === "POST" && path === "/control/claude-api-add") {
      const body = await readBody(req);
      send(res, 200, saveClaudeApiAccount(body.label, body.key));
      return true;
    }
    if (req.method === "POST" && path === "/control/forget") {
      const body = await readBody(req);
      send(res, 200, forgetAccount(body.id));
      return true;
    }
    if (req.method === "POST" && path === "/control/login") {
      send(res, 200, startSignIn());
      return true;
    }
    if (req.method === "GET" && path === "/control/login") {
      send(res, 200, loginStatus());
      return true;
    }
    if (req.method === "POST" && path === "/control/go-key") {
      const body = await readBody(req);
      send(res, 200, addGoAccount(body.label || "OpenCode", body.key, { select: true }));
      return true;
    }
    if (req.method === "POST" && path === "/control/go-add") {
      const body = await readBody(req);
      send(res, 200, addGoAccount(body.label, body.key, { select: false }));
      return true;
    }
    if (req.method === "POST" && path === "/control/go-use") {
      const body = await readBody(req);
      send(res, 200, await useGoAccount(body.id));
      return true;
    }
    if (req.method === "POST" && path === "/control/go-forget") {
      const body = await readBody(req);
      send(res, 200, await forgetGoAccount(body.id));
      return true;
    }
    if (req.method === "POST" && path === "/control/routing") {
      const body = await readBody(req);
      send(res, 200, setRoutingMode(body.kind, body.mode));
      return true;
    }
    if (req.method === "POST" && path === "/control/enabled") {
      const body = await readBody(req);
      if (body.kind === "go") send(res, 200, setGoEnabled(body.id, body.enabled));
      else send(res, 200, setClaudeEnabled(body.id, body.enabled));
      return true;
    }
    // §69n — chat renderer tells the extension host which provider the
    // next message will spend on, so the status-bar pill 1-liner flips in
    // step with the composer's model picker.
    if (req.method === "POST" && path === "/control/hot") {
      const body = await readBody(req);
      send(res, 200, setHotProvider(body.provider));
      return true;
    }
    // §69o — renderer click on the chat strip fires this. The extension
    // host long-polls /control/open-wait and executes flash.controls when
    // it sees {open:true}. See _openSignalInternals block up top for the
    // full rationale (latency, timeout, resolver array).
    if (req.method === "POST" && path === "/control/open") {
      send(res, 200, signalOpenPanel());
      return true;
    }
    // §86: refresh the Claude model list from Anthropic now (the sync runs in
    // its own process and rewrites the snapshot; the panel re-reads /control).
    if (req.method === "POST" && path === "/control/claude-models/refresh") {
      try {
        const { spawn } = await import("node:child_process");
        spawn(process.execPath, [join(import.meta.dirname, "_sync_claude_models.mjs")], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        send(res, 202, { started: true });
      } catch (error) {
        send(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    if (req.method === "GET" && path === "/control/open-wait") {
      const m = /[?&]timeout=(\d+)/.exec(req.url || "");
      const t = Number(m && m[1]) || 25000;
      const result = await waitForOpenPanel(t);
      send(res, 200, result);
      return true;
    }
    if (req.method === "POST" && path === "/control/rank") {
      const body = await readBody(req);
      // §74d: one reply shape for both providers ({id}); Go used to answer
      // {accounts:[...]} and Claude {id}.
      if (body.kind === "go") moveGo(body.id, body.direction);
      else moveClaude(body.id, body.direction);
      send(res, 200, { id: body.id });
      return true;
    }
    send(res, 404, { error: "Not found" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    send(res, 400, { error: message.slice(0, 180) });
  }
  return true;
}
