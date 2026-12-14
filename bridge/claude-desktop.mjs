/**
 * Claude subscription transport.
 *
 * API only: the OAT in auth.json (`sk-ant-oat...`), sent as a Bearer to
 * api.anthropic.com/v1/messages. If it is absent or expired, ensureOAuthAccess
 * imports an unexpired token from Claude Desktop's cache before the request.
 * Only a failed import reaches `no-oat-token`. The request contract is covered
 * by bridge/_claude_messages_api.mjs, bridge/_smoke_claude_api.mjs, and
 * bridge/_proof_s94_claude_worker_auth.mjs.
 *
 * §151 2026-11-14 — there is NO claude.ai website fallback. It had no prompt
 * cache and re-sent the whole transcript on every turn (§150: one malformed
 * request became 118 full-context turns and spent a 5-hour session), and it
 * hid the request the API refused. A failed API turn now reaches the client
 * as an error. No copy of the website transport is kept: do not rebuild it.
 *
 * §84 (2026-11-09): a saved Anthropic Console API key is a route of its own,
 * selected in the Flash panel exactly like a saved login. It is sent as
 * x-api-key to the same Messages endpoint (no OAuth beta), and routing's limit
 * move walks it and the subscription rows in one list.
 */
import { createDecipheriv, createHash, randomUUID } from "node:crypto";
import { isUnfundedKey, limitResetAt, usageLookupSignal } from "./routing.mjs";
// §87: which families take adaptive thinking only (the model sync's facts).
import { factsFor } from "./claude-models.mjs";
import { execFile } from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, appendFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep as pathSep } from "node:path";
import { writeJsonFile } from "./atomic-json.mjs";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import { unprotectTextAsync } from "./claude-secret.mjs";
import { AUTH_PATH as DEFAULT_OAUTH_AUTH, CLAUDE_COOKIE_DB, LOCAL_STATE_PATH, isStoredOAuthUsable, importFreshClaudeOAuth } from "./claude-oauth-cache.mjs";
import { readRequestBody } from "./body-read.mjs";
import { fitBodyToLimit } from "./body-fit.mjs";
import { stringifyWireBody } from "./wire-json.mjs";
import { sizeCensus } from "./size-census.mjs";
import { offloadImages, usesFiles, isFileRefusal, FILES_BETA } from "./image-offload.mjs";
import { offloadCache, makeUploader } from "./image-offload-store.mjs";
// What the engine may hand this transport. The API limit (32 MB) is enforced
// on the way OUT by fitBodyToLimit; this only bounds local memory.
const INCOMING_BODY_CEILING_BYTES = 256 * 1024 * 1024;
// §74: the revert-refusal strip and the context dedupe no longer run here.
// They are shared passes (bridge/context-pipeline.mjs) that the the engine extension
// runs before EVERY provider request, so DeepSeek gets them too. This file
// keeps only Anthropic-specific passes (PROVIDER_PASSES.anthropic there).
import { elideStale, shouldElideForWindow } from "./stale-elide.mjs";
import { dedupeContext } from "./context-dedupe.mjs";

// §63: set once if the API ever rejects an elided history because a preserved
// thinking block's prefix changed (accounts created after 2026-08-31 get a 400
// there; this account is documented to get "no error"). From then on this
// process sends history unelided instead of failing turns.
let staleElideDisabled = false;
import { createKeepalive } from "./cache-keepalive.mjs";
import { noteRequest } from "./revert-safety.mjs";
import { createWarmBase } from "./warm-base.mjs";
import { stabilizePrefix } from "./prefix-stabilizer.mjs";
import {
  RECENT_MESSAGES,
  OLD_RESULT_CAP,
  RECENT_RESULT_CAP,
  trimLatestUser,
  trimOlderUser,
  capResult,
  latestUserIndex,
  promptTokenEstimate,
} from "./claude-prompt-trim.mjs";

const ORG_FALLBACK = "b79b5a8f-fb50-46f9-a880-cca896a65ad6";
// Claude Desktop 4.4212 (October 2026) moved its user data out of the AppX
// package redirect to %LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc. The old
// Packages\...\LocalCache\Roaming\Claude path still exists as an empty
// symlink loop (`.user-data-left.claude_pzs8sxrjxfjjc` nested into itself).
// Reading from the stale path loses the website backup's cookie DB. The OAuth
// API path does not read cookies; its own token comes from Local State/cache.
const COOKIE_DB = CLAUDE_COOKIE_DB;
const LOCAL_STATE = LOCAL_STATE_PATH;
const COPY_PS1 = join(import.meta.dirname, "_claude_copy_locked.ps1");
// §74: FLASH_CLAUDE_ACCOUNTS is for offline proofs only (a sandbox accounts
// folder, so a proof of the /control id checks can never touch the real one).
const ACCOUNTS_DIR = process.env.FLASH_CLAUDE_ACCOUNTS || join(import.meta.dirname, "claude-accounts");
const ACTIVE_PATH = join(ACCOUNTS_DIR, "active.json");
// §74: FLASH_CLAUDE_STATE / FLASH_WIRE_LOG / FLASH_OAUTH_AUTH exist for the
// offline proof runner only (it points them at a temp folder). Before §74 every
// offline proof that called openCompletion appended rows (with u5h=0, u7d=0) to
// the live claude-wire.log that the token and quota audits read. Unset in the
// live slot, so the defaults below are what production uses.
const STATE_PATH = process.env.FLASH_CLAUDE_STATE || join(import.meta.dirname, "claude-desktop-state.json");
const ZERO_PARENT = "00000000-0000-4000-8000-000000000000";
const WIRE_LOG = process.env.FLASH_WIRE_LOG || join(import.meta.dirname, "claude-wire.log");
const SIZE_CENSUS_LOG = process.env.FLASH_SIZE_CENSUS_LOG || join(import.meta.dirname, "claude-size-census.log");
// The transport's OAT. When it is absent or expired, ensureOAuthAccess imports
// a fresh Desktop cache token before the API call.
const OAUTH_AUTH = process.env.FLASH_OAUTH_AUTH || DEFAULT_OAUTH_AUTH;
// §78 2026-11-08: FLASH_ANTHROPIC_BASE marks a SANDBOXED transport, for the
// lifecycle matrix (_proof_lifecycle_matrix.mjs) that runs the whole Claude
// route against a fake Messages API in a temp folder. Until §78 the API URL was
// hardcoded in two places, so the Claude route (where §76, §77 and §77b all
// happened) had never run end to end offline; the Go route had since §74.
// When set: the Messages API base is this URL; the transport is API ONLY (no
// claude.ai website fallback, and the Claude Desktop login is never read, so
// no PowerShell cookie copy runs on the real machine); and the background
// jobs stay off (startClaudeTransport). Unset in the live slot.
const ANTHROPIC_BASE = String(process.env.FLASH_ANTHROPIC_BASE || "").replace(/\/+$/, "");
export const SANDBOXED = ANTHROPIC_BASE !== "";
const MESSAGES_URL = `${ANTHROPIC_BASE || "https://api.anthropic.com"}/v1/messages`;
const CODE_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * One row of claude-wire.log. §74d: named fields (was ten positional
 * arguments called in three shapes, where a swap was invisible). Exported for
 * the behaviour proof that reads the rows back (_proof_s74d_wire_row.mjs).
 */
export function noteWire({ model, effort, status, promptChars, transport, usage, requestId, systemChars, toolsChars, markerInfo, session, durationMs, error, bodyBytes } = {}) {
  const row = { at: new Date().toISOString(), model, effort: effort || null, status };
  if (promptChars) row.promptChars = promptChars;
  if (bodyBytes) row.bodyBytes = bodyBytes;
  // §41 2026-10-30: separate `systemChars` + `toolsChars` from `promptChars`
  // (which is messages-only) so Bug A — cache invalidation at tool-result
  // inflection — is self-diagnosing on the NEXT occurrence. On 2026-10-31
  // 00:09:50 UTC, the messages array grew by 1,985 chars between request
  // 2322 and 2324 but Anthropic saw input tokens jump from 708k to 899k
  // (cacheRead dropped from 12,805 to 0, cost $4.50 for a single-token
  // empty end_turn). The 190k-token delta can't come from 1,985 chars of
  // messages — so the system prompt or tools array must have changed.
  // Without this instrumentation, the only path to isolate which was to
  // reproduce the bug (expensive at $4.50/shot). With it, the next
  // occurrence writes systemChars + toolsChars at the request-fired row
  // and the diff is a one-grep answer.
  if (systemChars) row.systemChars = systemChars;
  if (toolsChars) row.toolsChars = toolsChars;
  // §46 2026-10-31: §41's data was enough to rule out system+tools as the
  // Bug A cause but not enough to identify the real one. On 2026-10-31
  // 05:35:39 UTC, cacheRead collapsed from 402,648 to 12,805 and cacheWrite
  // ballooned to 379,961 (full prefix rewrite) between two consecutive
  // requests 18 seconds apart. promptChars grew by 1,193 (0.07%),
  // systemChars/toolsChars unchanged, no compact event in flash-slot.log.
  // The only remaining explanation is a cache_control MARKER POSITION
  // shift — either the engine placed the marker on a different message index this
  // turn, or there were >4 markers and Anthropic silently dropped the
  // oldest. §46 logs the total marker count and WHERE they sit so the
  // next drift occurrence pinpoints the movement:
  //   markerCount:     total cache_control markers in the final body
  //   markersInTools:  how many are in body.tools
  //   markersInSystem: how many are in body.system
  //   markerMsgIdxs:   positions (indexes) of markers inside body.messages
  // A drift pair where markerMsgIdxs differs by 1 (e.g. [18,19] → [19,20])
  // confirms the engine is placing markers on moving targets; the fix would be to
  // either pin markers to stable positions or override the engine's placement.
  if (markerInfo) {
    if (typeof markerInfo.markerCount === "number") row.markerCount = markerInfo.markerCount;
    if (typeof markerInfo.markersInTools === "number") row.markersInTools = markerInfo.markersInTools;
    if (typeof markerInfo.markersInSystem === "number") row.markersInSystem = markerInfo.markersInSystem;
    if (Array.isArray(markerInfo.markerMsgIdxs)) row.markerMsgIdxs = markerInfo.markerMsgIdxs;
    // §74: revertRefusal / dedupe stats are written by the shared pipeline to
    // bridge/context-pipeline.log (both routes), no longer to this log.
    if (markerInfo.rl) row.rl = markerInfo.rl; // §64 subscription bucket after this request
    if (markerInfo.staleElide) row.staleElide = markerInfo.staleElide; // §63
    if (markerInfo.bodyFit) row.bodyFit = markerInfo.bodyFit;
    if (markerInfo.imageOffload) row.imageOffload = markerInfo.imageOffload;
    if (markerInfo.outputRoom) row.outputRoom = markerInfo.outputRoom; // §82 max_tokens cap that bit
    if (markerInfo.thinkingShape) row.thinkingShape = markerInfo.thinkingShape; // §88 legacy thinking rewritten to adaptive
    // §84: this row was paid for by a saved Console key, not the subscription.
    // Kept beside transport "api" so every existing audit filter still matches.
    if (markerInfo.apiKey) row.apiKey = true;
  }
  if (transport) row.transport = transport;
  // §32 2026-10-30: `request_id` (from `anthropic-request-id` or `request-id`
  // response headers) is Anthropic's correlation handle. Capture it on every
  // wire row so a support ticket or a 429/5xx audit can grep by id without
  // walking the whole flash-slot.log.
  if (requestId) row.requestId = String(requestId);
  if (usage && typeof usage === "object") {
    if (Number(usage.cache_creation_input_tokens)) row.cacheWrite = Number(usage.cache_creation_input_tokens);
    if (Number(usage.cache_read_input_tokens)) row.cacheRead = Number(usage.cache_read_input_tokens);
    if (Number(usage.input_tokens)) row.inputTokens = Number(usage.input_tokens);
    if (Number(usage.thinkingDropped)) row.thinkingDropped = Number(usage.thinkingDropped); // §86 block_binding drops
    // The API returns cache_creation.ephemeral_1h_input_tokens vs
    // ephemeral_5m_input_tokens so we can tell which TTL the write landed on.
    // ephemeral_1h > 0 is the signal that extended-cache-ttl-2025-04-11 is
    // doing its job on the stable prefix.
    const cc = usage.cache_creation;
    if (cc && typeof cc === "object") {
      if (Number(cc.ephemeral_1h_input_tokens)) row.cacheWrite1h = Number(cc.ephemeral_1h_input_tokens);
      if (Number(cc.ephemeral_5m_input_tokens)) row.cacheWrite5m = Number(cc.ephemeral_5m_input_tokens);
    }
    // output_tokens on message_start is 0; the real completion size lands on
    // the final message_delta, captured below in the stream handler.
    if (Number(usage.output_tokens)) row.outputTokens = Number(usage.output_tokens);
    if (usage.stop_reason) row.stopReason = String(usage.stop_reason);
    if (usage.blocks) row.blocks = String(usage.blocks).slice(0, 200);
    // thinking_tokens is the slice of output_tokens Opus spent on reasoning
    // (interleaved thinking + regular). Useful for cost auditing: on Opus 4.7
    // thinking tokens are the same price as other output.
    const od = usage.output_tokens_details;
    if (od && typeof od === "object" && Number(od.thinking_tokens)) {
      row.thinkingTokens = Number(od.thinking_tokens);
    }
    // §60: server-side context edit applied on this turn (clear_tool_uses).
    const edits = usage.context_management?.applied_edits;
    if (Array.isArray(edits) && edits.length) {
      row.clearedInputTokens = edits.reduce((a, e) => a + (Number(e?.cleared_input_tokens) || 0), 0);
      row.clearedToolUses = edits.reduce((a, e) => a + (Number(e?.cleared_tool_uses) || 0), 0);
    }
    // §153: server-side web_search/web_fetch spend real money and tokens, and
    // the proxy appends both tools to every request. Log any actual use so a
    // silent search habit is visible in the report.
    const stu = usage.server_tool_use;
    if (stu && typeof stu === "object") {
      if (Number(stu.web_search_requests)) row.webSearches = Number(stu.web_search_requests);
      if (Number(stu.web_fetch_requests)) row.webFetches = Number(stu.web_fetch_requests);
    }
  }
  // §74: logging must never change the outcome of a turn. noteWire runs AFTER
  // a successful API response too; an unguarded append that threw (disk full,
  // a sharing violation) made openApiCompletion throw with the answer already
  // streaming, and openCompletion then silently fell back to the website path.
  // §153: per-turn token accounting. `contextTokens` is the whole prompt the
  // model read (cached + written + uncached), `uncachedTokens` is what the
  // quota paid full price for, and costUsd uses the family's real cache rates
  // (Fable 5.2 read 0.025x, 1h writes 2x). One row now answers "what burned".
  if (Number.isFinite(durationMs)) row.durationMs = Math.max(0, Math.round(durationMs));
  if (session) row.session = String(session).slice(0, 64);
  // §154: a refused turn used to carry only its status; the API's sentence
  // naming the bad block lived in a thrown Error and the host's stderr was not
  // in the slot log. Persist it on the row, capped.
  if (typeof error === "string" && error.trim()) row.error = error.replace(/\s+/g, " ").trim().slice(0, 1000);
  if (usage && typeof usage === "object") {
    const tokIn = Number(usage.input_tokens) || 0;
    const tokRead = Number(usage.cache_read_input_tokens) || 0;
    const tokWrite = Number(usage.cache_creation_input_tokens) || 0;
    const tokOut = Number(usage.output_tokens) || 0;
    const contextTokens = tokIn + tokRead + tokWrite;
    if (contextTokens > 0) {
      row.contextTokens = contextTokens;
      row.uncachedTokens = tokIn + tokWrite + tokOut;
      row.cacheHitPct = Math.round((tokRead / contextTokens) * 1000) / 10;
    }
    const rates = factsFor(String(model || "")).cost;
    if (rates && contextTokens + tokOut > 0) {
      const cc = usage.cache_creation;
      const tokW5 = Number(cc?.ephemeral_5m_input_tokens) || 0;
      const tokW1 = Number(cc?.ephemeral_1h_input_tokens) || 0;
      const tokOther = Math.max(0, tokWrite - tokW5 - tokW1);
      const usd = (
        tokIn * rates.input
        + tokRead * rates.cacheRead
        + tokW5 * rates.cacheWrite
        + tokW1 * (rates.cacheWrite1h ?? rates.input * 2)
        + tokOther * rates.cacheWrite
        + tokOut * rates.output
      ) / 1e6;
      row.costUsd = Number(usd.toFixed(6));
    }
  }
  try {
    appendFileSync(WIRE_LOG, `${JSON.stringify(row)}\n`);
  } catch (error) {
    try { process.stderr.write(`claude-desktop wire-log write failed: ${String(error?.message || error).slice(0, 160)}\n`); } catch { /* stderr gone */ }
  }
  // §69s-v5 2026-11-07 — observe request-size behavior. OAT responses
  // don't include the `anthropic-ratelimit-input-tokens-limit` header,
  // so `recordAnthropicLimits` never fires for the owner's Opus traffic
  // even though it's going direct to api.anthropic.com with the real
  // 1M beta. The wire log proves real 1M works (307K cache-read on Opus
  // 4.7 was observed 2026-11-07 08:58), so we forward that evidence to
  // meta.json for the overlay to upgrade `cursor-max` → `flash-verified`.
  // Fire-and-forget; a disk hiccup never blocks the response.
  if (Number(row.inputTokens) + Number(row.cacheRead) + Number(row.cacheWrite) > 0 && status === 200 && model) {
    setImmediate(() => {
      void import("./claude-accounts.mjs").then((mod) => {
        mod.recordUsageSample?.({
          inputTokens: Number(row.inputTokens) || 0,
          cacheRead:   Number(row.cacheRead)   || 0,
          cacheWrite:  Number(row.cacheWrite)  || 0,
          model,
          at: Date.now(),
          requestId: row.requestId,
        });
      }).catch(() => {});
    });
  }
}
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/3.6556.2 Chrome/140.0.7339.249 Electron/44.9.3 Safari/537.36";

let jarCache = null;

// §74d: no request to Anthropic or claude.ai may wait forever. A black-holed
// connection used to park the Cursor turn with no headers until the OS TCP
// timeout (x3 API attempts). The timer covers only the wait for response
// headers; a long answer then streams for as long as it needs, and the
// stream itself is guarded by STREAM_IDLE_MS in the reader loop.
const HEADER_TIMEOUT_MS = Number(process.env.FLASH_CLAUDE_HEADER_TIMEOUT_MS) || 120_000;
const STREAM_IDLE_MS = Number(process.env.FLASH_CLAUDE_STREAM_IDLE_MS) || 180_000;

/** §149: one signal that aborts when any of its sources does. */
function mergedSignal(...signals) {
  const live = signals.filter(Boolean);
  if (live.length <= 1) return live[0] || null;
  const controller = new AbortController();
  const abort = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  for (const signal of live) {
    if (signal.aborted) {
      abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => abort(signal.reason), { once: true });
  }
  return controller.signal;
}

export async function fetchHeaders(url, init = {}, ms = HEADER_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`no response headers within ${Math.round(ms / 1000)} s`)), ms);
  // §149: the caller's signal (the owner stopped the turn) must close the
  // upstream request too. Before this, the header timer's signal replaced it,
  // so an abandoned Claude request kept generating to the last token.
  const outer = init.signal || null;
  try {
    return await fetch(url, { ...init, signal: mergedSignal(controller.signal, outer) });
  } catch (error) {
    if (outer?.aborted) throw outer.reason ?? error;
    if (controller.signal.aborted) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** §74d: one read from a stream, or a rejection after `ms` with nothing. */
function readWithin(reader, ms) {
  let timer;
  return Promise.race([
    reader.read(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`stream idle ${Math.round(ms / 1000)} s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function openCookie(blob, key) {
  const raw = Buffer.from(blob);
  if (raw.length < 31 || raw.subarray(0, 3).toString() !== "v10") return null;
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(3, 15));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plain = Buffer.concat([decipher.update(raw.subarray(15, raw.length - 16)), decipher.final()]);
  const full = plain.toString("utf8");
  if (!full.includes("\uFFFD")) return full;
  const body = plain.length > 32 ? plain.subarray(32).toString("utf8") : "";
  return body.includes("\uFFFD") ? null : body;
}

// §74 2026-11-07: measured with a CPU profile of the live slot
// (bridge/_audit_profile_slot.mjs): the panel's identity and usage pollers
// called the cookie read through execFileSync powershell every ~15 s, and
// each call froze the slot's event loop for ~2.4 s (copy ~2.2 s, key
// ~0.25 s). Both routes and every chat stalled with it: 2608
// "event-loop-blocked" lines in flash-slot.log. The pollers now use the async
// loader below, and the DPAPI key (which changes only when Local State is
// rewritten) is cached by file mtime for every path.
const DPAPI_SCRIPT = [
  "Add-Type -AssemblyName System.Security",
  "$local = Get-Content -Raw $env:FLASH_LOCAL_STATE | ConvertFrom-Json",
  "$enc = [Convert]::FromBase64String($local.os_crypt.encrypted_key)",
  "$prot = New-Object byte[] ($enc.Length - 5)",
  "[Array]::Copy($enc, 5, $prot, 0, $prot.Length)",
  "$key = [System.Security.Cryptography.ProtectedData]::Unprotect($prot, $null, 'CurrentUser')",
  "[Convert]::ToBase64String($key)",
].join("; ");
const keyCache = new Map();

function keyStamp(localState) {
  try { return statSync(localState).mtimeMs; } catch { return null; }
}

function keyFromOutput(out) {
  const line = String(out).trim().split(/\r?\n/).filter(Boolean).pop();
  return Buffer.from(line || "", "base64");
}

function cachedKey(localState) {
  const hit = keyCache.get(localState);
  const stamp = keyStamp(localState);
  return hit && stamp !== null && hit.stamp === stamp ? hit.key : null;
}

function rememberKey(localState, key) {
  const stamp = keyStamp(localState);
  if (stamp !== null && key.length === 32) keyCache.set(localState, { stamp, key });
  return key;
}

function runPowershell(args, env) {
  return new Promise((resolve, reject) => {
    execFile("powershell", args, { encoding: "utf8", windowsHide: true, env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

async function dpapiKeyAsync(localState = LOCAL_STATE) {
  const hit = cachedKey(localState);
  if (hit) return hit;
  const out = await runPowershell(["-NoProfile", "-Command", DPAPI_SCRIPT], { ...process.env, FLASH_LOCAL_STATE: localState });
  return rememberKey(localState, keyFromOutput(out));
}

// §74d: the synchronous key read and cookie copy are gone. Every caller
// (the Claude turn's website fallback, account save, sign-in, pollers) now
// awaits these, so no PowerShell spawn can freeze the slot's event loop.
// `windowsHide: true` (in runPowershell) sets CREATE_NO_WINDOW; without it the
// detached slot made Windows open a console per call (§59 "flashing terminal").
//
// Claude Desktop runs several claude.exe processes, and a stale one from an
// earlier build can still hold a Cookies handle. Newest first reaches the
// running app; the first PID whose copy is non-empty wins. The copy script
// exits 0 on "not-found" and leaves dest alone, so dest is removed before
// each try (a copy left by an earlier PID would otherwise pass as this one's).
async function copyCookieDbAsync(dest) {
  const listed = await runPowershell(["-NoProfile", "-Command", "Get-Process claude -ErrorAction SilentlyContinue | Sort-Object StartTime -Descending | Select-Object -ExpandProperty Id"]);
  const pids = listed.split(/\r?\n/).map((part) => part.trim()).filter(Boolean);
  if (pids.length === 0) throw new Error("No claude.exe process found");
  for (const pid of pids) {
    try {
      rmSync(dest, { force: true });
      await runPowershell(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", COPY_PS1, "-ProcessId", pid, "-NameEnds", "\\Network\\Cookies", "-Dest", dest]);
      if (existsSync(dest) && statSync(dest).size > 0) return;
    } catch {
      // next process
    }
  }
  throw new Error("No claude.exe PID held a non-empty Network\\Cookies handle");
}

export async function readCookieJarAsync(cookiePath, localState = LOCAL_STATE) {
  return decodeCookieJar(cookiePath, await dpapiKeyAsync(localState));
}

function decodeCookieJar(cookiePath, key) {
  const db = new DatabaseSync(cookiePath, { readOnly: true });
  const pairs = [];
  let orgId = ORG_FALLBACK;
  // §74: close in `finally`: a throw mid-loop left the handle open, and on
  // Windows an open handle also keeps the temp copy from being deleted.
  try {
    for (const row of db.prepare("select host_key, name, encrypted_value from cookies").all()) {
      if (!String(row.host_key).includes("claude.ai")) continue;
      // §74d: one row that will not decrypt (another key, a torn write) is
      // skipped; it used to throw and fail every Claude turn.
      let value = null;
      try { value = openCookie(row.encrypted_value, key); } catch { continue; }
      if (!value) continue;
      if (row.name === "lastActiveOrg") orgId = value;
      pairs.push(`${row.name}=${value}`);
    }
  } finally {
    db.close();
  }
  if (!pairs.some((pair) => pair.startsWith("sessionKey="))) {
    throw new Error("Claude Desktop session cookie is missing. Sign in again in Claude Desktop.");
  }
  return { cookie: pairs.join("; "), orgId };
}

// §74 2026-11-07: every copy of Claude Desktop's cookie database (an
// encrypted credential store) used to stay in %TEMP% forever: loadSession
// copies it about every 15 s while a Claude chat is active. Measured: 6437
// claude-ck-* folders, 169 MB, since 2026-10-24. The copy is now read and
// removed in one step, and old copies are swept once per transport start.
const COOKIE_COPY_PREFIX = "claude-ck-";

/** §74: remove leftover cookie-database copies older than 10 minutes. Never throws. */
export function sweepCookieCopies(root = tmpdir(), olderThanMs = 10 * 60 * 1000) {
  let removed = 0;
  let names = [];
  try { names = readdirSync(root); } catch { return 0; }
  const cutoff = Date.now() - olderThanMs;
  for (const name of names) {
    if (!name.startsWith(COOKIE_COPY_PREFIX)) continue;
    const full = join(root, name);
    try {
      if (statSync(full).mtimeMs > cutoff) continue;
      rmSync(full, { recursive: true, force: true });
      removed += 1;
    } catch { /* in use or gone */ }
  }
  return removed;
}

export async function snapshotLiveCookies(destPath) {
  await copyCookieDbAsync(destPath);
}

/**
 * §74d: a saved account can be used when Flash holds a login for it: a
 * `Cookies` copy taken from Desktop, or a `session.bin` written by Flash's own
 * Sign in. activeAccountId used to accept only `Cookies`, so an account
 * signed in through Flash showed as selected but was never the one used.
 * §84: `key.bin` (an Anthropic API key) is the third kind and the same rule.
 */
export function accountUsable(id) {
  const name = String(id || "");
  if (!name || name === "desktop") return false;
  const folder = join(ACCOUNTS_DIR, name);
  // §84: key.bin is an API-key account (§84); it has no website login but it
  // is a usable, selectable row all the same.
  return existsSync(join(folder, "Cookies")) || existsSync(join(folder, "session.bin")) || existsSync(join(folder, "key.bin"));
}

/**
 * Which cookie jar Flash sends. "desktop" copies the Store app's live
 * Cookies file (one account; the MSIX login always returns to that folder).
 * A saved id uses bridge/claude-accounts/<id>/Cookies, a DPAPI-encrypted
 * copy taken while Desktop was signed into that account. Flash does not
 * swap Desktop's own files: quitting and replacing them is how account
 * switchers work, and a half-written swap is the login loop.
 */
export function activeAccountId() {
  try {
    const parsed = JSON.parse(readFileSync(ACTIVE_PATH, "utf8"));
    const id = String(parsed.id || "desktop");
    if (accountUsable(id)) return id;
  } catch {
    // missing file means follow Desktop
  }
  return "desktop";
}

export function clearSessionCache() {
  jarCache = null;
}

async function readOwnedSession(accountId) {
  if (!accountId || accountId === "desktop") return null;
  const bin = join(ACCOUNTS_DIR, accountId, "session.bin");
  if (!existsSync(bin)) return null;
  let packed;
  try {
    packed = JSON.parse(await unprotectTextAsync(readFileSync(bin, "utf8")));
  } catch {
    throw new Error("The saved Claude sign-in could not be read. Sign in again from Flash.");
  }
  if (!packed?.cookie || !String(packed.cookie).includes("sessionKey=")) {
    throw new Error("The saved Claude sign-in is missing. Sign in again from Flash.");
  }
  return { cookie: packed.cookie, orgId: packed.orgId || ORG_FALLBACK };
}

/**
 * §74d: the one session loader (all async). Desktop's live jar is cached
 * 15 s, a saved account's 10 min; `force` skips the cache.
 */
async function loadSessionAsync(force, accountId) {
  const freshFor = accountId === "desktop" ? 15_000 : 10 * 60 * 1000;
  if (jarCache && !force && jarCache.id === accountId && Date.now() - jarCache.at < freshFor) return jarCache;
  if (accountId === "desktop") return loadLiveDesktopSessionAsync();
  const jar = await readOwnedSession(accountId) || await readCookieJarAsync(join(ACCOUNTS_DIR, accountId, "Cookies"));
  const session = { ...jar, id: accountId, at: Date.now() };
  if (accountId === activeAccountId()) jarCache = session;
  return session;
}

export function loadDesktopSessionAsync(force = false) {
  return loadSessionAsync(force, activeAccountId());
}

export function loadAccountSessionAsync(id, force = false) {
  return loadSessionAsync(force, id);
}

let liveFlight = null;

/**
 * §74: Claude Desktop's live login, read without freezing the slot.
 * Concurrent callers (identity + usage pollers, a turn) share one read.
 */
export function loadLiveDesktopSessionAsync() {
  // §78: the one choke point every real-machine login read goes through
  // (website fallback, usage warmers, identity pollers). A sandboxed transport
  // never reaches Claude Desktop's cookies; the callers' catch paths handle it.
  if (SANDBOXED) return Promise.reject(new Error("claude-desktop: sandboxed (FLASH_ANTHROPIC_BASE); the Claude Desktop login is not read"));
  if (liveFlight) return liveFlight;
  liveFlight = (async () => {
    const dir = mkdtempSync(join(tmpdir(), COOKIE_COPY_PREFIX));
    try {
      const dest = join(dir, "Cookies");
      await copyCookieDbAsync(dest);
      const jar = await readCookieJarAsync(dest);
      const session = { ...jar, id: "desktop", at: Date.now() };
      if (activeAccountId() === "desktop") jarCache = session;
      return session;
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* swept at the next transport start */ }
    }
  })().finally(() => { liveFlight = null; });
  return liveFlight;
}

export async function accountIdentity(session) {
  const response = await fetchHeaders("https://claude.ai/api/account", { headers: headersFor(session) }, 30_000);
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 120);
    throw new Error(`Claude account lookup failed (${response.status}): ${detail}`);
  }
  const data = await response.json();
  const memberships = Array.isArray(data.memberships) ? data.memberships : [];
  const match = memberships.find((item) => item?.organization?.uuid === session.orgId) || memberships[0] || {};
  const org = match.organization || {};
  const raw = String(org.plan_display_name || org.plan_display_label || org.analytics_subscription_plan || match.seat_tier || "");
  const known = {
    claude_free: "Free",
    claude_pro: "Pro",
    claude_max: "Max",
    claude_team: "Team",
    claude_enterprise: "Enterprise",
  };
  const plan = known[raw] || raw.replace(/^claude_/, "").replace(/_/g, " ");
  return {
    displayName: String(data.display_name || data.full_name || "Claude account"),
    plan,
    email: String(data.email_address || ""),
    // §69b 2026-11-05: expose the org id so the Flash panel can hide the
    // Desktop card when a saved account already represents the same org
    // (owner: "why is there 2 blooup accounts that are the same").
    orgId: String(session.orgId || org.uuid || ""),
  };
}

/**
 * Claude publishes two scales on the same field name.
 * The settings page is 0–100, except a bucket sometimes arrives as a fraction
 * (0.72 next to 94 on one payload, ClaudeMeter 2026). A fraction below 1 is
 * a percent. The number 1 on that page stays 1%, so a barely used account is
 * not treated as full and a healthy follow-up is not moved to a new thread.
 * The reply stream is the other scale: 0.02 is 2%, and 1 is the whole window.
 */
export function percentUsed(value, fractionAtOne = false) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const fractional = number > 0 && (fractionAtOne ? number <= 1 : number < 1);
  return Math.round(fractional ? number * 100 : number);
}

function windowPercent(block, fractionAtOne) {
  if (!block || typeof block !== "object") return null;
  if (block.status === "rejected" || block.status === "exceeded" || block.status === "rate-limited") return 100;
  return percentUsed(block.utilization ?? block.percent, fractionAtOne);
}

// §69q 2026-11-06 — the exact utilization as a 0..1 float. The burn-rate
// estimator in flash-switch/burn-rate.mjs needs raw precision to recover
// slopes on the order of 0.1 %/min; rounding to integer percent loses
// ~100x of resolution and makes short-horizon fits noisy. See
// _proof_burn_rate.mjs test 6: integer rounding costs ~2.6 % slope error
// on a 7-min trace at 0.3 %/min, exact floats recover it to <0.01 %.
export function windowFraction(block, fractionAtOne) {
  if (!block || typeof block !== "object") return null;
  if (block.status === "rejected" || block.status === "exceeded" || block.status === "rate-limited") return 1;
  const raw = Number(block.utilization ?? block.percent);
  if (!Number.isFinite(raw)) return null;
  // Same scale-detection rule as percentUsed: values < 1 are fractions
  // unless the UI scale is "0..1 where 1 means 1 %", which the completion
  // stream uses and fractionAtOne=true disables.
  const fractional = raw > 0 && (fractionAtOne ? raw <= 1 : raw < 1);
  return Math.max(0, Math.min(1, fractional ? raw : raw / 100));
}

// §69 2026-11-05: Flash panel wants Claude-style reset times under each
// window bar ("Resets at 7:00 PM"). The /usage response block may carry a
// reset timestamp under one of several names (resets_at, reset_at,
// resetsAt). Pick the first one that parses as an ISO date and surface it
// as an ISO string; when nothing valid is there the UI falls back to the
// burn-rate ETA alone.
function resetTime(block) {
  if (!block || typeof block !== "object") return null;
  for (const key of ["resets_at", "resetsAt", "reset_at", "resetAt", "resets", "next_reset_at"]) {
    const raw = block[key];
    if (!raw) continue;
    const ts = Date.parse(String(raw));
    if (Number.isFinite(ts)) return new Date(ts).toISOString();
  }
  return null;
}

export function usageFromAccount(data) {
  if (!data || typeof data !== "object") return null;
  const weekBlocks = [data.seven_day, data.seven_day_sonnet, data.seven_day_opus];
  const weekValues = weekBlocks
    .map((block) => windowPercent(block, false))
    .filter((value) => value !== null);
  const weekLeader = weekBlocks[
    weekBlocks.findIndex((block) => windowPercent(block, false) === (weekValues.length ? Math.max(...weekValues) : null))
  ] || null;
  // §69q: alongside the rounded integer percent, carry the raw 0..1
  // fraction so the burn-rate estimator can regress with full precision.
  // The old integer-only path would stutter on slow burns (see
  // _proof_burn_rate.mjs test 6). We pick the week leader's exact
  // fraction — the block that drove `week` — so the number and the
  // fraction stay in sync.
  const weekLeaderFraction = windowFraction(weekLeader, false);
  const usage = {
    fiveHour: windowPercent(data.five_hour, false),
    fiveHourExact: windowFraction(data.five_hour, false),
    week: weekValues.length ? Math.max(...weekValues) : null,
    weekExact: weekLeaderFraction,
    fiveHourResetsAt: resetTime(data.five_hour),
    weekResetsAt: resetTime(weekLeader),
    // §69e 2026-11-05 — owner: *"add this (last screenshot), it can be like
    // a 'flip' to view it"*. Claude's own Settings → Usage expands the week
    // bar into a per-product split (Claude Code / Chats / Cowork / Other).
    // The raw /usage payload carries it under `seven_day_breakdown.rows`.
    // Shape of each row: { key, display_name, percent }. We normalise
    // display_name → label and keep key for stable testing / icons.
    weekBreakdown: breakdownRows(data.seven_day_breakdown),
  };
  // §169: Max/Ultra carry a separate weekly scoped limit for Fable. It is not
  // one of the generic week blocks, so routing used to see only the 52 %
  // weekly total and report the 5-hour reset for a Fable 429. Keep the scoped
  // percent and reset when the usage payload names it.
  const fable = Array.isArray(data.limits)
    ? data.limits.find((limit) => String(limit?.kind || "").startsWith("weekly_scoped")
      && /fable/i.test(String(limit?.scope?.model?.display_name || limit?.scope?.model?.id || "")))
    : null;
  if (fable) {
    usage.fable = windowPercent(fable, false);
    usage.fableExact = windowFraction(fable, false);
    usage.fableResetsAt = resetTime(fable);
  }
  return usage.fiveHour === null && usage.week === null ? null : usage;
}

function breakdownRows(block) {
  const rows = block && Array.isArray(block.rows) ? block.rows : null;
  if (!rows) return null;
  const out = rows
    .map((r) => ({
      key: String(r?.key || "").trim(),
      label: String(r?.display_name || r?.label || r?.key || "").trim(),
      percent: Math.max(0, Math.min(100, Math.round(Number(r?.percent)))),
    }))
    .filter((r) => r.label && Number.isFinite(r.percent));
  return out.length ? out : null;
}

export async function accountUsage(session) {
  const response = await fetch(`https://claude.ai/api/organizations/${session.orgId}/usage`, {
    headers: headersFor(session),
    signal: usageLookupSignal(),
  });
  if (!response.ok) {
    const error = new Error("Claude usage lookup failed");
    error.status = response.status;
    throw error;
  }
  return usageFromAccount(await response.json());
}

function limitWindows(event) {
  const block = event?.message_limit && typeof event.message_limit === "object"
    ? event.message_limit
    : event;
  if (!block || typeof block !== "object") return null;
  const nested = block.rateLimit && typeof block.rateLimit === "object" ? block.rateLimit : null;
  const windows = block.windows || nested?.windows;
  return windows && typeof windows === "object" ? windows : null;
}

/**
 * Free accounts leave the usage page empty. The percent arrives on the
 * completion stream as message_limit.windows, and those utilizations are
 * fractions: 0.02 is 2%. Some captures nest the same windows under rateLimit.
 * A rejected window is treated as full. On this stream, 1 means the whole window.
 */
export function usageFromLimit(event) {
  const windows = limitWindows(event);
  if (!windows) return null;
  const fraction = (block) => windowPercent(block, true);
  const usage = { fiveHour: fraction(windows["5h"]), week: fraction(windows["7d"]) };
  return usage.fiveHour === null && usage.week === null ? null : usage;
}

export function accountPaths() {
  return { dir: ACCOUNTS_DIR, active: ACTIVE_PATH };
}

export function headersFor(session) {
  return {
    "Content-Type": "application/json",
    Accept: "text/event-stream, application/json",
    Cookie: session.cookie,
    Origin: "https://claude.ai",
    Referer: "https://claude.ai/new",
    "User-Agent": USER_AGENT,
  };
}


function oauthAccess() {
  try {
    const auth = JSON.parse(readFileSync(OAUTH_AUTH, "utf8")).anthropic || {};
    // One expiry rule for the stored token and the import path (shared module).
    return isStoredOAuthUsable(auth) ? String(auth.access) : "";
  } catch {
    return "";
  }
}

const OAUTH_IMPORT_RETRY_MS = 5 * 60_000;
let oauthImportInFlight = null;
let oauthImportRetryAt = 0;

/**
 * If the stored OAT is missing/expired, import the current Desktop cache token
 * before the API attempt. This is deliberately not part of the website path:
 * the website remains the backup when Desktop has no unexpired token either.
 *
 * One in-flight import is shared by concurrent turns, and a failure is not
 * retried for five minutes (otherwise every turn would spawn PowerShell).
 * The offline proof runner sets FLASH_OAUTH_AUTH to a sandbox; never read the
 * owner's Desktop cache from that context. A sandboxed transport has no
 * website at all, so it keeps its explicit no-token failure.
 */
async function ensureOAuthAccess() {
  const current = oauthAccess();
  if (current) return current;
  if (SANDBOXED || process.env.FLASH_OAUTH_AUTH) return "";
  if (Date.now() < oauthImportRetryAt) return "";
  if (oauthImportInFlight) return oauthImportInFlight;
  process.stderr.write("claude-desktop oauth: stored OAT is absent or expired; importing Claude Desktop cache token\n");
  oauthImportInFlight = (async () => {
    try {
      const result = await importFreshClaudeOAuth({ authPath: OAUTH_AUTH });
      const token = oauthAccess();
      if (result.ok && token) {
        oauthImportRetryAt = 0;
        process.stderr.write(`claude-desktop oauth: imported cache token expires=${result.expires}\n`);
        return token;
      }
      oauthImportRetryAt = Date.now() + OAUTH_IMPORT_RETRY_MS;
      process.stderr.write(`claude-desktop oauth: no usable Desktop token (${result.reason || "no-token"}); website remains the backup\n`);
      return "";
    } catch (error) {
      oauthImportRetryAt = Date.now() + OAUTH_IMPORT_RETRY_MS;
      const message = String(error?.message || error).replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 160);
      process.stderr.write(`claude-desktop oauth: import failed (${message}); website remains the backup\n`);
      return "";
    }
  })().finally(() => {
    oauthImportInFlight = null;
  });
  return oauthImportInFlight;
}

// §74d: the 4-marker guard and the logged census are one count now. They
// used to be two walks that disagreed when one message held two markers
// (the guard saw 4, the wire log said 3).
function cacheBreakpoints(body) {
  return describeCacheMarkers(body).markerCount;
}

// §46 2026-10-31: Per-segment breakpoint census for Bug A diagnosis. Returns
// `{markerCount, markersInTools, markersInSystem, markerMsgIdxs}`. See
// noteWire's §46 block for why. Cheap pass (one linear walk) — safe to call
// on every request. Called AFTER Pass 1-4 so the output reflects what
// Anthropic actually sees. markerCount counts every marker; markerMsgIdxs
// lists each message holding one, once.
export function describeCacheMarkers(body) {
  let total = 0;
  let inTools = 0;
  let inSystem = 0;
  const msgIdxs = [];
  const hasMarker = (block) => block && typeof block === "object" && block.cache_control;
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) if (hasMarker(tool)) { inTools += 1; total += 1; }
  }
  if (Array.isArray(body.system)) {
    for (const block of body.system) if (hasMarker(block)) { inSystem += 1; total += 1; }
  }
  if (Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i += 1) {
      const msg = body.messages[i];
      if (!Array.isArray(msg?.content)) continue;
      let inMessage = 0;
      for (const block of msg.content) if (hasMarker(block)) inMessage += 1;
      if (inMessage) { msgIdxs.push(i); total += inMessage; }
    }
  }
  return { markerCount: total, markersInTools: inTools, markersInSystem: inSystem, markerMsgIdxs: msgIdxs };
}

/**
 * the engine already sends Anthropic-shaped messages, so the API body is its body.
 * Two things are added: Claude Code's identity line, which the oat token is
 * refused without (a bare call answered 429, the same call with it 200), and
 * cache breakpoints when the engine set none. output_config is moved from the trailing
 * system message to the top level; see apiRequestBody.
 */
/**
 * Rewrite the engine's content-block aliases to Anthropic's schema. the engine stores an
 * assistant turn with `type: "toolCall"` + `thinkingSignature`; Anthropic
 * expects `tool_use` + `signature`. A thinking block without `signature`
 * fails the interleaved-thinking continuity check and is treated as if
 * the model never reasoned on the prior turn, so Opus starts cold on each
 * follow-up. `redacted_thinking` passes through untouched: the API returns
 * it when a safety filter hides a thinking block, and the caller must
 * echo it back verbatim on the next turn or the block is rejected.
 */
function normalizeBlock(block) {
  if (!block || typeof block !== "object") return block;
  if (block.type === "toolCall") {
    return { ...block, type: "tool_use" };
  }
  if (block.type === "thinking" && !block.signature && block.thinkingSignature) {
    const { thinkingSignature, ...rest } = block;
    return { ...rest, signature: thinkingSignature };
  }
  return block;
}

/** Anthropic's accepted tool_use id shape. */
const TOOL_ID_SHAPE = /^[a-zA-Z0-9_-]+$/;
const repairedToolIdsSeen = new Set();

/**
 * §150 2026-11-14 — Anthropic refuses an EMPTY tool_use id with
 * `messages.N.content.M.tool_use.id: String should match pattern
 * '^[a-zA-Z0-9_-]+$'` (claude-wire.log / flash-slot.log 2026-11-14: chat
 * 349d3d07 sent 118 turns whose messages[3].content[1].id was ""). The
 * transport forwarded it, every turn 400ed, openCompletion fell back to the
 * claude.ai website (no prompt cache) and re-sent the whole 230–247 KB prompt
 * — 118 full-price turns took the 5-hour session meter to 100 %.
 *
 * Cursor can persist a tool call without an id, and the matching tool_result
 * carries the same empty id. Mint a stable id from the block's position
 * (history is append-only, so the next turn mints the same id and the cache
 * prefix does not move), give the matching tool_result that id, and leave
 * every valid id alone.
 */
/**
 * §155 2026-11-14 — Anthropic also refuses a tool_use with an EMPTY name:
 * `messages.3.content.1.tool_use.name: String should have at least 1
 * character` (the resumed 939K-char Fable 5.2 chat, claude-wire.log 23:44Z).
 * A fallback-era transcript can carry the call with a valid id but no name;
 * every turn then dies before the model runs. Rename it to one stable
 * placeholder so the matching tool_result still pairs, the history keeps its
 * shape, and the next turn serializes the same bytes (cache prefix).
 */
const UNKNOWN_TOOL_NAME = "unknown_tool";
const repairedToolNamesSeen = new Set();
function repairToolNames(messages) {
  if (!Array.isArray(messages)) return 0;
  let repaired = 0;
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object" || block.type !== "tool_use") continue;
      if (typeof block.name === "string" && block.name.trim()) continue;
      block.name = UNKNOWN_TOOL_NAME;
      repaired += 1;
    }
  }
  return repaired;
}

function repairToolIds(messages) {
  if (!Array.isArray(messages)) return 0;
  const used = new Set();
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === "tool_use" && typeof block.id === "string" && TOOL_ID_SHAPE.test(block.id)) used.add(block.id);
    }
  }
  const pending = [];
  let repaired = 0;
  const mint = (mi, bi) => {
    let id = `toolu_r${mi}_${bi}`;
    for (let n = 2; used.has(id); n += 1) id = `toolu_r${mi}_${bi}_${n}`;
    used.add(id);
    return id;
  };
  messages.forEach((message, mi) => {
    if (!Array.isArray(message?.content)) return;
    message.content.forEach((block, bi) => {
      if (!block || typeof block !== "object") return;
      if (block.type === "tool_use") {
        if (typeof block.id === "string" && TOOL_ID_SHAPE.test(block.id)) return;
        block.id = mint(mi, bi);
        pending.push(block.id);
        repaired += 1;
        return;
      }
      if (block.type !== "tool_result") return;
      if (typeof block.tool_use_id === "string" && TOOL_ID_SHAPE.test(block.tool_use_id)) {
        if (pending[0] === block.tool_use_id) pending.shift();
        return;
      }
      block.tool_use_id = pending.length ? pending.shift() : mint(mi, bi);
      repaired += 1;
    });
  });
  return repaired;
}

/**
 * §27 2026-10-30 — Backlog E2 skill scan.
 *
 * Reads every `SKILL.md` under `~/.claude/skills/` (recursively, one level
 * deep is enough for the Claude Code convention `skills/<name>/SKILL.md`),
 * parses the YAML frontmatter for `name` + `description`, and returns one
 * `<claude_code_skills>…</claude_code_skills>` block that lists each.
 *
 * The result is cached for the life of the process. A fresh `~/.claude/
 * skills/<name>` added after boot shows up on the next bridge restart,
 * same cadence as Cursor's own `.cursor/skills` reminder.
 */
let claudeCodeSkillsCache; // undefined = not scanned yet; null = scanned, nothing to surface
export function loadClaudeCodeSkills(overrideRoot) {
  if (overrideRoot === undefined && claudeCodeSkillsCache !== undefined) return claudeCodeSkillsCache;
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const root = overrideRoot || (home ? join(home, ".claude", "skills") : "");
  const commit = (value) => {
    if (overrideRoot === undefined) claudeCodeSkillsCache = value;
    return value;
  };
  if (!root || !existsSync(root)) return commit(null);
  try {
    const entries = [];
    for (const name of readdirSync(root)) {
      if (name.startsWith(".")) continue;
      const skillDir = join(root, name);
      let st;
      try { st = statSync(skillDir); } catch { continue; }
      if (!st.isDirectory()) continue;
      const skillPath = join(skillDir, "SKILL.md");
      if (!existsSync(skillPath)) continue;
      let text = "";
      try { text = readFileSync(skillPath, "utf8"); } catch { continue; }
      // Minimal YAML frontmatter parse: pull the `description:` field. The
      // description may be inline, or a folded (`>-`) / literal (`|`) block
      // whose continuation lines are indented. Walk the body line by line:
      // start at `description:`, keep continuation lines (blank or indented
      // ≥ 1 space), stop at the next unindented `key:` line.
      const match = text.match(/^---\s*\n([\s\S]*?)\n---/);
      let description = "";
      if (match) {
        const lines = match[1].split(/\r?\n/);
        let i = 0;
        for (; i < lines.length; i += 1) if (/^description:/.test(lines[i])) break;
        if (i < lines.length) {
          const parts = [lines[i].replace(/^description:\s*/, "")];
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = lines[j];
            if (!next.trim()) { parts.push(""); continue; }
            if (/^[A-Za-z_][A-Za-z0-9_-]*:/.test(next)) break; // next top-level key
            parts.push(next);
          }
          description = parts.join(" ").replace(/^[>|\s-]+/, "").replace(/\s+/g, " ").trim();
        }
      }
      entries.push(`- ${skillPath}: ${description.slice(0, 500) || "(no description)"}`);
    }
    if (!entries.length) return commit(null);
    const block =
      `<claude_code_skills>\n` +
      `Claude Code skills live under ~/.claude/skills/. Each path below is a SKILL.md whose body you Read on demand when the task matches its description.\n` +
      entries.join("\n") +
      `\n</claude_code_skills>`;
    return commit(block);
  } catch {
    return commit(null);
  }
}

/**
 * §71 2026-11-07 — Always-apply skills system-prompt injection.
 *
 * Owner (06:46 UTC-6): *"implement what it said it will do so that the skills
 * I want always get sent no matter what [...] I don't want a bandage, I want
 * a system fix"*. Forensic data from the sibling chat (c01da0dd: 74 user
 * turns, 0 SKILL.md reads; 072f3003: first read at line 1113 of 3238) proved
 * the always-on user-rule text that says "read each SKILL.md in full with
 * the Read tool before your first reply" is routinely ignored. Text-level
 * instructions depend on agent compliance; this removes the dependency.
 *
 * Mechanism: inline the FULL body of each named SKILL.md into a dedicated
 * `<always_apply_skills>` system block. The model has the content in context
 * from byte zero — the "read first" step is unreachable because the content
 * is already there.
 *
 * Source of truth for the list is the owner's always-on user rule
 * (C:\\Users\\armad\\... user_rules). Duplicated here as a constant so the
 * bridge is self-contained; keep in sync when the owner edits the rule.
 *
 * Cache: existing §49 Pass 3 places a 1h-TTL cache_control marker on
 * system[last], so every request after the first hits the cached prefix.
 * Added bytes are paid once per cache lifetime, not per turn.
 *
 * Safety:
 *   - Idempotent (block carries a stable `<always_apply_skills>` opener; the
 *     push guards against re-adding when the engine's system already has it).
 *   - Per-skill body cap of 24 KiB so a pathologically large SKILL.md cannot
 *     blow up the prompt (current largest: document-changes @ 17.6 KiB).
 *   - Process-lifetime cache keyed by resolved skills root + list hash so a
 *     fresh slot picks up edits on restart (same cadence as
 *     loadClaudeCodeSkills; owner already runs `flash.ps1 restart-slot`
 *     after skill changes).
 *   - Graceful: missing skill dir or file is skipped silently; an empty
 *     result returns null so the push is suppressed.
 */
// §72 2026-11-07 — The always-apply loader moved to bridge/always-skills.mjs
// so the old slot (removed) (the OpenCode/the engine route) can inject the SAME block. The
// Claude route and the the engine route now share one content source, one list, one
// skipped-set, one cache. Keeping the names re-exported preserves the §71
// proof's import surface (`loadAlwaysApplySkills`, `ALWAYS_APPLY_SKILLS`,
// `parseAlwaysSkillsMdc`, `resolveAlwaysApplyList`).
//
// The real anti-drift guarantee is NOT the shared module (imports can drift
// as a new route is added). It is the §72 contract proof
// (_proof_s72_both_routes.mjs) which scans the final outgoing payload of
// every bridge-managed route and asserts the block is present byte-identical
// across all of them. A new route that forgets to inject fails the proof.
export {
  ALWAYS_APPLY_SKILLS,
  ALWAYS_APPLY_OPENER,
  loadAlwaysApplyBlock as loadAlwaysApplySkills,
  parseAlwaysSkillsMdc,
  resolveAlwaysApplyList,
} from "./always-skills.mjs";
import { loadAlwaysApplyBlock, bodyHasAlwaysBlock } from "./always-skills.mjs";
// §82: the max_tokens cap arithmetic lives with the compaction policy (one
// source for how a chat uses its window: trigger, verbatim share, output room).
import { charsPerTokenMeter, outputRoom } from "./output-room.mjs";

// §57 → §61b 2026-11-01 — the revert-refusal detector and strip moved to
// bridge/revert-refusal.mjs (shared with the old slot (removed)). See that file's header
// for why §57/§57b/§57c never reached the wire (the strip ran after fetch had
// sent the body) and why the detector was tightened. openApiCompletion now
// applies it BEFORE serializing the request.

// §82: the chars-per-token meter behind the max_tokens cap (one per process;
// every Claude request on this machine goes through this transport).
const bodyTokenMeter = charsPerTokenMeter();
export function noteBodyTokens(bodyChars, contextTokens) {
  return bodyTokenMeter.note(bodyChars, contextTokens);
}

/**
 * §82: cap `body.max_tokens` so input + max_tokens stays under the model's
 * window (the Messages API refuses otherwise, with an error the engine does not
 * treat as overflow). Mutates the body; returns what happened for the log.
 * The window is the Claude models' 1M (CLAUDE_CONTEXT_WINDOW in the old slot is
 * the same figure; a per-model override is not needed while every live Claude
 * model is a 1M model, and a smaller one only makes the API's own "prompt is
 * too long" fire earlier, which the engine recovers from).
 */
export function applyOutputRoom(body, { windowTokens = 1_000_000, meter = bodyTokenMeter } = {}) {
  const requested = Number(body?.max_tokens) || 0;
  const bodyChars = JSON.stringify(body?.messages || []).length + JSON.stringify(body?.system || []).length + JSON.stringify(body?.tools || []).length;
  const estInput = meter.estimateTokens(bodyChars);
  const maxTokens = outputRoom({ requestedMaxTokens: requested, estimatedInputTokens: estInput, windowTokens });
  const capped = requested > 0 && maxTokens < requested;
  if (capped) body.max_tokens = maxTokens;
  return { capped, maxTokens, requested, estInput, charsPerToken: meter.value };
}

/**
 * The effort the request asked for: top-level, on a trailing system message,
 * or in the thinking block. Shared by the API request builder.
 */
export function requestedEffort(body) {
  let effort = typeof body?.output_config?.effort === "string" ? body.output_config.effort : "";
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (typeof message?.output_config?.effort === "string") effort = message.output_config.effort;
  }
  if (!effort && typeof body?.thinking?.effort === "string") effort = body.thinking.effort;
  return effort;
}

/**
 * §135: one effective capability descriptor for the API transport.
 * requestedEffort() is what the row asked for; effort is what the model can
 * accept, so a clamp can never depend on which transport built the request.
 */
export function effectiveRequest(body) {
  const model = String(body?.model || "claude-sonnet-5-5");
  const requested = requestedEffort(body);
  const facts = factsFor(model);
  const effort = requested === "xhigh" && facts.effort && facts.effort !== "xhigh"
    ? facts.effort
    : requested;
  return { model, requested, effort };
}

// §88: how apiRequestBody tells its caller that it rewrote the thinking shape
// (a symbol key: JSON.stringify never sends it). openApiCompletion puts it on
// the wire row; the log line below is the census's signal.
export const THINKING_SHAPE = Symbol("flash.thinkingShape");
const thinkingShapeSeen = new Map();
const fallbacksStripped = new Set();
const identityStripped = new Set();
function noteThinkingShape(model, from, effort) {
  const key = `${model}|${from}|${effort}`;
  const n = (thinkingShapeSeen.get(key) || 0) + 1;
  thinkingShapeSeen.set(key, n);
  // the first one and then every 50th: one line names the model, the log is not flooded
  if (n === 1 || n % 50 === 0) {
    process.stderr.write(`claude-desktop thinking-shape-rewritten model=${model} from=${from} to=adaptive effort=${effort || "none"} n=${n}${effort ? "" : " (no effort reaches the provider: the worker's models.json entry lacks the request shape; run _sync_claude_models.mjs and restart the worker)"}\n`);
  }
}

export function apiRequestBody(anthropicBody, { apiKey = false, effective = effectiveRequest(anthropicBody) } = {}) {
  const body = { ...anthropicBody, stream: true };
  // §92 2026-11-10: the engine adds a top-level `fallbacks` array when the model entry
  // carries `compat.allowedFallbackModels`. Its models-store entry for
  // claude-fable-5-2 does (opus-5), and the API answered every Fable 5.2 turn
  // 400 "fallbacks: Extra inputs are not permitted" (claude-wire.log
  // 2026-11-10T12:33:58Z, 12:34:21Z, 12:34:41Z), so each turn fell to the
  // website and ran at its default effort. The field belongs to Anthropic's
  // server-side-fallback beta; this proxy sends its own anthropic-beta list
  // without that beta. Flash owns the model and the account, and a server-side
  // fallback would swap the model behind its routing, so drop the field. One
  // line per model per process keeps the decision visible in the log.
  if ("fallbacks" in body) {
    delete body.fallbacks;
    const key = String(body.model || "");
    if (!fallbacksStripped.has(key)) {
      fallbacksStripped.add(key);
      process.stderr.write(`claude-desktop fallbacks-stripped model=${key}\n`);
    }
  }
  delete body.output_config;
  // output-128k-2025-02-19 lifts the ceiling to 128k; keep the engine's own value when
  // it set one, else 64000. 32000 was still clipping Opus replies that mixed
  // long thinking with long tool arguments (§25). 128000 is reserved for a
  // client that explicitly requests it; a blanket default that high can waste
  // quota on short turns. 64000 covers every reply shape we've seen in the
  // wire log over the past week without approaching the subscription cap.
  if (!Number(body.max_tokens)) body.max_tokens = 64000;
  // the engine sends the active effort as output_config on a trailing system message
  // with empty content; the API answers "messages.1.output_config: Extra
  // inputs are not permitted". It does accept effort at the top level, so the
  // last one is hoisted there and the empty carrier messages are dropped.
  const hoistedSystem = [];
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  body.messages = rawMessages
    .map((message) => {
      if (!message || typeof message !== "object") return message;
      const { output_config, ...rest } = message;
      // the engine stores assistant content as `toolCall` and `thinkingSignature`;
      // Anthropic expects `tool_use` and `signature`. Without `signature`
      // on a thinking block, the interleaved-thinking beta cannot validate
      // the model's prior reasoning and treats the block as unattested, so
      // continuation turns lose their mid-loop context. Normalize before
      // the body leaves our hands. Image blocks pass through unchanged.
      if (Array.isArray(rest.content)) {
        rest.content = rest.content.map((block) => normalizeBlock(block));
      }
      return rest;
    })
    .filter((message) => {
      if (message?.role !== "system") return true;
      // §74d: the Messages API refuses role "system" inside messages, so a
      // non-empty one is moved into the system blocks (below) instead of
      // being forwarded; the empty effort carriers are just dropped.
      const content = message.content;
      const texts = Array.isArray(content)
        ? content.map((block) => (typeof block === "string" ? block : block?.type === "text" ? String(block.text || "") : ""))
        : [String(content ?? "")];
      for (const text of texts) if (text.trim()) hoistedSystem.push({ type: "text", text });
      return false;
    });
  // §150: a tool call with no id would be refused by the API for every turn
  // that carries it (see repairToolIds). Repair before the body is serialized.
  const repairedIds = repairToolIds(body.messages);
  if (repairedIds) {
    const signature = `${String(body.model || "")}|${repairedIds}`;
    if (!repairedToolIdsSeen.has(signature)) {
      repairedToolIdsSeen.add(signature);
      process.stderr.write(`claude-desktop tool-id-repaired model=${String(body.model || "")} n=${repairedIds}\n`);
    }
  }
  // §155: same for an empty tool name (see repairToolNames).
  const repairedNames = repairToolNames(body.messages);
  if (repairedNames) {
    const signature = `${String(body.model || "")}|${repairedNames}`;
    if (!repairedToolNamesSeen.has(signature)) {
      repairedToolNamesSeen.add(signature);
      process.stderr.write(`claude-desktop tool-name-repaired model=${String(body.model || "")} n=${repairedNames}\n`);
    }
  }
  if (effective.effort) body.output_config = { effort: effective.effort };
  // §117: the native Anthropic adapter enables thinking with the adaptive
  // shape for every effort-capable row. Haiku 4.x (and other legacy-enabled
  // families) refuse that shape; the Claude child translates it to the
  // family's documented `enabled` + budget form and drops the effort field.
  // This is the reverse of the §87 adaptive-always net below and keeps the
  // model-family knowledge in claude-models.mjs.
  const thinkingFacts = factsFor(String(body.model || ""));
  // §135: effectiveRequest() already applied the facts clamp for both
  // transports; this adapter only shapes the API body. The legacy branch
  // below drops effort when thinking is enabled.
  if (thinkingFacts.thinking === "enabled" && body.thinking && typeof body.thinking === "object") {
    if (body.thinking.type === "adaptive") {
      body.thinking = { type: "enabled", budget_tokens: Math.max(1024, Math.floor(thinkingFacts.maxTokens / 4)) };
    }
    delete body.output_config;
  }
  // §87 2026-11-10 (restored in §88): Fable 5.2 and the other adaptive-always
  // families refuse the engine's legacy `thinking: { type: "enabled", budget_tokens }`
  // with 400 "thinking.type.enabled is not supported for this model". The
  // legacy shape arrives when the worker's models.json entry for the model
  // has no request shape (the §86 sync wrote such an entry for
  // claude-fable-5-2; §88 makes the sync inherit the shape, so a worker
  // started since then sends adaptive thinking and the picked effort itself).
  // This is the net under that: the request is rewritten to adaptive so the
  // turn is served, and because a rewritten request carries NO effort (the engine sent
  // none: it had clamped the pick and spent it as a budget), every rewrite is
  // logged and marked on the wire row. It ran silently on 2026-11-10 and the
  // owner's xhigh pick went out as the model default for every request.
  // Families that still take legacy enabled thinking keep their shape.
  if (
    factsFor(String(body.model || "")).thinking === "adaptive-always"
    && body.thinking && typeof body.thinking === "object"
    && (body.thinking.type !== "adaptive" || "budget_tokens" in body.thinking)
  ) {
    const from = `${String(body.thinking.type || "none")}${"budget_tokens" in body.thinking ? "+budget" : ""}`;
    body.thinking = { type: "adaptive" };
    Object.defineProperty(body, THINKING_SHAPE, { value: { from, effort: effective.effort || "" }, enumerable: false });
    noteThinkingShape(String(body.model || ""), from, effective.effort || "");
  }
  // §86 2026-11-10: a replayed thinking block is bound to the exact prefix
  // (system prompt, tools, every earlier message) it was minted under. Any
  // edit before it — a stable-block delta, a dedupe pointer, a revert, a
  // compaction, a different tool list — makes the API refuse the whole
  // request: 400 "Invalid `signature` in `thinking` block. The block is bound
  // to a different conversation" (platform.claude.com/docs/en/build-with-claude/
  // thinking-troubleshooting). The documented remedy is the one the engine already
  // sends: `thinking.block_binding.prefix_mismatch_behavior: "drop_block"`
  // with the `thinking-binding-controls-2026-08-01` beta, under which the API
  // drops the stale block itself and lists it in `input_transformations`.
  // Until §86 this proxy STRIPPED block_binding and never sent the beta (an
  // earlier build of the API rejected the field without the beta), so every
  // prefix change since then has cost a 400 and, on 2026-11-09, 25 failed
  // requests on the API-key route. Probes A–D (CHANGES §86) show the same
  // subscription-minted block accepted under a changed prefix with drop_block
  // and refused without it.
  if (body.thinking && typeof body.thinking === "object" && body.thinking.type === "adaptive") {
    const binding = body.thinking.block_binding;
    if (!binding || typeof binding !== "object" || !binding.prefix_mismatch_behavior) {
      body.thinking = { ...body.thinking, block_binding: { prefix_mismatch_behavior: "drop_block" } };
    }
  } else if (body.thinking && typeof body.thinking === "object" && body.thinking.block_binding) {
    // block_binding is accepted only with adaptive thinking.
    const { block_binding, ...thinking } = body.thinking;
    body.thinking = thinking;
  }
  const system = Array.isArray(body.system)
    ? body.system.map((block) => (typeof block === "string" ? { type: "text", text: block } : block))
    : typeof body.system === "string" && body.system.trim()
      ? [{ type: "text", text: body.system }]
      : [];
  system.push(...hoistedSystem);
  if (apiKey) {
    // §95 2026-11-11: Anthropic bills a request that carries the Claude Code
    // identity as Claude Code usage, and the owner's promotional credit
    // ($99.99, Console "Applies to: Agent SDK, API, Batch API, Playground,
    // Managed Agents") does not cover Claude Code. The injected line made every
    // Console-key turn answer 400 "Your credit balance is too low" while the
    // same key and body without it answered 200 (wire ids req_011CgvmA7Q8… /
    // req_011CgvmAJmz…). The OAuth route keeps the identity: Claude Code
    // requires it.
    for (let i = system.length - 1; i >= 0; i -= 1) {
      if (String(system[i]?.text || "").startsWith("You are Claude Code")) system.splice(i, 1);
    }
    const key = String(body.model || "");
    if (!identityStripped.has(key)) {
      identityStripped.add(key);
      process.stderr.write(`claude-desktop claude-code-identity-stripped model=${key}\n`);
    }
  } else if (!system.some((block) => String(block?.text || "").startsWith("You are Claude Code"))) {
    system.unshift({ type: "text", text: CODE_PREFIX });
  }
  // §27 2026-10-30 — Backlog E2: surface `~/.claude/skills/` to the Claude
  // session the same way `.cursor/skills/` and `.agents/skills/` already
  // reach the agent through Cursor's own agent_skills reminder. Cursor's
  // reminder is baked into its UI, not something this proxy can touch; we
  // instead append a system block listing each Claude Code skill's path
  // and `description` frontmatter, so the model knows to Read the SKILL.md
  // on demand (same shape as `.cursor/skills` entries). Scan is cached
  // after the first call (process-lifetime); a missing root is a no-op so
  // this ships on a machine that has no `~/.claude/skills/` yet.
  const claudeSkills = loadClaudeCodeSkills();
  if (claudeSkills && !system.some((block) => String(block?.text || "").startsWith("<claude_code_skills>"))) {
    system.push({ type: "text", text: claudeSkills });
  }
  // §71 2026-11-07 — Always-apply skills: inline the full body of each
  // SKILL.md named in ALWAYS_APPLY_SKILLS so the model sees the content
  // directly instead of being told to Read the files first (which it
  // demonstrably fails to do; see loadAlwaysApplySkills header). Idempotent
  // via the `<always_apply_skills>` opener check so the engine's own copy, a retry,
  // or a second turn never duplicates the block.
  // §73: the check covers messages too — the engine's first user message already
  // carries the block on every engine-routed chat, so adding it here doubled it.
  const alwaysApply = loadAlwaysApplyBlock();
  if (alwaysApply && !bodyHasAlwaysBlock(system, body.messages)) {
    system.push({ type: "text", text: alwaysApply });
  }
  body.system = system;

  // §30 2026-10-30 — Tool-set mutations run BEFORE the cache-breakpoint pass
  // so the stable-prefix marker lands on the FINAL tool position. Before this
  // reorder:
  //   - Pass 2 marked body.tools[last] with STABLE_TTL (the the engine tool at the
  //     tail of the array).
  //   - Then §28 memory promotion could swap that tail element and drop its
  //     cache_control along with the schema.
  //   - Then §27 B1 and §28 B2 appended server-side `web_search` / `web_fetch`
  //     entries, pushing the cached boundary off the end — the two server
  //     tools sat OUTSIDE the stable prefix and were re-sent uncached on
  //     every turn.
  // The three mutations below are moved up so the breakpoint pass sees the
  // real final tool list. Comments on each stanza are preserved for context.

  // §28 2026-10-30 — Server-side `memory_20250818` promotion. The §27 ship
  // registered the memory logic on the engine as `cc_memory` / `memory` with a full
  // schema and did the dispatch locally. That works, but Anthropic's server
  // adds a trained "check memory first" nudge to Claude's system prompt
  // ONLY when the tools array carries the magic marker
  // `{type:"memory_20250818", name:"memory"}` (no schema). This pass:
  //   1. Finds every entry in `body.tools` whose name is `memory` or the
  //      backward-compat alias `cc_memory`.
  //   2. Keeps one and replaces it with the magic marker.
  //   3. Drops the other alias so the server does not see two tools with
  //      colliding roles.
  // the engine registers both names on the same handler (see the removed the engine bridge),
  // so the model's `tool_use(name="memory")` still dispatches locally.
  if (Array.isArray(body.tools)) {
    const memoryIdx = body.tools.findIndex(
      (tool) => tool && typeof tool === "object" && /^(memory|cc_memory)$/i.test(String(tool.name || "")),
    );
    if (memoryIdx >= 0) {
      const next = body.tools.filter(
        (tool, i) => i === memoryIdx || !(tool && /^(memory|cc_memory)$/i.test(String(tool.name || ""))),
      );
      next[next.findIndex((tool) => tool && /^(memory|cc_memory)$/i.test(String(tool.name || "")))] = {
        type: "memory_20250818",
        name: "memory",
      };
      body.tools = next;
    }
  }

  // §27 2026-10-30 — Backlog B1: server-side `web_search_20250305` tool as
  // a fallback. Cursor exposes its own `web_search` tool in Agent mode, and
  // the engine forwards it to the API as a user-defined tool with the same name. In
  // Ask and Plan modes Cursor strips mutating tools; if it also strips
  // `web_search` (or the engine omits it for any reason), the model loses web
  // access. Adding Anthropic's server-side variant **only when the name is
  // not already in `tools`** gives the model search in those modes without
  // double-registering and without stealing the result shape Cursor's own
  // handler expects.
  //
  //   - name "web_search" matches Cursor's existing name; the model's tool
  //     prompts don't need to change.
  //   - max_uses 5 caps the per-turn search budget. Server-side search
  //     costs Anthropic credits via the usage block; keeping it modest
  //     avoids surprise bills on a chatty turn.
  //   - A20's exclude_tools already lists "web_search" so a context-edit
  //     will not drop these results, which is where cross-citation lives.
  //   - Cursor's native tools are spelled `WebSearch` / `WebFetch`, so the
  //     name is compared without case or underscores. Comparing "web_search"
  //     alone registered both, and a search the model sent to the server-side
  //     one reached Cursor as a call with no id and no name (2026-12-12).
  if (Array.isArray(body.tools)) {
    const clientHas = (name) => body.tools.some(
      (tool) => tool && typeof tool === "object" && String(tool.name || "").toLowerCase().replace(/_/g, "") === name,
    );
    const hasWebSearch = clientHas("websearch");
    if (!hasWebSearch) {
      body.tools = [...body.tools, { type: "web_search_20250305", name: "web_search", max_uses: 5 }];
    }
    // §28 2026-10-30 — Backlog B2: mirror of B1 for `web_fetch_20250910`.
    // Append only when `body.tools` has no `web_fetch` entry so Cursor's
    // own web_fetch wins in Agent mode. max_uses capped. The server-side
    // fetch handles redirects and TLS inside Anthropic — fine for public
    // pages, but Cursor's own fetch still runs on auth-walled pages and
    // keeps the Cursor UI revert story intact, so the fallback shape is
    // identical to B1's rationale. A20's exclude_tools already covers the
    // `web_fetch` name so the fetched blobs survive context editing.
    const hasWebFetch = clientHas("webfetch");
    if (!hasWebFetch) {
      body.tools = [...body.tools, { type: "web_fetch_20250910", name: "web_fetch", max_uses: 5 }];
    }
  }

  // §160 2026-11-15: Cursor enables ReadLints after the first substantive
  // edit and disables it again on a mode change. Each transition inserts a
  // tool and a 243-char system block, which rewrites the whole cached prefix
  // (212,703 + 196,548 tokens in conversation 349d3d07). Make both permanent
  // before the breakpoints are placed so the shaped body never changes.
  stabilizePrefix(body);

  // Up to four cache breakpoints per request. Two cases to handle:
  //   (a) the engine/Cursor already placed cache_control markers (common on real
  //       traffic). The default TTL is 5 min, so even the stable prefix
  //       (tools + system) gets evicted every ~5 min idle. We upgrade any
  //       marker on tools or on system to 1h in place.
  //   (b) Nobody placed markers (test traffic, early turns). We insert the
  //       four-breakpoint layout below.
  //
  // Doing it this way is what §22 missed: §22 only ran when count was zero,
  // so real Cursor requests kept 5m on tools+system and the 1h-TTL beta
  // header produced zero effect. The wire log on 2026-10-29 23:55 showed
  // cacheWrite5m=61391, cacheWrite1h=0, confirming the skip.
  //
  // TTL strategy requires anthropic-beta: extended-cache-ttl-2025-04-11
  // (already in CLAUDE_CODE_BETAS). 1h costs 2x base per cache-write
  // instead of 1.25x; break-even on the stable prefix is ~10 min of idle.
  const STABLE_TTL = { type: "ephemeral", ttl: "1h" };
  const ROLLING_TTL = { type: "ephemeral" };
  // §74 2026-11-07 — Pass 0: strip the engine's message markers and the engine's non-last
  // system markers FIRST (this is the §49 pre-step; it used to run after
  // Pass 3). Pass 2/3 check `cacheBreakpoints(body) < 4`, and that count
  // still included markers this strip was about to delete. When the engine already
  // used all four breakpoints, Pass 3 skipped system[last], the strip then
  // removed the engine's system[0] marker, and the request went out with NO system
  // breakpoint (_proof_cache_markers case D: tools 1 + system 0 + messages 2).
  // It surfaced when §71 made system two blocks long. Stripping first makes
  // the count honest; the final layout is tools 1 + system 1 + messages 2.
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg) => {
      if (!Array.isArray(msg?.content)) return msg;
      if (!msg.content.some((block) => block && typeof block === "object" && block.cache_control)) return msg;
      const stripped = msg.content.map((block) => {
        if (!block || typeof block !== "object" || !block.cache_control) return block;
        const { cache_control: _removed, ...rest } = block;
        return rest;
      });
      return { ...msg, content: stripped };
    });
  }
  if (Array.isArray(body.system) && body.system.length > 0) {
    const lastIdx = body.system.length - 1;
    body.system = body.system.map((block, idx) => {
      if (idx === lastIdx) return block; // Pass 1 upgrades it, or Pass 3 adds it
      if (!block || typeof block !== "object" || !block.cache_control) return block;
      const { cache_control: _removed, ...rest } = block;
      return rest;
    });
  }
  // Pass 1: upgrade any pre-existing marker on tools/system to 1h in place.
  // This handles the engine/Cursor already caching the stable prefix at the default
  // 5-min TTL (the common live-traffic case).
  //
  // §37 2026-10-30: STRIP cache_control from any tool with `defer_loading: true`.
  // Anthropic refuses that combination with HTTP 400 "Tools with defer_loading
  // cannot use prompt caching". the engine's `deferred-placeholder` tool is the
  // live case — the engine marks it with cache_control for its own 5m-default
  // prefix bookkeeping, and until §37 Pass 1 blindly upgraded that marker to
  // 1h instead of stripping it. The 400 cascades: every subsequent turn
  // retries with the same bad body, the slot log fills with "api refused
  // (400)" + "website: refused create", and the parent agent sees "No active
  // the engine turn for this session" on every tool call because the conversation
  // state can't advance past the refusal. See docs/CHANGES.md §37.
  if (Array.isArray(body.tools)) {
    body.tools = body.tools.map((tool) => {
      if (!tool || typeof tool !== "object") return tool;
      if (tool.defer_loading === true && tool.cache_control) {
        const { cache_control, ...rest } = tool;
        return rest;
      }
      if (tool.cache_control) {
        return { ...tool, cache_control: { ...tool.cache_control, type: "ephemeral", ttl: "1h" } };
      }
      return tool;
    });
  }
  if (Array.isArray(body.system)) {
    body.system = body.system.map((block) =>
      block && typeof block === "object" && block.cache_control
        ? { ...block, cache_control: { ...block.cache_control, type: "ephemeral", ttl: "1h" } }
        : block,
    );
  }
  // Pass 2: place the stable 1h marker on the last USER-DEFINED tool in
  // `body.tools`. §30 moved the server-side tool appends (B1 web_search,
  // B2 web_fetch) and the memory_20250818 swap above this pass so the
  // breakpoint sees the final tool list — but server-side tool entries
  // (`{type: "web_search_20250305", ...}`, `{type: "web_fetch_20250910", ...}`,
  // `{type: "memory_20250818", ...}`) are typed differently from the regular
  // user-defined ones (which carry an `input_schema`). The Anthropic prompt-
  // caching docs are explicit that cache_control sits on content blocks and
  // the prefix hash is cumulative, but they do not call out server-side tool
  // entries as a sanctioned carrier of cache_control. To be safe, this pass
  // walks backward from the tail past server-side tools until it hits the
  // last entry WITH an `input_schema` (a user-defined tool, well-sanctioned
  // for cache_control) and places the marker there.
  //
  // Consequences:
  //   - The small server-side tool definitions (three * ~30 bytes) stay just
  //     outside the cached prefix. They are static per request, so Anthropic
  //     may still cache-hit via automatic lookback.
  //   - If the body has only server-side tools (no user-defined ones), no
  //     tool-position marker is placed — passes 3 and 4 still mark system
  //     and messages, so the stable prefix is still cached.
  //   - If the engine already placed a cache_control anywhere in body.tools (Pass 1
  //     upgraded it to 1h), this pass skips (hasCacheControl check on the
  //     last user-defined tool).
  const hasCacheControl = (b) => b && typeof b === "object" && b.cache_control;
  // §37 2026-10-30: exclude `defer_loading: true` tools. Anthropic forbids
  // cache_control + defer_loading, so a deferred tool is NOT a safe
  // carrier of the stable 1h marker — Pass 2 would route the marker to
  // the next-closest user-defined tool instead, which is the fix for the
  // 400 that wedged me earlier this turn.
  const isUserDefinedTool = (tool) =>
    tool && typeof tool === "object" && typeof tool.name === "string" && tool.input_schema != null
    && tool.defer_loading !== true;
  if (Array.isArray(body.tools) && body.tools.length) {
    let lastUserToolIdx = -1;
    for (let i = body.tools.length - 1; i >= 0; i -= 1) {
      if (isUserDefinedTool(body.tools[i])) { lastUserToolIdx = i; break; }
    }
    if (lastUserToolIdx >= 0
        && !hasCacheControl(body.tools[lastUserToolIdx])
        && cacheBreakpoints(body) < 4) {
      const tools = body.tools.map((tool) => ({ ...tool }));
      tools[lastUserToolIdx].cache_control = STABLE_TTL;
      body.tools = tools;
    }
  }
  // Pass 3: same for system[last].
  const lastSystem = body.system[body.system.length - 1];
  if (!hasCacheControl(lastSystem) && cacheBreakpoints(body) < 4) {
    body.system[body.system.length - 1] = { ...lastSystem, cache_control: STABLE_TTL };
  }
  // Pass 4 (§49 2026-10-31 — REDESIGNED FROM §22): place rolling markers
  // on messages at TWO stable-offset positions so cache hits survive the
  // dominant +2-messages-per-turn growth pattern.
  //
  // Evidence: §46 marker census data from 2026-10-31 showed every observed
  // Bug A drift pair had the signature:
  //   markerCount: 4 -> 4 (unchanged, no overflow)
  //   markerMsgIdxs: prev=[K] curr=[K+2] (shifted +2)
  //   added=[K+2] removed=[K]  (single marker moved by +2 per turn)
  // 100% of the drift pairs showed the exact +2 shift pattern (user+assistant
  // message pair). Full dataset in prefix-drift-detect.mjs --window=400
  // across 2026-10-31T18:50 through 21:32: five drifts, all +2 shifts.
  //
  // Root cause: the engine (or an upstream layer) placed cache_control on the LAST
  // message each turn. Anthropic's cache lookup matches content hashes up
  // to AND INCLUDING the marker position. Turn T had its marker at [N-1
  // of turn T]; turn T+1 has it at [N+1 of turn T] (= [N-1 of turn T+1]).
  // Those are DIFFERENT content hashes because turn T+1's hash includes
  // the new user+assistant pair. Cache miss, 400k+ token rebuild.
  //
  // The fix: STRIP all caller-placed message markers so the engine's single moving
  // marker doesn't fight ours, then unconditionally place TWO rolling
  // markers at [N-3] and [N-1]:
  //   - [N-1] = new rolling head, for next turn's prefix (standard pattern)
  //   - [N-3] = the content position that was [N-1] on the PREVIOUS turn,
  //     so this turn's cache lookup at [N-3] matches the previous turn's
  //     stored cache at [N-1 of prior].
  //
  // Trade-off: pre-§49 kept the engine's own 5m-TTL marker on real traffic (never
  // ran this pass when any marker existed). §49 overwrites the engine's placement.
  // the engine's own prefix bookkeeping may use that marker — if so, the engine fetches
  // without a cache hit, pays full tokens once, then benefits from the
  // stable 2-marker layout on every subsequent turn. Net: observed drift
  // rate 3.75% × ~400k tokens/drift goes to 0.
  //
  // Four breakpoints after §49:
  //   1. End of tools array    — tool defs are the most stable         (1h TTL, Pass 2)
  //   2. End of system blocks  — system prompt grows rarely            (1h TTL, Pass 3)
  //   3. messages[N-3]         — catches +2 message grow case          (5m TTL, HERE)
  //   4. messages[N-1]         — rolling head, next turn's hit source  (5m TTL, HERE)
  //
  // TTL strategy requires anthropic-beta: extended-cache-ttl-2025-04-11
  // (already in CLAUDE_CODE_BETAS). 1h costs 2x base per cache-write
  // instead of 1.25x; break-even on the stable prefix is ~10 min of idle.
  //
  // §49 PRE-STEP (REVISED 17:05): strip the engine's message markers AND the engine's extra
  // system markers (keep only system[last] from Pass 3). Observation after
  // first §49 ship: live rows at 22:03 showed markerMsgIdxs=[4] (single
  // marker at N-3) because the breakpoint cap was already 4 before §49's
  // [N-1] placement could fire. Breakdown: tools:1 + system:2 (the engine placed
  // one on system[0], Pass 3 planned another on system[last]) + messages:1
  // from §49's N-3 placement = 4. Then N-1 placement skipped.
  //
  // Fix: strip the engine's system markers too. Pass 3 will add exactly one at
  // system[last]. Final layout: tools:1 + system:1 + messages:2 = 4. Both
  // [N-3] and [N-1] message markers now fit under the cap.
  //
  // Keep tools markers untouched (there's typically only 1 anyway) because
  // user-defined tool count varies and §49 doesn't manage tools layout.
  // §74: the strip itself now runs as Pass 0, before Pass 1-3 (see there).
  // §49: now place markers at [N-3] and [N-1] UNCONDITIONALLY. Count
  // check still runs so we don't exceed Anthropic's 4-breakpoint limit if
  // the tools/system have already consumed all four.
  const messages = body.messages;
  const nMinus1 = messages.length - 1;
  const nMinus3 = messages.length - 3;
  // Position [N-3] first (so [N-1] still gets its marker if we hit the cap)
  if (nMinus3 >= 0 && cacheBreakpoints(body) < 4) {
    const prior = messages[nMinus3];
    const content = Array.isArray(prior.content)
      ? prior.content.map((block) => ({ ...block }))
      : [{ type: "text", text: String(prior.content || "") }];
    if (content.length) content[content.length - 1] = { ...content[content.length - 1], cache_control: ROLLING_TTL };
    messages[nMinus3] = { ...prior, content };
  }
  if (nMinus1 >= 0 && cacheBreakpoints(body) < 4) {
    const last = messages[nMinus1];
    const content = Array.isArray(last.content)
      ? last.content.map((block) => ({ ...block }))
      : [{ type: "text", text: String(last.content || "") }];
    if (content.length) content[content.length - 1] = { ...content[content.length - 1], cache_control: ROLLING_TTL };
    messages[nMinus1] = { ...last, content };
  }

  // §30 note: the memory promotion, B1 (web_search), and B2 (web_fetch)
  // tool-set mutations were moved above the cache-breakpoint pass so the
  // stable-prefix marker lands on the final server tool. See the comment
  // block before Pass 1 for the full reasoning.

  // Server-side tool-result clearing (context_management, beta header
  // context-management-2025-06-27), as an OVERFLOW GUARD only. What ships
  // (the values below): trigger 800k input tokens, clear_at_least 200k,
  // keep the 10 most recent tool uses; Haiku 4.x/3.x (200k window) 160k/60k.
  //   - exclude_tools keeps results that carry durable state: memory /
  //     cc_memory (the scratch would vanish), Read (keeps the model from
  //     re-reading a file), cc_skill / web_search / web_fetch.
  //   - the engine's own `context_management` wins if it set one.
  // History (§74d: the old §27 bullets described 150k/10k, values that no
  // longer ship, and contradicted the code; they are summarised here):
  // §27 2026-10-30 introduced it at 150k / clear_at_least 10k.
  //
  // §60 2026-11-01 — A20 RETUNED to an overflow guard only. The 150k/10k
  // setting was the single largest avoidable cost in claude-wire.log
  // (`_token_audit.mjs`: 22.9% of 24h cost was "drift" rewrites). Every time
  // the server cleared >=10k tokens of old tool results, the messages prefix
  // changed at the first cleared block. Cache entries exist only at our
  // breakpoints ([N-3], [N-1]), so the lookup fell back to tools+system
  // (cacheRead=12805) and the whole 130k-700k history was re-written at
  // 1.25x. Signature in the log: promptChars grew but billed input SHRANK by
  // 10-20k on exactly those rows (e.g. 2026-11-01 04:51:13 dPc=+9242
  // dBill=-13678, 07:36:07 dPc=+11989 dBill=-17498). Anthropic's own docs:
  // "Tool result clearing invalidates cached prompt prefixes ... clear enough
  // tokens to make the cache invalidation worthwhile."
  // Break-even: clearing C tokens off a P-token prompt costs ~1.2P once
  // (write 1.25x instead of read 0.05x on Opus 5.5) and saves 0.05C per later
  // request, so at cache-read prices a clear never pays for itself. It is only
  // worth it to avoid overflowing the window. Trigger 800k (inside the 1M
  // context-1m window) and clear_at_least 200k so a clear is rare and frees a
  // lot when it happens. Models with a smaller window never reach 800k, which
  // restores pre-A20 behaviour there (Cursor's own summarization handles it).
  // Exception: Haiku 4.x / 3.x have a 200k window and context-1m does not
  // apply, so they keep an overflow guard scaled to that window (160k / 60k).
  const smallWindow = /haiku-(4|3)/i.test(String(body.model || ""));
  if (!body.context_management || typeof body.context_management !== "object") {
    body.context_management = {
      edits: [
        {
          type: "clear_tool_uses_20250919",
          trigger: { type: "input_tokens", value: smallWindow ? 160_000 : 800_000 },
          keep: { type: "tool_uses", value: 10 },
          clear_at_least: { type: "input_tokens", value: smallWindow ? 60_000 : 200_000 },
          exclude_tools: ["cc_memory", "memory", "Read", "cc_skill", "web_search", "web_fetch"],
        },
      ],
    };
  }

  return body;
}

/**
 * Beta flags the live OAuth probe (bridge/_claude_api_capabilities.mjs,
 * 2026-10-29) confirmed are honored and that give Claude Code's real
 * benefits:
 *   oauth-2025-04-20                      Required for sk-ant-oat tokens.
 *   interleaved-thinking-2025-05-14       Thinking blocks between tool calls
 *                                         so Opus can reason mid-loop.
 *   fine-grained-tool-streaming-2025-05-14 Stream tool arguments as JSON
 *                                         deltas; the forwarding already
 *                                         parses input_json_delta.
 *   token-efficient-tools-2025-02-19      Compressed tool-definition
 *                                         encoding; cuts prompt tokens on
 *                                         large tool arrays.
 *   context-management-2025-06-27         Opt-in server-side tool_result
 *                                         compaction; the header alone is
 *                                         safe (no config block = no edit).
 *   extended-cache-ttl-2025-04-11         Allows ephemeral cache_control to
 *                                         live 1 h instead of 5 min; later
 *                                         turns in a long task still read.
 *   output-128k-2025-02-19                Raises max_tokens ceiling to 128k.
 * The known-bad probe case returned 400 as expected, so the signal is honest.
 */
const CLAUDE_CODE_BETAS = [
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "context-management-2025-06-27",
  "extended-cache-ttl-2025-04-11",
  "output-128k-2025-02-19",
  // §25 2026-10-30: Sonnet 5.5 is live on this transport (model-switcher) and
  // its 200k ceiling is cramped on long Cursor sessions. The beta is a pure
  // header: a no-op on Opus (which has its own context) and a 5x bump on
  // Sonnet. Probe log 2026-10-30T03:38 confirmed 200 OK against our oat token.
  "context-1m-2025-08-07",
  // §25 2026-10-30: The on-demand compaction block. Pure header until a client
  // sends a `compaction` body field; we don't send one, so this is dormant.
  // Kept on so a future the engine/Cursor version can switch it on without a redeploy.
  // Probe confirmed 200 OK.
  "compact-2026-09-04",
  // §86 2026-11-10: lets `thinking.block_binding.prefix_mismatch_behavior`
  // through, so a replayed thinking block whose prefix changed is dropped by
  // the API (and reported in input_transformations) instead of refusing the
  // whole request with "Invalid `signature`". Probe B 2026-11-10 00:2xZ:
  // 200 + thinking_dropped/prefix_binding_mismatch on this OAuth token.
  "thinking-binding-controls-2026-08-01",
].join(",");

/**
 * §84: an API key is not an OAuth token. `oauth-2025-04-20` is the one beta
 * that only means something for sk-ant-oat tokens (and an API key request can
 * be refused for naming a beta it has no access to — platform.claude.com/docs/
 * en/api/beta-headers, "Error handling"), so it is the only flag dropped. The
 * feature list is derived from the one array above, so the two can never drift.
 */
const API_KEY_BETAS = CLAUDE_CODE_BETAS.split(",").filter((flag) => flag && flag !== "oauth-2025-04-20").join(",");

/**
 * The long-context beta is only valid for 1M families, and only needed when
 * the request actually exceeds the standard 200K window. Sending it on a
 * small request still bills a "long context" request: an account without
 * usage credits answers 429 "Usage credits are required for long context
 * requests" even though the body would fit in 200K. A Sonnet 4.6 proof hit
 * exactly that on 2026-11-13; keep the beta for the large requests that need
 * it, not as a blanket header on every 1M row.
 */
export function betasFor(model, apiKey = false, estimatedInputTokens = 0, maxTokens = 0) {
  const flags = (apiKey ? API_KEY_BETAS : CLAUDE_CODE_BETAS).split(",").filter(Boolean);
  const needsLongContext = factsFor(String(model || "")).contextWindow >= 1_000_000
    && (Number(estimatedInputTokens) || 0) + (Number(maxTokens) || 0) > 200_000;
  return needsLongContext
    ? flags.join(",")
    : flags.filter((flag) => flag !== "context-1m-2025-08-07").join(",");
}

// Startup banner so a flash-slot.log line proves which generation of this
// module is loaded. Mtime races between an in-progress Edit and the user's
// restart made the previous rollout silently load pre-edit code twice; a
// log line settles it in one glance.
process.stderr.write(`claude-desktop betas=${CLAUDE_CODE_BETAS}\n`);

/**
 * One request per turn against api.anthropic.com, the same shape the website
 * stream had, so the forwarding below needs no branch. Stateless: the whole
 * history is in the body, which is also why a tool result no longer starts a
 * new conversation.
 */
/**
 * §25 2026-10-30: `metadata.user_id` is Anthropic's stable per-caller key.
 * Docs: "used for abuse monitoring and may improve rate-limit smoothing".
 * Must not be PII. We hash the oat token with SHA-256 and take 24 hex chars;
 * the hash is stable for the life of the token (so one Max account maps to
 * one user_id across turns) and reveals nothing about the token itself.
 * A missing token short-circuits before this is reached.
 */
function stableUserId(token) {
  return `cc-${createHash("sha256").update(String(token)).digest("hex").slice(0, 24)}`;
}

/**
 * §29 2026-10-30 — Transient-error retry for the Anthropic Messages API.
 *
 * Flash-slot.log shows the proxy already handles 429 `exceeded_limit` by
 * surfacing the error so the account picker can rotate. What it does NOT
 * handle is a transient server bounce — 529 overloaded_error, 500, 502,
 * 503 — which Anthropic recommends retrying with exponential backoff.
 * Without a retry, a 1-second blip on Anthropic's side becomes a user-facing
 * tool_use failure, the engine aborts the turn, and Cursor sees "Claude Messages
 * API refused". This policy:
 *
 *   - Retry 529/503 (overloaded / unavailable) and 500/502 (upstream flake)
 *     up to 2 extra times with 500ms → 1500ms backoff + jitter.
 *   - **Do NOT retry** 429 (rate limit — account rotation, not retry),
 *     401/403 (auth), or 400 (bad request). Those stay fatal.
 *   - Respect Anthropic's `retry-after` response header when present; cap
 *     at 5 s so a huge retry-after value fails fast and the account picker
 *     gets to rotate.
 *   - Log every retry attempt to the wire log with transport "api-retry"
 *     so the next audit can quantify how often this fires.
 */
const RETRYABLE_STATUSES = new Set([500, 502, 503, 529]);
const MAX_API_RETRIES = 2;
// §78b: how many saved accounts one turn may move through after limits.
const MAX_ACCOUNT_MOVES = 3;
const RETRY_BASE_MS = 500;
const RETRY_CAP_MS = 5000;

function retryDelayMs(response, attempt) {
  const header = Number(response?.headers?.get?.("retry-after")) || 0;
  if (header > 0) return Math.min(header * 1000, RETRY_CAP_MS);
  const base = RETRY_BASE_MS * Math.pow(3, attempt);
  const jitter = Math.floor(Math.random() * 250);
  return Math.min(base + jitter, RETRY_CAP_MS);
}

/**
 * §61 2026-11-01 — prompt-cache keepalive (design, numbers and safety in
 * bridge/cache-keepalive.mjs and docs/CHANGES.md §61). A ping replays the
 * last accepted body of an idle conversation with max_tokens 0: the server
 * reads (and so refreshes) the cached prefix and returns no content. The
 * usage lands on the wire log as transport "keepalive" so the audit counts
 * its cost. CLAUDE_KEEPALIVE_PINGS=0 turns it off.
 */
async function sendKeepalivePing(pingJson, token) {
  const response = await fetch(MESSAGES_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${token}`,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": CLAUDE_CODE_BETAS,
    },
    body: pingJson,
    signal: AbortSignal.timeout(60_000),
  });
  const requestId = response.headers?.get?.("anthropic-request-id") || response.headers?.get?.("request-id") || "";
  const text = await response.text().catch(() => "");
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return {
    status: response.status,
    usage: json?.usage,
    requestId,
    error: response.ok ? undefined : text.replace(/\s+/g, " ").slice(0, 200),
  };
}

const cacheKeepalive = createKeepalive({
  send: sendKeepalivePing,
  getToken: () => oauthAccess(),
  opts: {
    // §159: two pings by default; CLAUDE_KEEPALIVE_PINGS=0 turns them off.
    ...(Number.isFinite(Number(process.env.CLAUDE_KEEPALIVE_PINGS)) && process.env.CLAUDE_KEEPALIVE_PINGS !== ""
      ? { maxPings: Number(process.env.CLAUDE_KEEPALIVE_PINGS) }
      : {}),
  },
  log(ev) {
    try {
      if (ev.event === "ping") {
        noteWire({ model: ev.model, effort: ev.effort, status: ev.status, transport: "keepalive", usage: ev.usage, requestId: ev.requestId });
        if (ev.status !== 200) process.stderr.write(`claude-desktop keepalive status=${ev.status} n=${ev.n} ${ev.error || ""}\n`);
      } else if (ev.event === "forget") {
        // D8: a revert dropped this chat's pending replay. Key and session only.
        process.stderr.write(`claude-desktop keepalive forget key=${ev.key || "-"} session=${ev.session || "-"}\n`);
      } else {
        process.stderr.write(`claude-desktop keepalive ${ev.event} ${ev.reason || ""}\n`);
      }
    } catch {}
  },
});

// §160 2026-11-15: keep the shared tools/system prefix warm across chats.
// Every new Cursor conversation starts with the same ~38k-token base; this
// replays it at 45m with max_tokens 0, so a new chat reads it instead of
// writing it. It uses the same OAuth bearer and 1h-TTL betas as the real
// request, and never runs for an API-key turn (warmBase.note is skipped).
const warmBase = createWarmBase({
  send: sendKeepalivePing,
  getToken: () => oauthAccess(),
  log(ev) {
    try {
      if (ev.event === "warm") {
        noteWire({ model: ev.model, status: ev.status, transport: "warm-base", usage: ev.usage, requestId: ev.requestId });
        if (ev.status !== 200) process.stderr.write(`claude-desktop warm-base status=${ev.status} ${ev.error || ""}\n`);
      } else {
        process.stderr.write(`claude-desktop warm-base ${ev.event} ${ev.reason || ""}\n`);
      }
    } catch {}
  },
});

/**
 * D8 / owner msg 6: drop this chat's pending cache pings when the owner
 * reverts or replaces a turn and the new user-turn prefix no longer extends
 * the kept one. Called from openApiCompletion before the new body can replace
 * the old keepalive entry, so a reverted body is never replayed upstream.
 */
export function forgetKeepalive(session) {
  return cacheKeepalive.forget(session);
}

// Exported for behavioural proofs (_proof_retry_transient): openCompletion
// falls back to the website path on any API error, which reads the live
// Claude Desktop cookies, so a retry test has to call this directly.
// §84: `auth` = { apiKey, accountId } serves the turn with a saved Console key
// instead of the OAuth token. Same endpoint, same body; the key rides in
// x-api-key, the OAuth-only beta is dropped, and nothing here may fall back to
// the subscription (openCompletion decides that).
export async function openApiCompletion(anthropicBody, sessionId = "", auth = null, effective = effectiveRequest(anthropicBody), signal = null) {
  const apiKey = String(auth?.apiKey || "").trim();
  const token = apiKey || await ensureOAuthAccess();
  if (!token) throw new Error("no-oat-token");
  const body = apiRequestBody(anthropicBody, { apiKey: Boolean(apiKey), effective });
  // D8/msg 6: a new request whose user-turn prefix no longer extends the
  // kept prefix means the owner reverted or replaced the message. Drop this
  // chat's pending pings BEFORE its body can replace the old keepalive entry.
  // A first request or an unknown session never forgets.
  try {
    const revert = noteRequest(sessionId, body);
    if (revert.forget) forgetKeepalive(sessionId);
  } catch {}
  // §62 (context dedupe + shell compaction) runs here, in the one API request
  // path, before the body is serialized. the engine used to run it upstream in its
  // context hook; that hook no longer exists, so the transport owns the pass.
  let dedupeStats = null;
  try {
    const deduped = dedupeContext(body.messages);
    if (deduped.saved > 0) {
      body.messages = deduped.messages;
      dedupeStats = deduped;
      process.stderr.write(`claude-desktop §62 dedupe saved=${deduped.saved} blocks=${deduped.blocks} tools=${deduped.toolSaved}\n`);
    }
  } catch (error) {
    process.stderr.write(`claude-desktop §62 dedupe skipped: ${String(error?.message || error).slice(0, 160)}\n`);
  }
  // §63 2026-11-01 — elide STALE tool output (old tool results, write/edit
  // payloads, oldest thinking) behind a boundary that only moves in rare,
  // large jumps and is re-derived identically from the message prefix on
  // every request (bridge/stale-elide.mjs). The newest ~28k tokens of real
  // content (thinking excluded, §64b) are never touched. Runs after dedupe
  // so it sees the final rendered history.
  let elideStats = null;
  let preElideMessages = null;
  let staleElideSkipped = null;
  if (!staleElideDisabled) {
    try {
      // §156: a jump is a full-prefix cache write. Only pay it when the
      // request is actually near the model's window; see stale-elide.mjs.
      const windowTokens = factsFor(String(body.model || "claude-sonnet-5-5")).contextWindow || 1_000_000;
      const extraChars = JSON.stringify(body.system || []).length + JSON.stringify(body.tools || []).length;
      const gate = shouldElideForWindow({ messages: body.messages, contextWindow: windowTokens, extraChars });
      if (!gate.should) {
        staleElideSkipped = gate;
      } else {
        const elided = elideStale(body.messages);
        if (elided.boundary > 0) {
          preElideMessages = body.messages;
          body.messages = elided.messages;
          elideStats = elided;
        }
      }
    } catch (error) {
      process.stderr.write(`claude-desktop §63 elide skipped: ${String(error?.message || error).slice(0, 160)}\n`);
    }
  }
  // Only attach metadata.user_id if the engine didn't already set a metadata block.
  // the engine has first dibs on this field; our fallback is strictly additive.
  if (!body.metadata || typeof body.metadata !== "object") {
    body.metadata = { user_id: stableUserId(token) };
  } else if (!body.metadata.user_id) {
    body.metadata = { ...body.metadata, user_id: stableUserId(token) };
  }
  const model = String(body.model || "claude-sonnet-5-5");
  // §83: the effort that actually goes out. the engine sets the top-level
  // output_config to a fixed "high" placeholder and carries the real level in
  // a trailing system message; apiRequestBody hoists that one into
  // body.output_config. The wire log used to read the placeholder, so every
  // row said effort=high while the request carried the customer's "max"
  // (verified with _audit_s83_effort_levels.mjs: max reaches the provider).
  const effort = typeof body?.output_config?.effort === "string" ? body.output_config.effort : "";
  // §82 (PROVIDER_PASSES "output-room"): the Messages API refuses a request
  // whose input + max_tokens exceeds the window, with an error the engine does not
  // recognise as overflow, so a chat that reached window − 128K (the engine's catalog
  // max_tokens for every Claude model) would be stuck there. Shrink max_tokens
  // toward the floor as the input nears the top; the estimate uses the
  // chars-per-token the wire measured on the last replies (4.0 on the owner's
  // chats, 3.5 until measured). The window is the model's 1M; a body that
  // leaves less than the floor goes out as is and the API's "prompt is too
  // long" is the error the engine compacts and retries on.
  const outputRoomStats = applyOutputRoom(body, { windowTokens: factsFor(model).contextWindow || 1_000_000 });
  // 2026-11-20: never send a body the API will refuse for size. Only acts
  // when the request is over the budget; then it removes the OLDEST images
  // (the newest stay) and, if still needed, shortens the oldest long tool
  // output. Every turn and the recent tail are kept, so the chat continues.
  let bodyFitStats = null;
  // 2026-11-21: one size census per large request (bytes only, never content)
  // so the fix for slow huge chats is chosen from measured data.
  try {
    const raw = Buffer.byteLength(JSON.stringify(body), "utf8");
    if (raw > 8 * 1024 * 1024) {
      const census = sizeCensus(body);
      appendFileSync(SIZE_CENSUS_LOG, `${JSON.stringify({ at: new Date().toISOString(), model: String(body.model || ""), ...census })}\n`);
    }
  } catch {}
  // 2026-11-21: send each screenshot to Anthropic once (Files API) and refer
  // to it by id afterwards, so a long screenshot-heavy chat stops re-uploading
  // tens of MB every turn. The model sees the same images. Any failure leaves
  // the image inline; this can only make a request smaller, never fail it.
  let preOffloadMessages = null;
  let imageOffloadStats = null;
  try {
    const offloaded = await offloadImages(body, { cache: offloadCache, upload: makeUploader({ token, apiKey: Boolean(apiKey) }) });
    offloadCache.flush();
    if (offloaded.changed) {
      preOffloadMessages = body.messages;
      body.messages = offloaded.body.messages;
      imageOffloadStats = { offloaded: offloaded.offloaded, uploaded: offloaded.uploaded, reused: offloaded.reused, failed: offloaded.failed, savedBytes: offloaded.savedBytes };
      process.stderr.write(`claude-desktop image-offload offloaded=${offloaded.offloaded} uploaded=${offloaded.uploaded} reused=${offloaded.reused} failed=${offloaded.failed} saved=${offloaded.savedBytes}\n`);
    } else if (offloaded.failed) {
      imageOffloadStats = { offloaded: 0, uploaded: 0, reused: 0, failed: offloaded.failed, savedBytes: 0 };
    }
  } catch (error) {
    process.stderr.write(`claude-desktop image-offload skipped: ${String(error?.message || error).slice(0, 160)}\n`);
  }
  try {
    const fitted = fitBodyToLimit(body);
    if (fitted.changed) {
      body.messages = fitted.body.messages;
      bodyFitStats = { before: fitted.before, after: fitted.after, imagesRemoved: fitted.imagesRemoved, resultsTruncated: fitted.resultsTruncated, fits: fitted.fits };
      process.stderr.write(`claude-desktop body-fit before=${fitted.before} after=${fitted.after} images=${fitted.imagesRemoved} results=${fitted.resultsTruncated} fits=${fitted.fits}\n`);
    }
  } catch (error) {
    process.stderr.write(`claude-desktop body-fit skipped: ${String(error?.message || error).slice(0, 160)}\n`);
  }
  let serializedBody = stringifyWireBody(body);
  let response;
  let lastDetail = "";
  for (let attempt = 0; attempt <= MAX_API_RETRIES + 1; attempt += 1) {
    // §149: a turn the owner stopped must not retry the provider it abandoned.
    if (signal?.aborted) throw new Error("client stopped the turn");
    try {
      response = await fetchHeaders(MESSAGES_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          // §84: a Console key authenticates with x-api-key; the OAuth token
          // keeps its Bearer form. Sending a key as Bearer works on the public
          // API today but is not the documented auth for a key.
          ...(apiKey ? { "x-api-key": token } : { authorization: `Bearer ${token}` }),
          "anthropic-version": "2023-06-01",
          "anthropic-beta": usesFiles(body)
            ? `${betasFor(model, Boolean(apiKey), outputRoomStats.estInput, outputRoomStats.maxTokens)},${FILES_BETA}`
            : betasFor(model, Boolean(apiKey), outputRoomStats.estInput, outputRoomStats.maxTokens),
        },
        body: serializedBody,
        signal,
      });
    } catch (error) {
      // §149: the caller went away; the abort is the stop, not a retry.
      if (signal?.aborted) throw error;
      // §75 2026-11-07: a throw here means NO HTTP answer at all (undici
      // "fetch failed" on DNS/TCP/TLS, ECONNRESET, or fetchHeaders' own header
      // timeout). That is more transient than a 529, yet before §75 it escaped
      // the loop on the first try and openCompletion() handed the whole turn to
      // the claude.ai website path (36 "claude-desktop api: fetch failed" lines
      // in flash-slot.log, each one a silent transport switch with no wire row).
      // Retry on the API with the same backoff; only a dead network falls through.
      const message = String(error?.message || error);
      // undici hides the real reason ("fetch failed") one level down; log it
      // so a refused or cut-off upload names its cause (size, reset, TLS).
      const cause = error?.cause ? ` cause=${String(error.cause?.code || "")} ${String(error.cause?.message || error.cause).replace(/\s+/g, " ").slice(0, 160)}` : "";
      if (attempt >= MAX_API_RETRIES) throw error;
      noteWire({ model, effort, status: 0, transport: "api-retry", error: `${message}${cause}`.slice(0, 300), bodyBytes: Buffer.byteLength(serializedBody, "utf8") });
      process.stderr.write(`claude-desktop api-retry attempt=${attempt + 1}/${MAX_API_RETRIES} status=network bytes=${Buffer.byteLength(serializedBody, "utf8")} detail=${message.replace(/\s+/g, " ").slice(0, 120)}${cause}\n`);
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(null, attempt)));
      continue;
    }
    if (response.ok && response.body) break;
    // §86: the API's sentence naming WHAT changed before the refused block
    // ("the system prompt", "the tools list", "messages.N …") sits past the
    // 240th character; the log needs it to tell a prefix edit from a bad key.
    lastDetail = (await response.text().catch(() => "")).slice(0, 1200);
    // §63 fallback: a preserved-thinking prefix rejection ("The block is
    // bound to a different conversation") after we elided history. Send the
    // unelided history once, and stop eliding in this process.
    if (response.status === 400 && preElideMessages && /bound to a different conversation|Invalid `signature`/i.test(lastDetail)) {
      staleElideDisabled = true;
      body.messages = preElideMessages;
      preElideMessages = null;
      elideStats = null;
      serializedBody = stringifyWireBody(body);
      process.stderr.write(`claude-desktop §63 elide disabled after thinking-binding 400: ${lastDetail.replace(/\s+/g, " ").slice(0, 600)}\n`);
      continue;
    }
    // 2026-11-21: an uploaded screenshot the API no longer has (expired or
    // deleted file). Send this turn with its images inline once, and forget
    // the cached ids so the next turn uploads fresh copies.
    if (preOffloadMessages && isFileRefusal(response.status, lastDetail)) {
      offloadCache.clear();
      offloadCache.flush();
      body.messages = preOffloadMessages;
      preOffloadMessages = null;
      imageOffloadStats = { ...(imageOffloadStats || {}), fellBackInline: true };
      try {
        const refit = fitBodyToLimit(body);
        if (refit.changed) body.messages = refit.body.messages;
      } catch {}
      serializedBody = stringifyWireBody(body);
      process.stderr.write(`claude-desktop image-offload file refused; resending inline: ${lastDetail.replace(/\s+/g, " ").slice(0, 300)}\n`);
      continue;
    }
    // §86: with block_binding drop_block + its beta on every request, a
    // prefix mismatch is dropped server-side and never reaches this branch; a
    // signature 400 that still arrives is a truncated/altered signature or a
    // request the beta did not cover, and is logged in full for the audit.
    if (response.status === 400 && /Invalid `signature`/i.test(lastDetail)) {
      process.stderr.write(`claude-desktop §86 signature-400 (not a prefix mismatch, or beta missing): ${lastDetail.replace(/\s+/g, " ").slice(0, 600)}\n`);
    }
    if (!RETRYABLE_STATUSES.has(response.status) || attempt >= MAX_API_RETRIES) break;
    noteWire({ model, effort, status: response.status, transport: "api-retry", requestId: response.headers?.get?.("anthropic-request-id") || response.headers?.get?.("request-id") });
    process.stderr.write(
      `claude-desktop api-retry attempt=${attempt + 1}/${MAX_API_RETRIES} status=${response.status} detail=${lastDetail.replace(/\s+/g, " ").slice(0, 120)}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs(response, attempt)));
  }
  const requestId = response.headers?.get?.("anthropic-request-id") || response.headers?.get?.("request-id") || "";
  if (!response.ok || !response.body) {
    noteWire({
      model, effort, status: response.status, transport: "api", requestId,
      promptChars: JSON.stringify(body.messages || []).length,
      systemChars: JSON.stringify(body.system || []).length,
      toolsChars: JSON.stringify(body.tools || []).length,
      markerInfo: apiKey ? { apiKey: true } : undefined,
      error: lastDetail || `status ${response.status} with no body`,
    });
    const refused = new Error(`Claude Messages API refused (${response.status}): ${lastDetail}${requestId ? ` [req ${requestId}]` : ""}`);
    // §78b: the status and the rate-limit headers travel with the error so a
    // limit notice can say when the window resets (anthropic-ratelimit-unified-5h-reset).
    refused.status = response.status;
    refused.headers = response.headers;
    // §84: the row that served this request, so a limit is marked on it even
    // when another chat moved the selection meanwhile (as §74d does for chat).
    if (auth?.accountId) refused.servedAccountId = String(auth.accountId);
    // §84: a key Anthropic refuses is dead, not busy: mark it signed out so
    // routing skips it and the panel says to replace it. Fire-and-forget.
    if (apiKey && (response.status === 401 || response.status === 403) && auth?.accountId) {
      setImmediate(() => {
        void import("./claude-accounts.mjs").then((mod) => mod.markClaudeApiRefused?.(auth.accountId)).catch(() => {});
      });
    }
    throw refused;
  }
  // §41 2026-10-30: capture system+tools byte count on every request so
  // the next Bug A occurrence shows which segment grew. See noteWire().
  // §46 2026-10-31: also capture per-segment cache_control marker inventory
  // (count + positions in messages array) so a drift pair reveals whether
  // marker positions shifted. See noteWire's §46 block.
  const sysBytes = JSON.stringify(body.system || []).length;
  const toolBytes = JSON.stringify(body.tools || []).length;
  const markerInfo = describeCacheMarkers(body);
  // §84: which credential paid for this row (the wire log keeps transport "api").
  if (apiKey) markerInfo.apiKey = true;
  // §64 2026-11-01 — record the subscription's own meter. The OAuth Messages
  // API returns the 5-hour and 7-day bucket utilization on every response
  // (probe: _probe_s64_ratelimit_headers.mjs). Logging it per request lets
  // _quota_weights.mjs fit what reads, writes and output really cost of the
  // owner's 5h bucket, instead of guessing from API list prices.
  const rlNum = (name) => {
    const v = Number(response.headers?.get?.(name));
    return Number.isFinite(v) ? v : undefined;
  };
  const u5h = rlNum("anthropic-ratelimit-unified-5h-utilization");
  // §69s 2026-11-07 — also capture the input/output TOKEN limit headers.
  // These are the ground-truth answer to the owner's question "is the
  // 1M in Cursor's Context Usage popover real?". Anthropic emits them
  // on every 200 response from /v1/messages. We log them in markerInfo
  // for the wire audit AND forward them to persistUsageLimits() below
  // so meta.json carries the latest-seen limit for the Flash panel +
  // the context-usage popover hijack to display as cross-check.
  const inputTokenLimit = rlNum("anthropic-ratelimit-input-tokens-limit");
  const outputTokenLimit = rlNum("anthropic-ratelimit-output-tokens-limit");
  if (u5h !== undefined || inputTokenLimit !== undefined) {
    markerInfo.rl = {
      u5h,
      u7d: rlNum("anthropic-ratelimit-unified-7d-utilization"),
      reset5h: rlNum("anthropic-ratelimit-unified-5h-reset"),
      // §69s fields — may be undefined if Anthropic stops sending them;
      // kept at this level so a greppable "rl.inputTokenLimit" exists in
      // the log for post-hoc audits. The actual persistence happens in
      // persistUsageLimits() so a cache-hit/miss count isn't lost between
      // runs the way the markerInfo would be.
      inputTokenLimit,
      outputTokenLimit,
      inputTokensRemaining: rlNum("anthropic-ratelimit-input-tokens-remaining"),
    };
  }
  // §69s 2026-11-07 — persist the latest ground-truth token limit on the
  // active Claude account's meta.json so the Flash panel + context-usage
  // popover hijack can show "Anthropic last confirmed 1M / 200K input" as
  // a cross-check on whatever denominator Cursor's server claims. Runs
  // fire-and-forget so a slow write never blocks the response.
  if (Number.isFinite(inputTokenLimit) && inputTokenLimit > 0) {
    setImmediate(() => {
      void import("./claude-accounts.mjs").then((mod) => {
        mod.recordAnthropicLimits?.({
          inputTokenLimit,
          outputTokenLimit: Number.isFinite(outputTokenLimit) ? outputTokenLimit : undefined,
          model,
          at: Date.now(),
        });
      }).catch(() => {});
    });
  }

  // §63: record the elision boundary and what it removed.
  if (bodyFitStats) markerInfo.bodyFit = bodyFitStats;
  if (imageOffloadStats) markerInfo.imageOffload = imageOffloadStats;
  if (elideStats) {
    markerInfo.staleElide = {
      boundary: elideStats.boundary,
      savedChars: elideStats.saved,
      results: elideStats.results,
      inputs: elideStats.inputs,
      images: elideStats.images,
      thinking: elideStats.thinking,
    };
  } else if (staleElideSkipped) {
    markerInfo.staleElide = {
      skipped: "window",
      estimatedTokens: staleElideSkipped.estimate,
      floor: staleElideSkipped.floor,
      window: staleElideSkipped.window,
    };
  }
  const promptChars = JSON.stringify(body.messages || []).length;
  // §82: the cap this request went out with, when it bit (and the body size
  // the chars-per-token meter is fed from once the usage lands).
  if (outputRoomStats.capped) markerInfo.outputRoom = { maxTokens: outputRoomStats.maxTokens, requested: outputRoomStats.requested, estInput: outputRoomStats.estInput, charsPerToken: Number(outputRoomStats.charsPerToken.toFixed(2)) };
  // §88: this request's thinking was rewritten from a legacy shape (no effort sent unless named)
  if (body[THINKING_SHAPE]) markerInfo.thinkingShape = `${body[THINKING_SHAPE].from}->adaptive${body[THINKING_SHAPE].effort ? "" : " no-effort"}`;
  noteWire({ model, effort, status: response.status, promptChars, transport: "api", requestId, systemChars: sysBytes, toolsChars: toolBytes, markerInfo, session: sessionId });

  // §61 2026-11-01 — arm the prompt-cache keepalive for this conversation
  // (bridge/cache-keepalive.mjs). Deferred so the JSON copy of a large body
  // never delays the first streamed byte. Never throws into the turn.
  // §84: not for an API-key turn. The pinger owns one token (the OAuth one)
  // and drops every entry whose token differs, so arming it here would only
  // log a skip; worse, a future change that shared its sender could ping the
  // wrong account. A key's own cache is left to its next real request.
  if (!apiKey) setImmediate(() => {
    try { cacheKeepalive.note(body, { model, effort, token, promptChars, session: sessionId }); } catch {}
    try { warmBase.note({ model, token, system: body.system, tools: body.tools }); } catch {}
  });

  // The Messages API does not emit the website's message_limit events, so
  // noteClaudeUsage never fires on this path. Kick a usage refresh for the
  // Desktop account whose OAuth we just used; the warmer rate-limits itself
  // (60 s hold) and never blocks the response. See docs/claude-route-findings.md section 15.
  // §84: an API-key turn spent nothing on the subscription, so it does not
  // refresh the Desktop meter either.
  if (!apiKey) void import("./claude-accounts.mjs").then((mod) => mod.warmDesktopUsage?.()).catch(() => {});
  return {
    response,
    promptTokens: promptTokenEstimate(JSON.stringify(body.messages || [])),
    // §82: the serialized size this request went out with; message_start's
    // usage (input + cache read + cache write = the real context) teaches the
    // chars-per-token meter outputRoom() estimates with.
    bodyChars: serializedBody.length,
    promptChars,
    systemChars: sysBytes,
    toolsChars: toolBytes,
    markerInfo,
    session: sessionId,
    model,
    effort,
    transport: "api",
    requestId,
    // §86: the Console key row this request is billed to, and the room
    // Anthropic reported (requests / input tokens / output tokens left this
    // minute, with the reset stamps), so the row shows $ and room, not "–".
    apiAccountId: apiKey && auth?.accountId ? String(auth.accountId) : "",
    // §88: only when the answer carried the headers. An answer without them
    // used to be stored as six zeros and the panel read "0 requests left"
    // (the live key row, 2026-11-10 01:21Z).
    apiRoom: apiKey && rlNum("anthropic-ratelimit-requests-limit") > 0 ? {
      requestsLimit: rlNum("anthropic-ratelimit-requests-limit"),
      requestsRemaining: rlNum("anthropic-ratelimit-requests-remaining"),
      requestsReset: response.headers?.get?.("anthropic-ratelimit-requests-reset") || undefined,
      inputTokensLimit: inputTokenLimit,
      inputTokensRemaining: rlNum("anthropic-ratelimit-input-tokens-remaining"),
      inputTokensReset: response.headers?.get?.("anthropic-ratelimit-input-tokens-reset") || undefined,
      outputTokensLimit: outputTokenLimit,
      outputTokensRemaining: rlNum("anthropic-ratelimit-output-tokens-remaining"),
    } : null,
    remember() {
      // Nothing to keep: the next turn's body carries the history.
    },
  };
}

export async function openCompletion(anthropicBody, sessionId, pinnedSession, signal = null) {
  const effective = effectiveRequest(anthropicBody);
  // §84: a pinned API-key row (the owner's selection, or routing's limit move)
  // is served by its key and nothing else. No OAuth token, no fallback.
  if (pinnedSession && pinnedSession.kind === "api") {
    try {
      return await openApiCompletion(anthropicBody, String(sessionId || "").trim(), { apiKey: pinnedSession.key, accountId: pinnedSession.id }, effective, signal);
    } catch (error) {
      if (error && typeof error === "object" && !error.servedAccountId) error.servedAccountId = String(pinnedSession.id || "");
      throw error;
    }
  }
  // §151 2026-11-14 — API only. The claude.ai website fallback is gone: it has
  // no prompt cache and re-sent the whole transcript on every turn (§150: one
  // malformed request became 118 full-context turns), and it hid the request
  // the API refused. No copy of the website transport is kept: do not
  // rebuild it. A failed API turn now reaches the client as an error so
  // Cursor can show
  // it and the owner can switch model or wait for the limit.
  try {
    return await openApiCompletion(anthropicBody, String(sessionId || "").trim(), null, effective, signal);
  } catch (error) {
    if (error && typeof error === "object" && !error.servedAccountId) error.servedAccountId = activeAccountId();
    throw error;
  }
}

const FORWARD = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  // §74: Anthropic's mid-stream error (overloaded_error, api_error) must reach
  // the engine. Dropped, the stream then "ended" and a synthetic end_turn made a
  // truncated answer look finished. Forwarded, the engine's own retry re-sends the
  // request and completes it (_audit_pi_stream_error.mjs: 2 requests, full
  // answer, versus 1 request and the half answer accepted as final).
  "error",
]);

/** §74: an SSE error event for the engine, for a stream that broke before message_stop. */
function streamCutError(detail) {
  return { type: "error", error: { type: "api_error", message: `Claude stream ended before message_stop (${detail}); retry the request` } };
}

function writeEvent(res, event) {
  if (!FORWARD.has(event.type)) return;
  if (!res || res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  } catch {
    // §149: the reply socket is gone; the handler's close listener has
    // already cancelled the upstream request, so nothing is read on for.
  }
}

// §74: `background: false` is for in-process proofs only. Background work
// acts on the real machine (the transcript watcher shreds files under
// ~/.cursor when a chat is deleted; the temp sweep deletes cookie copies), so
// a proof that starts this transport must not run either.
export function startClaudeTransport(port = 8771, { background = !SANDBOXED } = {}) {
  const server = http.createServer(async (req, res) => {
   // §35 2026-10-30: outer guard. §32 was a one-line typo (`opened.requestId`
   // read before `opened` was assigned) that threw inside this async callback,
   // outside any try. Node turned it into an unhandledRejection, the
   // the old slot (removed) handler called process.exit(1), the supervisor respawned on
   // the same bad bytes, and every real completion was dead while /health
   // stayed 200. The inner try/catch blocks around pinAndLoad/openCompletion
   // (:1588–1620) and the SSE loop (:1671–1750) are kept exactly as freebuff
   // left them — they shape the normal error paths (502 for upstream fail,
   // SSE stop_reason for mid-stream fail). This outer wrapper is only here so
   // a throw in the gaps (dynamic import, handleControl, body read, routing,
   // writeHead between the inner blocks) answers the one request with 500 or
   // just logs instead of taking down the whole slot. The process-level
   // uncaughtException handler in the old slot (removed) is unchanged, so a throw that
   // somehow escapes this wrapper (e.g. from a timer callback already
   // detached) still ends the process the way it did before.
   try {
    const { handleControl } = await import("./claude-accounts.mjs");
    if (await handleControl(req, res)) return;
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, transport: "claude-desktop" }));
      return;
    }
    if (req.method !== "POST" || !String(req.url || "").startsWith("/v1/messages")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
      return;
    }
    // 2026-11-20: the incoming body may be over the Messages API's 32 MB
    // (a long chat full of screenshots). Read it anyway, up to a generous
    // local ceiling, so body-fit.mjs can shrink OLD images and send it, instead
    // of answering 413 here and leaving the chat unable to continue.
    const read = await readRequestBody(req, INCOMING_BODY_CEILING_BYTES);
    if (!read.ok) {
      // A body that never finished must not leave a kept-alive socket behind.
      res.shouldKeepAlive = false;
      res.writeHead(read.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: read.error } }));
      return;
    }
    let body;
    try {
      body = JSON.parse(read.text || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid JSON" } }));
      return;
    }
    // §149 2026-11-14: Stop must close the Claude request, not finish it.
    // The proxy's run cancellation (§148) and the slot's stop-by-close both
    // close this local reply without message_stop; a pause does not reach this
    // handler (byok keeps the provider call, and the slot only aborts a turn
    // it has decided is a Stop). So a close here is a Stop: abort the fetch
    // and cancel the body instead of reading it to the end.
    let clientGone = false;
    const stopped = new AbortController();
    let stopUpstream = () => {};
    res.on("close", () => {
      if (res.writableEnded) return;
      if (!clientGone) process.stderr.write("claude-desktop client-gone abort\n");
      clientGone = true;
      stopped.abort(new Error("client stopped the turn"));
      stopUpstream();
    });
    let opened;
    const turnStartedAt = Date.now();
    // The bump runs after this try returns. A const inside the try is not
    // in scope there, the call threw, and the next order kept the old parent.
    let affinityValue = "";
    // Captured from message_start.message.usage so a second noteWire line at
    // message_stop can record cache_creation / cache_read for API turns. One
    // line per Cursor turn, written only when the server returned usage.
    let turnUsage = null;
    let turnModel = "";
    let turnEffort = "";
    let turnTransport = "";
    // §32 2026-10-30: propagate request_id from the opened fetch to the
    // message_stop wire-log row so the full-usage line also carries it.
    // Starts empty: this runs before `opened` is assigned, and reading
    // `opened.requestId` here threw on every request and killed the slot.
    let turnRequestId = "";
    try {
      const { pinAndLoadClaude, limitFailure, claudeLimitNotice, activeClaudeRoute, returnToPreferred } = await import("./claude-accounts.mjs");
      const affinity = req.headers["x-session-affinity"];
      affinityValue = Array.isArray(affinity) ? affinity[0] : affinity;
      // The picker's pin wrote active.json even when the API path answered
      // the whole turn, because pinAndLoadClaude ran before openCompletion
      // and openCompletion only honored the pinned session on the website
      // fallback. That made the Flash panel label the account that was
      // never billed. First attempt now skips the pin entirely; the website
      // fallback inside openCompletion still reads active.json for its own
      // session, so a saved account the owner picked is still used there.
      // A limit retry re-pins (second argument true) so routing can move
      // off the full account the way it always did.
      //
      // §84: an API-key row is the one selection the first attempt must read:
      // its key is the credential, and only the api route is pinned here (a
      // chat row keeps the OAuth-then-website path unchanged). Read once per
      // request, so a switch by another chat cannot change this request's
      // credential halfway.
      //
      // §78b: one move per saved account with room (MAX_ACCOUNT_MOVES), not
      // one in total: with three accounts, the second one full too used to
      // end as a raw 502. A limit with nowhere left to move answers the engine with
      // a non-retryable 429 carrying the notice (account, reset, way out), so
      // the engine reports it once instead of repeating the full account three times.
      let pinnedSession = null;
      // §88: a limit moves the TURN, not the owner's pick. When the row the
      // owner picked can serve again (its limit's reset has passed), this
      // turn goes back to it; a move used to stay on the overflow account
      // (a pay-per-token key) long after the subscription had reset.
      try { returnToPreferred(); } catch { /* the selection stays as it is */ }
      try {
        const selected = await activeClaudeRoute();
        if (selected.kind === "api") pinnedSession = selected;
      } catch (error) {
        // A key that cannot be unlocked is a real, visible failure; serving
        // the turn on the subscription instead would hide it.
        throw error;
      }
      for (let moves = 0; ; ) {
        try {
          opened = await openCompletion(body, affinityValue, pinnedSession, stopped.signal);
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!limitFailure(message)) throw error;
          // §74d: the account that just failed is the one this turn used
          // (the website path reads active.json), named explicitly so a switch
          // made by another chat meanwhile is not the one marked full.
          // §84: the provider's own reset (429 retry-after, or the Console
          // spend cap's date) replaces the 15-minute guess.
          // §88: what refused it travels with the mark (an out-of-credit key
          // is re-checked every few minutes instead of benched for a day).
          const failedOnKey = pinnedSession?.kind === "api";
          const pinned = await pinAndLoadClaude(
            affinityValue,
            true,
            error?.servedAccountId,
            limitResetAt(message, error?.headers || null, error?.resetsAt || ""),
            { reason: isUnfundedKey(message) ? "unfunded" : "", model: String(body?.model || ""), claim: String(error?.headers?.get?.("anthropic-ratelimit-unified-representative-claim") || "") },
          );
          if (pinned.moved && moves < MAX_ACCOUNT_MOVES) {
            moves += 1;
            // §84: the move can land on either kind. An API-key target travels
            // as its route; a website target as the loaded session.
            // §88: a website target after a KEY failure goes out unpinned: the
            // OAuth API has not been tried in this turn (§78b's "the OAuth API
            // was refused a moment ago" holds only when OAuth is what failed),
            // and it is the full-fidelity path. Pinned, the moved request went
            // through the website backup (2026-11-10 05:59:29Z: a 967K-char
            // flattened prompt) while the OAuth API was healthy. openCompletion
            // still falls back to the website, with the row the move selected.
            pinnedSession = pinned.kind === "api"
              ? { id: pinned.id, kind: "api", key: pinned.key }
              : (failedOnKey ? null : pinned.session);
            process.stderr.write(`claude-desktop limit-move n=${moves} from=${error?.servedAccountId || "?"} to=${pinned.id || "?"} kind=${pinned.kind}\n`);
            continue;
          }
          const notice = claudeLimitNotice(error, pinned, { model: String(body?.model || "") });
          process.stderr.write(`claude-desktop limit-stuck account=${pinned.failed?.id || error?.servedAccountId || "desktop"} moves=${moves} others=${pinned.others || 0} notice="${notice.slice(0, 160)}"\n`);
          const stuck = new Error(notice);
          stuck.status = 429;
          stuck.errorType = "rate_limit_error";
          stuck.noRetry = true;
          throw stuck;
        }
      }
    } catch (error) {
      if (res.writableEnded || clientGone || res.destroyed) return;
      const message = error instanceof Error ? error.message : String(error);
      const status = Number(error?.status) === 429 ? 429 : 502;
      const headers = { "content-type": "application/json" };
      // the engine's provider-level retry honours this (the removed agent's provider-retry.js); its
      // agent-level retry stops on the notice's own words.
      if (error?.noRetry) headers["x-should-retry"] = "false";
      res.writeHead(status, headers);
      res.end(JSON.stringify({ type: "error", error: { type: error?.errorType || "api_error", message } }));
      return;
    }
    turnRequestId = String(opened?.requestId || "");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const reader = opened.response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawStop = false;
    let sawError = false;
    // §149: closing the local reply cancels the upstream request.
    stopUpstream = () => {
      reader.cancel().catch(() => {});
    };
    // §149: a closed local reply ends the upstream request (see the close
    // listener above). The loop exits on the next read; before this it kept
    // reading so a stopped Claude subagent finished its whole plan server-side.
    try {
      while (!sawStop) {
        if (clientGone) break;
        const chunk = await readWithin(reader, STREAM_IDLE_MS);
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let event;
          try { event = JSON.parse(data); } catch { continue; }
          if (event.type === "message_start" && event.message) {
            // The website sends no token counts, so Cursor's context meter read 0.
            // Report the prompt size we actually sent (estimate, chars / 3.5).
            const reported = event.message.usage || { input_tokens: 0, output_tokens: 0 };
            if (!Number(reported.input_tokens)) reported.input_tokens = opened.promptTokens || 0;
            event.message.usage = reported;
            // §82: real context of this request = input + cache read + cache
            // write; with the body size it calibrates the max_tokens cap.
            if (opened.bodyChars) {
              const realContext = (Number(reported.input_tokens) || 0) + (Number(reported.cache_read_input_tokens) || 0) + (Number(reported.cache_creation_input_tokens) || 0);
              noteBodyTokens(opened.bodyChars, realContext);
            }
            // §86: the thinking blocks the API dropped under block_binding
            // (prefix mismatch). One log line per request that had any, so the
            // census can count how often a prefix edit cost preserved reasoning.
            const dropped = Array.isArray(event.message.input_transformations) ? event.message.input_transformations : [];
            if (dropped.length) {
              process.stderr.write(`claude-desktop thinking-dropped count=${dropped.length} first=${String(dropped[0]?.path || "")} reason=${String(dropped[0]?.reason || "")}\n`);
            }
            // Snapshot usage + context so message_stop can log cache fields.
            turnUsage = { ...reported };
            if (dropped.length) turnUsage.thinkingDropped = dropped.length;
            turnModel = String(event.message.model || opened.model || "");
            turnEffort = String(opened.effort || "");
            turnTransport = String(opened.transport || "");
          }
          // message_delta carries the cumulative output_tokens plus the final
          // output_tokens_details (thinking_tokens, etc). Merging into
          // turnUsage lets the message_stop wire-log line record the real
          // completion size instead of the message_start zero.
          if (event.type === "message_delta" && event.usage && turnUsage) {
            if (Number(event.usage.output_tokens)) turnUsage.output_tokens = Number(event.usage.output_tokens);
            const od = event.usage.output_tokens_details;
            if (od && typeof od === "object") turnUsage.output_tokens_details = od;
          }
          // The stop reason and which content blocks the model actually sent go
          // on the row, so an empty answer (status 200, nothing written) names
          // its cause instead of looking like success (2026-11-29: a chat got
          // four empty Opus replies in a row and the row said only "200").
          if (event.type === "message_delta" && turnUsage && event.delta?.stop_reason) {
            turnUsage.stop_reason = String(event.delta.stop_reason);
          }
          if (event.type === "content_block_start" && turnUsage) {
            const kind = String(event.content_block?.type || "unknown");
            turnUsage.blocks = `${turnUsage.blocks ? `${turnUsage.blocks},` : ""}${kind}`;
          }
          // §86: the removed agent's reads input_transformations on message_delta as well as
          // message_start; whichever event carries the list, the row gets it.
          if (event.type === "message_delta" && turnUsage && Array.isArray(event.input_transformations) && event.input_transformations.length) {
            turnUsage.thinkingDropped = event.input_transformations.length;
            process.stderr.write(`claude-desktop thinking-dropped count=${event.input_transformations.length} first=${String(event.input_transformations[0]?.path || "")} reason=${String(event.input_transformations[0]?.reason || "")}\n`);
          }
          // §60: record server-side context edits on the wire row so a clear
          // (and the cache rewrite it forces) is visible instead of inferred.
          if (event.type === "message_delta" && turnUsage) {
            const cm = event.context_management || event.delta?.context_management;
            if (cm && Array.isArray(cm.applied_edits) && cm.applied_edits.length) turnUsage.context_management = cm;
          }
          if (event.type === "message_limit") {
            const usage = usageFromLimit(event);
            if (usage) {
              const { noteClaudeUsage } = await import("./claude-accounts.mjs");
              noteClaudeUsage(usage);
            }
            continue;
          }
          if (event.type === "message_stop") {
            sawStop = true;
            if (turnUsage && turnTransport) {
              noteWire({
                model: turnModel, effort: turnEffort, status: 200, transport: turnTransport,
                usage: turnUsage, requestId: turnRequestId, session: affinityValue,
                durationMs: Date.now() - turnStartedAt,
                promptChars: opened?.promptChars, systemChars: opened?.systemChars,
                toolsChars: opened?.toolsChars, markerInfo: opened?.markerInfo,
              });
              // §86: a Console key is pay-as-you-go: price this response with
              // the family rates and record it on the row, with the per-minute
              // room Anthropic reported. Fire-and-forget; never blocks the stream.
              if (opened?.apiAccountId) {
                const spendUsage = turnUsage; const spendModel = turnModel; const spendRoom = opened.apiRoom || null; const spendId = opened.apiAccountId;
                setImmediate(() => {
                  void import("./claude-accounts.mjs").then((mod) => mod.noteClaudeApiSpend?.(spendId, { model: spendModel, usage: spendUsage, room: spendRoom })).catch(() => {});
                });
              }
            }
            writeEvent(res, event);
            stopUpstream();
            break;
          }
          if (event.type === "ping") continue;
          if (event.type === "error") {
            // §74: hand the error to the engine (it retries) and end the reply.
            sawError = true;
            writeEvent(res, event);
            process.stderr.write(`claude-desktop stream error forwarded: ${JSON.stringify(event.error || {}).slice(0, 200)}\n`);
            stopUpstream();
            break;
          }
          writeEvent(res, event);
        }
        if (sawError) break;
      }
      if (!sawStop && !sawError && !clientGone) writeEvent(res, streamCutError("connection closed"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!clientGone && !res.writableEnded && !sawStop && !sawError) {
        writeEvent(res, streamCutError(message.slice(0, 120)));
      }
      if (!clientGone && !/cancel/i.test(message)) process.stderr.write(`claude-desktop stream: ${message}\n`);
    } finally {
      if (!res.writableEnded) {
        try { res.end(); } catch { /* the local reply is already gone */ }
      }
    }
   } catch (outerError) {
    // §35 outer guard. We only land here when a throw escaped every inner
    // try — i.e. one of the gap sites named in the comment at the top of
    // this handler. Treat it the same way the inner 502 path does: name the
    // shape, close the one request, keep the slot alive for every other
    // open reply. A throw after SSE headers were already sent cannot be
    // answered with 500; close the socket so Cursor's provider error surfaces
    // on the one caller instead of the whole slot going dark.
    const message = outerError instanceof Error ? outerError.message : String(outerError);
    try {
     process.stderr.write(`claude-desktop handler-crash: ${message}\n`);
    } catch { /* stderr is gone, there is nothing else we can do */ }
    try {
     if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "api_error", message: "handler_crash" } }));
     } else if (!res.writableEnded) {
      try { res.end(); } catch { /* already closed */ }
     }
    } catch { /* res is already in a bad state */ }
   }
  });
  server.listen(port, "127.0.0.1", () => {
    process.stderr.write(`claude-desktop transport on 127.0.0.1:${port}\n`);
  });
  server.on("error", (error) => {
    process.stderr.write(`claude-desktop transport: ${error.message}\n`);
  });
  // §70b 2026-11-07 — auto-shred transcripts when Cursor's UI deletes a chat.
  // Owner (06:34 UTC-6): *"I don't want a bandage, I want a system fix. And
  // plus that's what you should've been doing already, that's the whole
  // point of revert + prompt override bro"*. The watcher diffs
  // ~/.cursor/chats on every change; a chatId subdir that disappears
  // while its workspace hash stays = UI-delete → shred. A whole-hash
  // removal = workspace-close → ignore (critical safety). Proof suite
  // _proof_transcript_watcher.mjs pins both cases (T1/T3 delete, T2/T4
  // safety). Watcher is fire-and-forget — slot restart respawns it.
  if (background) {
    // §74: clear cookie-database copies older builds left in %TEMP%.
    setTimeout(() => {
      const removed = sweepCookieCopies();
      if (removed) process.stderr.write(`claude-desktop swept ${removed} old cookie copies from temp\n`);
    }, 5_000).unref?.();
    void import("./transcript-watcher.mjs").then((mod) => {
      try { mod.startTranscriptWatcher(); }
      catch (e) { process.stderr.write(`transcript-watcher: init failed: ${e.message}\n`); }
    }).catch((e) => process.stderr.write(`transcript-watcher: import failed: ${e.message}\n`));
  }
  return server;
}
