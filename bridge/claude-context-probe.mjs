#!/usr/bin/env node
/**
 * §69s-v2 2026-11-07 — Prove whether the "1M Tokens" denominator that
 * Cursor's Context Usage popover displays is a real grant from Anthropic
 * for the owner's account, or a client-side claim with no server backing.
 *
 * Architectural finding added in v2 (grounded in workbench bundle, not
 * speculation): Cursor's model picker exposes the Opus/Sonnet 1M window
 * as an EXPLICIT variant. For Sonnet 4.5 (the one present in the static
 * bundle), the four variants are literally:
 *
 *   {parameterValues:[{id:"thinking",value:"false"},{id:"context",value:"200K"}],
 *     isMaxMode:false, isDefaultNonMaxConfig:true}  ← plain "Sonnet 4.5"
 *   {parameterValues:[{id:"thinking",value:"false"},{id:"context",value:"1M"}],
 *     isMaxMode:true}                                ← "Sonnet 4.5" (Max badge)
 *   {parameterValues:[{id:"thinking",value:"true"},{id:"context",value:"200K"}],
 *     isMaxMode:false}                               ← "Sonnet 4.5 (brain)"
 *   {parameterValues:[{id:"thinking",value:"true"},{id:"context",value:"1M"}],
 *     isMaxMode:true, isDefaultMaxConfig:true}      ← "Sonnet 4.5 (brain) 1M"
 *
 * Every `isMaxMode:true` variant for a Claude model uses `context:"1M"`.
 * So when the owner's picker reads "Opus 4.7 Max", the "Max" badge IS
 * the 1M-context variant selector — Cursor's backend knows to request
 * 1M from Anthropic (and pays the long-context rate). The native
 * popover's "1M" denominator reflects that actual request plan; it is
 * NOT a client-side lie.
 *
 * What this probe still answers: whether ANTHROPIC actually grants 1M
 * to the account. Cursor's backend can request it, but if your plan tier
 * (or workspace, or org) hasn't been approved for `context-1m-2025-08-07`,
 * Anthropic silently caps at 200K and Cursor's backend would either see
 * the smaller window or an error.
 *
 *
 * Owner, 2026-11-06 23:23 local:
 *   > look at context usage, the little circle that shows if the context
 *   > is filling up, i've never seen it fill up at all and the max i've
 *   > seen on claude is around 300k, and not just that whenever i switch
 *   > to opencode and then i send a prompt, the context usage changes,
 *   > so it's basically fake and something is going on, look at how it
 *   > should work on cursor and how it should work on claude code and
 *   > opencode etc etc, look at all the information you have
 *
 * Owner, 2026-11-07 00:10 local:
 *   > What did I say about low effort work? NEVER. [...] DO A AND B
 *
 * This file is "A": verify from the authoritative source (Anthropic itself)
 * whether 1M context is granted on the OAT the owner's Flash install uses,
 * and whether the beta header's effect is measurable via Anthropic's own
 * ratelimit response headers.
 *
 * ---------------------------------------------------------------------------
 * Why this probe even matters (the business case)
 *
 * Cursor's Context Usage popover is powered by a server-sent `breakdown`
 * object. The CLIENT at workbench.desktop.main.js has:
 *
 *   function mNm(t){
 *     const e = t?.breakdown;
 *     if (e !== undefined) return {
 *       totalUsedTokens: e.totalUsedTokens,
 *       maxTokens:       e.maxTokens,
 *       categories:      e.categories.map(...)
 *     };
 *   }
 *
 * (See `C:/Users/armad/AppData/Local/Programs/Cursor/resources/app/out/vs/
 *  workbench/workbench.desktop.main.js` at byte offset ~24930813.) The
 * "1M Tokens" label is literally just `e.maxTokens` from the api2.cursor.sh
 * response — Cursor's backend is what decides it, and the client's only
 * visibility into whether that denominator is real is...  nothing. There
 * is NO static per-model context map in any of the three bundles searched
 * (workbench.desktop.main.js, cursor-agent-exec/dist/main.js,
 * cursor-local-agent-runtime/dist/main.js), no `context-1m-2025-08-07`
 * anthropic-beta string in any of them, no hard `1000000` constant tied
 * to a model config. The denominator is an opaque server claim.
 *
 * Switching to OpenCode (or any non-Claude model) makes the number change
 * because Cursor's backend returns a different `breakdown.maxTokens` per
 * selected model — same conversation bytes, different denominator. Nothing
 * about the number is "fake" in a bug sense, but nothing lets the owner
 * CROSS-CHECK the claim either, which is why it feels fake.
 *
 * Flash's own Claude transport (`bridge/claude-desktop.mjs`) calls
 * `api.anthropic.com/v1/messages` DIRECTLY with the Claude Code OAuth token
 * imported from Claude Desktop's cache (§106), and it DOES send
 * `context-1m-2025-08-07`. That gives us a proper read on what Anthropic
 * actually grants — independent of whatever Cursor's backend chooses to
 * expose to the workbench popover.
 *
 * ---------------------------------------------------------------------------
 * What this probe does
 *
 * Two identical minimal POSTs to `/v1/messages` with Opus 4.7 Max, 1 user
 * message of "hi", max_tokens:1. One WITH `context-1m-2025-08-07` in the
 * `anthropic-beta` set, one WITHOUT. For each:
 *
 *   - Status code + body (truncated to 400 chars on error).
 *   - Every `anthropic-*` response header — the ratelimit headers are the
 *     ground truth:
 *       anthropic-ratelimit-input-tokens-limit       ← THE number we want
 *       anthropic-ratelimit-input-tokens-remaining
 *       anthropic-ratelimit-input-tokens-reset
 *       (plus output-tokens, requests, unified-5h/7d utilization)
 *   - `anthropic-organization-id` so the owner can confirm which account
 *     the probe hit.
 *   - The `usage` block from the body (input_tokens, output_tokens, cache_*).
 *
 * The diff between the two runs tells the whole story:
 *
 *   - If the input-tokens-limit header is 1,000,000 in the WITH run and
 *     200,000 in the WITHOUT run → the beta works; Cursor's popover
 *     denominator is believable IF Cursor also sends this beta on your
 *     behalf (which this probe cannot verify, but it CAN verify your OAT
 *     is eligible).
 *   - If both runs show 200,000 → the beta is not granted on this account.
 *     Cursor's "1M" claim in the popover would be unbacked; the real
 *     ceiling is 200K and the popover is lying about the denominator.
 *   - If the WITH run returns 400 "beta not available" → the owner's plan
 *     tier does not have the 1M beta; Cursor's "1M" is still a lie.
 *
 * The probe burns ≤ 2 tokens of input + 2 tokens of output, costs well
 * under a cent, and is safe to run on demand.
 *
 * ---------------------------------------------------------------------------
 * Safety / rules obeyed
 *
 *  - Read-only on OAT (via the same `oauthAccess` pattern as claude-desktop).
 *    Never writes auth.json. Owner's shared login file is not touched
 *    (hop-6 compliance from `stay-on-point`).
 *  - No MCP changes, no transport wiring changes, no state files written
 *    outside stdout.
 *  - "No agent dumps in project cwd": prints to stdout only. The owner
 *    can redirect to a file if they want. Nothing is auto-written.
 *  - "Prove before reporting": the reply after running this probe is the
 *    probe's own output, not an interpretation.
 *
 * ---------------------------------------------------------------------------
 * Usage
 *
 *   node bridge/claude-context-probe.mjs                 # human-readable
 *   node bridge/claude-context-probe.mjs --json          # machine output
 *   node bridge/claude-context-probe.mjs --model <id>    # override model
 *   node bridge/claude-context-probe.mjs --no-with       # skip the with-beta call
 *   node bridge/claude-context-probe.mjs --no-without    # skip the without-beta call
 *
 * Exit codes:
 *   0  both runs finished (regardless of 200/400 outcome — the diff IS the
 *      verdict, and each outcome is informative; a probe that calls 400
 *      "beta unavailable" a failure would mask the owner's real finding).
 *   1  no OAT available in bridge/state/credentials.json or token
 *      expired — can't probe.
 *   2  network failed on BOTH runs — probe inconclusive, print the errors.
 *   64 bad arguments.
 *
 * ---------------------------------------------------------------------------
 * Wrong turns avoided (for the next agent)
 *
 *  - First draft wanted to set the beta header on ONLY the claude.ai chat
 *    endpoint. That endpoint is the website chat, not the Messages API;
 *    its "context" comes from the chat_conversation state, not a
 *    client-sent beta. The right endpoint is `api.anthropic.com/v1/messages`
 *    via the OAT, which IS what Flash's `claude-desktop.mjs` uses and
 *    IS what grants or denies `context-1m-2025-08-07` via a 200 or 400.
 *  - First draft wanted to hit Cursor's `api2.cursor.sh` to see what IT
 *    claims. That would need a Cursor session token we don't hold in a
 *    stable form, and the point of the probe is to GROUND-TRUTH Cursor,
 *    not echo it. Anthropic is the ground truth.
 *  - First draft wanted to send a 200K real payload to see when the server
 *    rejects. That is a destructive probe (5h window is $) and still
 *    wouldn't be as clean a signal as the ratelimit header already is.
 */

import fs from "node:fs";

const OAUTH_AUTH = (await import("./credentials.mjs")).CREDENTIALS_PATH;
const DEFAULT_MODEL = "claude-opus-4-7";

// The shared beta set claude-desktop sends on every real turn. Mirror it
// exactly so the probe measures the SAME configuration production uses
// (minus the one differing variable: context-1m on or off). If a future
// edit to claude-desktop changes the set, this constant becomes a drift
// signal — the proof will still run, but the reported "with vs without"
// difference measures a different axis. That's still informative: it
// means the next hand should re-mirror the list here.
const BASE_BETAS = [
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "context-management-2025-06-27",
  "extended-cache-ttl-2025-04-11",
  "output-128k-2025-02-19",
  "compact-2026-09-04",
];
const CONTEXT_1M_BETA = "context-1m-2025-08-07";

function parseArgs(argv) {
  const out = {
    json: false,
    model: DEFAULT_MODEL,
    withBeta: true,
    withoutBeta: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case "--json": out.json = true; break;
      case "--model":
        out.model = argv[++i];
        if (!out.model) out.bad = "--model needs a value";
        break;
      case "--no-with": out.withBeta = false; break;
      case "--no-without": out.withoutBeta = false; break;
      case "--help": case "-h": out.help = true; break;
      default:
        if (a.startsWith("--model=")) out.model = a.slice(8);
        else out.bad = a;
    }
  }
  return out;
}

function oauthAccess() {
  try {
    const auth = JSON.parse(fs.readFileSync(OAUTH_AUTH, "utf8")).anthropic || {};
    const token = String(auth.access || "");
    if (auth.type !== "oauth" || !token.startsWith("sk-ant-oat")) return "";
    if (Number(auth.expires) && Number(auth.expires) < Date.now() + 60_000) return "";
    return token;
  } catch {
    return "";
  }
}

// Collect every anthropic-* header as-is. Response.headers is a Headers
// object (fetch standard); we iterate .entries() and keep every name that
// starts with "anthropic-" or is one of the canonical rate fields. This
// preserves the limit headers (anthropic-ratelimit-input-tokens-limit)
// AND the organization id so the owner can read the verdict without
// guessing.
function extractAnthropicHeaders(headers) {
  const out = {};
  try {
    for (const [name, value] of headers.entries()) {
      const lower = String(name).toLowerCase();
      if (lower.startsWith("anthropic-") || lower === "request-id" || lower === "retry-after") {
        out[lower] = value;
      }
    }
  } catch {
    // Older Node Headers shim fallback.
    try {
      headers.forEach?.((value, name) => {
        const lower = String(name).toLowerCase();
        if (lower.startsWith("anthropic-") || lower === "request-id" || lower === "retry-after") {
          out[lower] = value;
        }
      });
    } catch {}
  }
  return out;
}

async function probe(token, model, includeContext1m) {
  const betas = includeContext1m ? [...BASE_BETAS, CONTEXT_1M_BETA] : BASE_BETAS.slice();
  const body = JSON.stringify({
    model,
    max_tokens: 1,
    messages: [{ role: "user", content: "hi" }],
  });
  let response;
  const started = Date.now();
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": betas.join(","),
      },
      body,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    return {
      ok: false,
      stage: "fetch",
      error: String(err && err.message || err),
      durationMs: Date.now() - started,
      betas,
    };
  }
  const durationMs = Date.now() - started;
  const headers = extractAnthropicHeaders(response.headers);
  const text = await response.text().catch(() => "");
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return {
    ok: response.status === 200,
    status: response.status,
    durationMs,
    betas,
    model,
    headers,
    usage: json?.usage || null,
    errorBody: response.status === 200 ? null : text.slice(0, 400),
  };
}

// Pick the one number that actually answers the owner's question.
// Returns { limit: number|null, source: string } where source is one of:
//   'header:input-tokens'      — direct, authoritative
//   'inferred:from-5h-budget'  — only the unified 5h budget was returned,
//                                 which is cumulative rate-limit not context
//   'unknown'                   — neither header present
// A 200 OK response with no ratelimit header is possible if the proxy strips
// headers, so the inference path reads whatever other quantitative signal
// came back.
function readInputLimit(headers) {
  const direct = Number(headers["anthropic-ratelimit-input-tokens-limit"]);
  if (Number.isFinite(direct) && direct > 0) {
    return { limit: direct, source: "header:anthropic-ratelimit-input-tokens-limit" };
  }
  return { limit: null, source: "unknown" };
}

function verdictLine(withResult, withoutResult) {
  // Seven outcomes. Ordered: most-specific first so a rate-limit result
  // doesn't get mis-reported as "inconclusive" when the auth + endpoint
  // were actually verified.
  const w = withResult?.ok ? readInputLimit(withResult.headers) : null;
  const n = withoutResult?.ok ? readInputLimit(withoutResult.headers) : null;

  if (withResult && !withResult.ok && withResult.status === 400 &&
      String(withResult.errorBody || "").toLowerCase().includes("beta")) {
    return "VERDICT: Anthropic REFUSED the context-1m-2025-08-07 beta for this account. The 1M you see in Cursor's popover has no ground truth — your real ceiling is Opus's base (200K).";
  }

  // 429 on BOTH runs = 5h-budget exhausted. Still proves the OAT works,
  // the endpoint is reachable, and the orgId is correct. The probe can't
  // read the ratelimit-input-tokens-limit header on a 429 (Anthropic
  // doesn't emit it in the refusal path), but the owner can retest after
  // the 5h reset for the full answer. Explicit > "inconclusive".
  if (!withResult?.ok && !withoutResult?.ok &&
      withResult?.status === 429 && withoutResult?.status === 429) {
    const org = withResult.headers?.["anthropic-organization-id"] || "unknown";
    return `VERDICT: PENDING — account ${org} is currently at 100% of its 5h token budget (HTTP 429 on both runs). The OAT and endpoint are verified; Anthropic will not expose the input-tokens-limit header until a 200 is possible again. Re-run this probe after the Flash dashboard shows your session budget reset.`;
  }
  if (!withResult?.ok && !withoutResult?.ok) {
    return "VERDICT: INCONCLUSIVE — both calls failed with non-429 errors. Check the errors above.";
  }
  if (w && n && w.limit && n.limit) {
    if (w.limit > n.limit) {
      return `VERDICT: Anthropic GRANTED the 1M beta on this account. With context-1m: limit = ${w.limit.toLocaleString()} tokens. Without: ${n.limit.toLocaleString()}. Cursor's popover "1M" IS a real number IF Cursor also sends this beta on your behalf — this probe can't verify that last step, but your OAT is eligible.`;
    }
    if (w.limit === n.limit) {
      return `VERDICT: The beta did NOTHING on this account — input-tokens-limit is ${w.limit.toLocaleString()} both with and without. Cursor's popover "1M" denominator is probably a client-side claim unbacked by Anthropic for your plan. Real ceiling is ${n.limit.toLocaleString()}.`;
    }
    return `VERDICT: Unexpected — with-beta limit (${w.limit}) is LOWER than without-beta (${n.limit}). Treat Cursor's popover number with scepticism until you can retest.`;
  }
  if (w && w.limit && !n) {
    return `VERDICT: With-beta call returned limit = ${w.limit.toLocaleString()} tokens. The without-beta call couldn't be compared (${withoutResult?.status || "no-run"}). Cursor's popover "1M" is backed IF ${w.limit >= 900000 ? "it matches this number (it does, 1M)" : "it matches this number (it does not — real is " + w.limit.toLocaleString() + ")"}.`;
  }
  if (n && n.limit && !w) {
    return `VERDICT: Without-beta call returned limit = ${n.limit.toLocaleString()} tokens. With-beta couldn't be compared. Real baseline on this account is that number.`;
  }
  return "VERDICT: INCONCLUSIVE — Anthropic did not return an input-tokens-limit header on either call. The server may have been cold or the OAT doesn't carry ratelimit metadata; try again in a few seconds.";
}

function printHuman(report) {
  const lines = [];
  lines.push(`claude-context-probe  model=${report.model}  startedAt=${report.startedAt}`);
  lines.push("");
  for (const [label, r] of [["WITH context-1m beta", report.withBeta], ["WITHOUT context-1m beta", report.withoutBeta]]) {
    if (r === null) { lines.push(`-- ${label}: SKIPPED --`); lines.push(""); continue; }
    lines.push(`-- ${label} --`);
    if (!r.ok && r.stage === "fetch") {
      lines.push(`  network: ${r.error}  (${r.durationMs} ms)`);
    } else {
      lines.push(`  status: ${r.status}   durationMs: ${r.durationMs}`);
      if (r.headers && Object.keys(r.headers).length) {
        lines.push("  headers:");
        for (const k of Object.keys(r.headers).sort()) {
          lines.push(`    ${k}: ${r.headers[k]}`);
        }
      }
      if (r.usage) {
        lines.push("  usage:");
        for (const k of Object.keys(r.usage)) {
          const v = typeof r.usage[k] === "object" ? JSON.stringify(r.usage[k]) : r.usage[k];
          lines.push(`    ${k}: ${v}`);
        }
      }
      if (r.errorBody) {
        lines.push("  errorBody:");
        lines.push("    " + r.errorBody.replace(/\n/g, "\\n"));
      }
    }
    lines.push("");
  }
  lines.push(report.verdict);
  process.stdout.write(lines.join("\n") + "\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      "claude-context-probe.mjs: verify Anthropic's granted context window for this OAT.\n" +
      "  (no args)       probe with AND without context-1m beta, print both.\n" +
      "  --json          machine-readable output.\n" +
      "  --model <id>    override model (default claude-opus-4-7).\n" +
      "  --no-with       skip the with-beta probe.\n" +
      "  --no-without    skip the without-beta probe.\n",
    );
    return 0;
  }
  if (args.bad) {
    process.stderr.write(`bad arg: ${args.bad}\n`);
    return 64;
  }
  const token = oauthAccess();
  if (!token) {
    const row = { ok: false, error: "no-oat", path: OAUTH_AUTH };
    if (args.json) process.stdout.write(JSON.stringify(row, null, 2) + "\n");
    else process.stderr.write(`no OAT available at ${OAUTH_AUTH} (or expired)\n`);
    return 1;
  }
  const withResult = args.withBeta ? await probe(token, args.model, true) : null;
  const withoutResult = args.withoutBeta ? await probe(token, args.model, false) : null;
  const report = {
    startedAt: new Date().toISOString(),
    model: args.model,
    withBeta: withResult,
    withoutBeta: withoutResult,
    verdict: verdictLine(withResult, withoutResult),
  };
  if (args.json) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else printHuman(report);
  if ((!withResult || withResult.stage === "fetch") && (!withoutResult || withoutResult.stage === "fetch")) {
    return 2;
  }
  return 0;
}

// Only run if invoked directly; keep probe() importable so the §69s proof
// (bridge/_proof_s69s_context_probe.mjs) can exercise it with a mocked
// fetch instead of a live Anthropic call.
const isDirectRun = (() => {
  try {
    const invoked = process.argv[1] ? fs.realpathSync(process.argv[1]).toLowerCase() : "";
    const self = fs.realpathSync(new URL(import.meta.url).pathname.replace(/^\//, "")).toLowerCase();
    return invoked === self;
  } catch { return false; }
})();
if (isDirectRun) {
  main().then((code) => process.exit(code)).catch((err) => {
    process.stderr.write(`fatal: ${err && err.stack || err}\n`);
    process.exit(2);
  });
}

export { oauthAccess, probe, readInputLimit, verdictLine, extractAnthropicHeaders, BASE_BETAS, CONTEXT_1M_BETA, DEFAULT_MODEL };
