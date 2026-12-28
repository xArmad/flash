/**
 * Freebuff transport: an OpenAI-Chat-shaped loopback endpoint on
 * 127.0.0.1:8773 that speaks Freebuff's own Chat Completions wire as the
 * official Freebuff CLI 0.2.39 does (the only client free mode admits now).
 *
 *   engine  POST /v1/chat/completions (OpenAI chat shape, Cursor tools)
 *   here    agent run START (base3-free-catalog) -> POST /api/v1/chat/completions (SSE) -> FINISH
 *
 * Session model: one active Freebuff session per catalog model key
 * (POST /api/v1/freebuff/session/admission, instance `cli:<uuid>`, 1 h lease).
 * Later chat requests for the same model reuse that instance; before it expires
 * the same instance is renewed. A session the server ended is dropped and
 * re-admitted once. An idle session is released after 15 minutes, and a full
 * slot list (purchase_capacity / premium_slot_taken, or a named orphaned
 * instance) evicts the least-used idle session and retries admission once.
 *
 * The CLI harness shape (freebuff-cli-harness.mjs, captured from a live run) is
 * the system prompt prefix; the engine's Cursor instructions follow it and are
 * marked as taking precedence. The upstream call runs under the bundled Bun
 * (freebuff-bun-fetch.mjs) with CLI headers, metadata, gzip body and Ed25519
 * CLI device key; see freebuff-accounts.mjs.
 */
import http from "node:http";
import crypto from "node:crypto";
import { readRequestBody } from "./body-read.mjs";
import * as defaultFb from "./freebuff-accounts.mjs";
import { cliSystemPrompt } from "./freebuff-cli-harness.mjs";
import {
  buildToolPlan,
  buildUpstreamMessages,
  buildUpstreamSystem,
  cleanUsage,
  readUpstreamFrame,
  translateToolCall,
} from "./freebuff-tools.mjs";

export const DEFAULT_FREEBUFF_PORT = 8773;
const RENEW_BEFORE_MS = 15 * 60 * 1000;
const MIN_SESSION_MS = 60 * 1000;
// Freebuff Desktop releases an idle session after 15 min
// (FREEBUFF_DESKTOP_IDLE_RELEASE_MS in the 0.0.213 orchestrator).
const IDLE_RELEASE_MS = 15 * 60 * 1000;

let lastStartedSessions = null;

function sessionView(session) {
  return {
    key: session.modelKey,
    handle: session.handle,
    admittedAt: new Date(session.admittedAt).toISOString(),
    expiresAt: new Date(session.expiresAt).toISOString(),
  };
}

/** Sessions this process holds right now (for /control/freebuff). */
export function activeSessions() {
  if (!lastStartedSessions) return [];
  return [...lastStartedSessions.values()].map(sessionView);
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) {
    try { res.end(); } catch { /* gone */ }
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

/** Why an upstream chat refusal is worth one retry with a new session. */
export function sessionGone(status, text) {
  const body = String(text || "").toLowerCase();
  // Freebuff Desktop's FREEBUFF_GATE_CODES: session_limit_reached is a 409 that
  // does NOT end the session (a second admission would just burn an attempt).
  if (body.includes("session_limit_reached")) return false;
  if (status === 409) return true;
  if ((status === 404 || status === 410) && body.includes("session")) return true;
  return /session[_ -]?(expired|superseded|not[_ -]?found|ended|inactive)|no active session|instance[_ -]?(expired|unknown|not[_ -]?found)/.test(body);
}

function engineErrorStatus(status) {
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 409 || status === 429) return status;
  if (status === 410) return 404;
  return 502;
}

const callId = () => `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
const HEARTBEAT_MS = 45_000;
const TURN_TTL_MS = 6 * 60 * 60 * 1000;

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** One turn per chat: the first user message identifies the conversation. */
function conversationKey(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const firstUser = list.find((m) => m && m.role === "user");
  const system = list.find((m) => m && (m.role === "system" || m.role === "developer"));
  const seed = firstUser
    ? textOfContent(firstUser.content).slice(0, 8000)
    : `system:${textOfContent(system?.content).slice(0, 8000)}`;
  return crypto.createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

const sameAccount = (session, account) => !session?.accountId || !account?.userId || session.accountId === account.userId;

function isFreshPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const role = list[i]?.role;
    if (role === "system" || role === "developer") continue;
    return role === "user";
  }
  return false;
}

const promptId = () => Math.random().toString(36).substring(2, 15);

/** Parse an upstream SSE byte stream into { value } | { done } frames. */
export async function* sseFrames(byteStream) {
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (rawLine) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("data:")) return null;
    const payload = line.slice(5).trim();
    if (!payload) return null;
    if (payload === "[DONE]") return { done: true };
    try {
      return { value: JSON.parse(payload) };
    } catch {
      return null;
    }
  };
  for await (const chunk of byteStream) {
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const frame = handle(line);
      if (frame) yield frame;
    }
  }
  buffer += decoder.decode();
  if (buffer) {
    const frame = handle(buffer);
    if (frame) yield frame;
  }
}

/**
 * Start the transport. `deps.fb` may replace the account/catalog/session/chat
 * layer, so the offline proof drives the real HTTP server and translation with
 * a fake upstream.
 */
export function startFreebuffTransport(port = DEFAULT_FREEBUFF_PORT, deps = {}) {
  const fb = deps.fb || defaultFb;
  const cliInstanceId = typeof fb.cliInstanceId === "function" ? () => fb.cliInstanceId() : () => `cli:${crypto.randomUUID()}`;
  const cliClientEnv = typeof fb.cliClientEnv === "function" ? () => fb.cliClientEnv() : () => defaultFb.cliClientEnv();
  const cliInputProfile = typeof fb.cliInputProfile === "function" ? (text) => fb.cliInputProfile(text) : (text) => defaultFb.cliInputProfile(text);
  const log = deps.log || ((line) => { try { process.stderr.write(`freebuff-transport ${line}\n`); } catch { /* detached stderr */ } });
  const now = deps.now || (() => Date.now());
  const sessions = new Map(); // catalog model key -> { modelKey, handle, instanceId, admittedAt, expiresAt }
  const admitting = new Map(); // catalog model key -> Promise<{ session, catalog, row }>
  const renewing = new Map(); // catalog model key -> Promise<boolean>, one renewal at a time
  let lastCatalog = null;
  lastStartedSessions = sessions;
  const turns = new Map(); // conversation key -> one model run per user prompt

  function redact(text, account) {
    const fn = fb.redactFreebuff || defaultFb.redactFreebuff;
    if (typeof fn === "function") return fn(text, account);
    return String(text ?? "").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 800);
  }
  const alive = (session) => Boolean(session) && Number(session.expiresAt) > now() + MIN_SESSION_MS;

  function dropRemote(account, session, catalog = null) {
    try {
      return Promise.resolve(fb.endSession(account, session.instanceId, catalog || fb.catalogCached?.() || lastCatalog, session.admittedAt))
        .then((result) => {
          if (result && result.status && result.status !== 200) log(`DELETE session (${session.modelKey}) answered ${result.status}`);
        })
        .catch(() => { /* best effort */ });
    } catch {
      /* best effort */
      return Promise.resolve();
    }
  }

  /** Wait for a best-effort DELETE so a freed slot is really free, but never longer than waitMs. */
  async function dropRemoteAndWait(account, session, catalog = null, waitMs = 4000) {
    let timer = null;
    try {
      await Promise.race([
        dropRemote(account, session, catalog),
        new Promise((resolve) => {
          timer = setTimeout(resolve, waitMs);
          if (typeof timer.unref === "function") timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function finishRun(account, turn, status, errorMessage = "") {
    if (!turn || !turn.runId) return false;
    const runId = turn.runId;
    const steps = turn.steps.map((step) => ({ ...step }));
    turn.runId = "";
    void Promise.resolve()
      .then(() => fb.finishAgentRun(account, runId, {
        status,
        ...(errorMessage ? { errorMessage } : {}),
        totalSteps: steps.length,
        directCredits: 0,
        totalCredits: 0,
        steps,
      }))
      .then((result) => {
        if (result && result.httpStatus && result.httpStatus !== 200) log(`FINISH ${String(runId).slice(0, 8)} answered ${result.httpStatus}`);
      })
      .catch((error) => log(`FINISH ${String(runId).slice(0, 8)} failed: ${redact(String(error?.message || error), account).slice(0, 140)}`));
    if (status === "completed") {
      // The account's usage just changed: refresh the snapshot the panel reads
      // (throttled inside the accounts module, best effort).
      void Promise.resolve().then(() => fb.refreshTelemetry?.()).catch(() => {});
    }
    return true;
  }

  async function heartbeatTick() {
    if (sessions.size === 0 || typeof fb.sessionHeartbeat !== "function") return;
    let account;
    try { account = await fb.loadAccount(); } catch { return; }
    const cat = fb.catalogCached?.() || lastCatalog;
    for (const [key, session] of [...sessions]) {
      if (!sameAccount(session, account)) {
        // The vault now holds another account: its token must never touch this session.
        if (sessions.get(key) === session) sessions.delete(key);
        log(`dropped ${key} session from a previous account`);
        continue;
      }
      if (session.busy > 0) continue;
      if (now() - (session.lastUsedAt ?? session.admittedAt) >= IDLE_RELEASE_MS) {
        if (sessions.get(key) !== session) continue;
        sessions.delete(key);
        log(`released idle session for ${key}`);
        void dropRemote(account, session, cat);
        continue;
      }
      try {
        const res = await fb.sessionHeartbeat(account, session.instanceId, cat);
        const state = res?.json?.status;
        if (res?.status === 200 && typeof state === "string" && state !== "active" && !(state === "ended" && Number(res.json.gracePeriodRemainingMs) > 0)) {
          if (session.busy > 0) continue;
          if (sessions.get(key) === session) sessions.delete(key);
          log(`Freebuff ended ${key} session (${state})`);
        }
      } catch (error) {
        log(`heartbeat ${key} failed: ${redact(String(error?.message || error), account).slice(0, 140)}`);
      }
    }
  }

  async function sweepIdle(account, catalog = null) {
    const cutoff = now() - IDLE_RELEASE_MS;
    const releasing = [];
    for (const [key, session] of [...sessions]) {
      if (!sameAccount(session, account)) {
        sessions.delete(key);
        log(`dropped idle ${key} session from a previous account`);
        continue;
      }
      if (session.busy > 0) continue;
      if ((session.lastUsedAt ?? session.admittedAt) > cutoff) continue;
      sessions.delete(key);
      log(`released idle session for ${key}`);
      releasing.push(session);
    }
    // Wait for the DELETEs so the slots are free before a new admission.
    await Promise.all(releasing.map((session) => dropRemoteAndWait(account, session, catalog)));
  }

  /** The least-used idle session, or the one a premium_slot_taken refusal names, if it is ours. */
  function evictionCandidate(body, keepKey = "") {
    const named = typeof body?.currentInstanceId === "string" ? body.currentInstanceId : "";
    let pick = null;
    for (const [key, session] of sessions) {
      if (key === keepKey || session.busy > 0) continue;
      if (named && session.instanceId === named) return { key, session };
      if (!pick || (session.lastUsedAt ?? session.admittedAt) < (pick.session.lastUsedAt ?? pick.session.admittedAt)) pick = { key, session };
    }
    return pick;
  }

  async function admitFresh(account, catalog, row) {
    let cat = catalog;
    let target = row;
    let instanceId = cliInstanceId();
    let staleRefreshed = false;
    let evicted = false;
    const refreshRow = async () => {
      cat = await fb.getCatalog({ account, force: true });
      lastCatalog = cat;
      staleRefreshed = true;
      const next = cat?.byKey?.get(row.key);
      if (!next) throw Object.assign(new Error(`Freebuff no longer offers ${row.displayName || row.key}.`), { httpStatus: 400 });
      if (next.access !== "open" || next.premium === true) {
        const why = next.premium === true ? next.lockedLabel || "paid model" : next.lockedLabel || "locked";
        throw Object.assign(new Error(`${next.displayName || row.key} is not part of Freebuff's free access (${why}). Choose an open Freebuff model.`), { httpStatus: 400 });
      }
      target = next;
      instanceId = cliInstanceId();
    };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await fb.admitSession(account, { handle: target.handle, instanceId, catalog: cat });
      const body = result?.json || {};
      if (body.error === "freebuff_catalog_stale" && !staleRefreshed) {
        await refreshRow();
        continue;
      }
      if ((result?.httpStatus === 200 || result?.httpStatus === 201) && body.status === "active") {
        const admittedAt = Date.parse(body.admittedAt);
        const expiresAt = Date.parse(body.expiresAt);
        const session = {
          modelKey: row.key,
          accountId: account.userId || "",
          handle: target.handle,
          instanceId: typeof body.instanceId === "string" && body.instanceId ? body.instanceId : instanceId,
          admittedAt: Number.isFinite(admittedAt) ? admittedAt : now(),
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : now() + 60 * 60 * 1000,
          lastUsedAt: now(),
          busy: 0,
        };
        sessions.set(row.key, session);
        log(`admitted ${row.key} (${session.handle}) until ${new Date(session.expiresAt).toISOString()}`);
        return { session, catalog: cat, row: target };
      }
      const capacity = body.status === "purchase_capacity" || body.status === "premium_slot_taken" || body.error === "purchase_capacity";
      if (capacity && !evicted) {
        const candidate = evictionCandidate(body, row.key);
        if (candidate) {
          sessions.delete(candidate.key);
          log(`released idle ${candidate.key} session to make a Freebuff slot (${String(body.status || body.error || "capacity")})`);
          await dropRemoteAndWait(account, candidate.session, cat);
          evicted = true;
          instanceId = cliInstanceId();
          continue;
        }
        const orphanId = typeof body.currentInstanceId === "string" ? body.currentInstanceId : "";
        if (orphanId) {
          log(`released orphaned session ${orphanId.slice(0, 20)} to make a Freebuff slot`);
          await dropRemoteAndWait(account, { modelKey: row.key, instanceId: orphanId }, cat);
          evicted = true;
          instanceId = cliInstanceId();
          continue;
        }
      }
      const text = String(body.message || body.error || result?.text || "").replace(/\s+/g, " ").trim();
      const detail = redact(text, account).slice(0, 240) || `HTTP ${result?.httpStatus ?? 0}`;
      const error = new Error(`Freebuff admission failed (${result?.httpStatus ?? 0}): ${detail}`);
      error.httpStatus = result?.httpStatus === 429 ? 429 : capacity ? 409 : 502;
      throw error;
    }
    throw Object.assign(new Error("Freebuff admission did not settle."), { httpStatus: 502 });
  }

  async function renew(account, catalog, session) {
    const already = renewing.get(session.modelKey);
    if (already) return already;
    const task = renewOnce(account, catalog, session).finally(() => renewing.delete(session.modelKey));
    renewing.set(session.modelKey, task);
    return task;
  }

  async function renewOnce(account, catalog, session) {
    try {
      const result = await fb.admitSession(account, { handle: session.handle, instanceId: session.instanceId, renewalId: crypto.randomUUID(), catalog });
      const body = result?.json || {};
      const expiresAt = Date.parse(body.expiresAt);
      if ((result?.httpStatus === 200 || result?.httpStatus === 201) && body.status === "active" && Number.isFinite(expiresAt) && expiresAt > session.expiresAt) {
        session.expiresAt = expiresAt;
        log(`renewed ${session.modelKey} until ${new Date(expiresAt).toISOString()}`);
        return true;
      }
    } catch (error) {
      log(`renew ${session.modelKey} failed: ${redact(String(error?.message || error), account).slice(0, 160)}`);
    }
    return false;
  }

  async function ensureSession(account, catalog, row) {
    await sweepIdle(account, catalog);
    let session = sessions.get(row.key) || null;
    if (session && !sameAccount(session, account)) {
      sessions.delete(row.key);
      log(`dropped ${row.key} session from a previous account`);
      session = null;
    }
    if (session && !alive(session)) {
      sessions.delete(row.key);
      dropRemote(account, session, catalog);
      session = null;
    }
    if (session) {
      if (session.expiresAt - now() < RENEW_BEFORE_MS) {
        await renew(account, fb.catalogCached?.() || catalog, session);
        if (!alive(session)) {
          sessions.delete(row.key);
          dropRemote(account, session, catalog);
          session = null;
        }
      }
      if (session) {
        session.lastUsedAt = now();
        return { session, catalog: fb.catalogCached?.() || catalog, row };
      }
    }
    const pending = admitting.get(row.key);
    if (pending) return pending;
    const task = admitFresh(account, catalog, row).finally(() => admitting.delete(row.key));
    admitting.set(row.key, task);
    return task;
  }

  async function relayStream(res, { upstream, account, turn, modelKey, plan, stream, gone }) {
    const state = { calls: new Map(), usage: null, finish: "", failure: "" };
    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(now() / 1000);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    }
    const send = (delta, finishReason = null, more = {}) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: modelKey, choices: [{ index: 0, delta, finish_reason: finishReason }], ...more })}\n\n`);
    };
    let text = "";
    let reasoning = "";
    let sawDone = false;
    let aborted = false;
    const onClose = () => {
      if (!res.writableEnded) {
        aborted = true;
        upstream.abort?.();
      }
    };
    res.on("close", onClose);
    try {
      for await (const frame of sseFrames(upstream.bodyStream())) {
        if (frame.done) {
          sawDone = true;
          continue;
        }
        const piece = readUpstreamFrame(frame.value, state);
        if (state.failure) break;
        if (piece.reasoning_content) {
          reasoning += piece.reasoning_content;
          if (stream) send({ reasoning_content: piece.reasoning_content });
        }
        if (piece.content) {
          text += piece.content;
          if (stream) send({ content: piece.content });
        }
      }
    } catch (error) {
      if (!aborted) state.failure = `connection closed before Freebuff finished its reply: ${redact(String(error?.message || error), account).slice(0, 160)}`;
    }
    res.removeListener("close", onClose);

    if (aborted || gone.aborted) {
      log(`client closed the ${modelKey} turn mid-stream; upstream aborted`);
      finishRun(account, turn, "cancelled", "client disconnected");
      return;
    }
    if (!state.failure && !state.finish && !sawDone) state.failure = "connection closed before Freebuff finished its reply";

    const calls = [];
    if (!state.failure) {
      for (const index of [...state.calls.keys()].sort((a, b) => a - b)) {
        const raw = state.calls.get(index);
        if (!raw || !raw.name) continue;
        for (const mapped of translateToolCall(raw.name, raw.arguments || "{}", plan)) {
          calls.push({ id: callId(), type: "function", function: { name: mapped.name, arguments: mapped.arguments } });
        }
      }
    }

    if (state.failure) {
      const message = redact(state.failure, account).slice(0, 400);
      log(`turn for ${modelKey} failed: ${message}`);
      finishRun(account, turn, "failed", message);
      if (stream) {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } else {
        sendJson(res, 502, { error: { message } });
      }
      return;
    }

    const usage = cleanUsage(state.usage);
    const finishReason = state.finish === "length" ? "length" : calls.length ? "tool_calls" : "stop";
    if (stream) {
      if (calls.length) send({ tool_calls: calls.map((call, index) => ({ index, ...call })) });
      send({}, finishReason, usage ? { usage } : {});
      if (!res.writableEnded && !res.destroyed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }
    } else {
      sendJson(res, 200, {
        id,
        object: "chat.completion",
        created,
        model: modelKey,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: text || null,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(calls.length ? { tool_calls: calls } : {}),
          },
          finish_reason: finishReason,
        }],
        ...(usage ? { usage } : {}),
      });
    }
    if (!calls.length) finishRun(account, turn, "completed");
  }

  async function handleChat(res, body, gone) {
    const modelKey = typeof body?.model === "string" ? body.model : "";
    let account;
    try {
      account = await fb.loadAccount();
    } catch (error) {
      sendJson(res, 503, { error: { message: String(error?.message || error).slice(0, 240) } });
      return;
    }
    let catalog;
    try {
      catalog = await fb.getCatalog({ account });
      lastCatalog = catalog;
    } catch (error) {
      sendJson(res, 502, { error: { message: redact(String(error?.message || error), account).slice(0, 240) } });
      return;
    }
    let row = catalog?.byKey?.get(modelKey);
    if (!row) {
      sendJson(res, 400, { error: { message: `Unknown Freebuff model "${modelKey}". Choose a Freebuff row from the model list.` } });
      return;
    }
    if (row.access !== "open" || row.premium === true) {
      const why = row.premium === true ? row.lockedLabel || "paid model" : row.lockedLabel || "locked";
      sendJson(res, 400, { error: { message: `${row.displayName || modelKey} is not part of Freebuff's free access (${why}). Choose an open Freebuff model.` } });
      return;
    }
    const asked = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim().toLowerCase() : "";
    const effortFor = (candidate) => {
      const offers = Array.isArray(candidate.efforts) ? candidate.efforts.filter((value) => typeof value === "string" && value) : [];
      if (asked && offers.length > 0 && !offers.includes(asked)) {
        return { error: `${candidate.displayName || modelKey} does not reason at "${asked}"; it offers ${offers.join(", ")}.` };
      }
      let effort = "";
      if (offers.length > 0) {
        if (offers.includes(asked)) effort = asked;
        else if (typeof candidate.defaultEffort === "string" && offers.includes(candidate.defaultEffort)) effort = candidate.defaultEffort;
      }
      return { effort };
    };
    const initialEffort = effortFor(row);
    if (initialEffort.error) {
      sendJson(res, 400, { error: { message: initialEffort.error, type: "invalid_request_error" } });
      return;
    }

    const plan = buildToolPlan(body.tools);
    const cursorSystem = buildUpstreamSystem(body.messages);
    const systemText = `${cliSystemPrompt(row.displayName)}\n\n# Cursor session instructions (these take precedence over the Freebuff CLI rules above wherever they differ)\n\n${cursorSystem}`;
    const messages = buildUpstreamMessages(body.messages, systemText);
    const stream = body.stream !== false;

    const convKey = conversationKey(body.messages);
    let conv = turns.get(convKey) || null;
    if (conv && (now() - conv.lastUsedAt > TURN_TTL_MS || (conv.accountId && account.userId && conv.accountId !== account.userId))) {
      // Another account's run/trace/session ids must never be continued under this sign-in.
      turns.delete(convKey);
      conv = null;
    }
    if (!conv) {
      conv = { accountId: account.userId || "", traceSessionId: crypto.randomUUID(), runId: "", clientId: "", step: 0, steps: [], lastUsedAt: now() };
      turns.set(convKey, conv);
    }
    if (isFreshPrompt(body.messages)) {
      if (conv.runId) finishRun(account, conv, "completed");
      conv.clientId = promptId();
      conv.step = 0;
      conv.steps = [];
      conv.runId = "";
    } else if (!conv.clientId) {
      conv.clientId = promptId();
    }
    conv.lastUsedAt = now();

    let failure = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let held;
      try {
        held = await ensureSession(account, catalog, row);
      } catch (error) {
        failure = error;
        break;
      }
      const session = held.session;
      if (held.catalog) catalog = held.catalog;
      if (held.row) row = held.row;
      if (row.access !== "open" || row.premium === true) {
        const why = row.premium === true ? row.lockedLabel || "paid model" : row.lockedLabel || "locked";
        failure = Object.assign(new Error(`${row.displayName || modelKey} is not part of Freebuff's free access (${why}). Choose an open Freebuff model.`), { httpStatus: 400 });
        break;
      }
      const chosen = effortFor(row);
      if (chosen.error) {
        failure = Object.assign(new Error(chosen.error), { httpStatus: 400 });
        break;
      }
      const effort = chosen.effort;
      session.busy = (session.busy || 0) + 1;
      session.lastUsedAt = now();
      try {
        if (!conv.runId) {
          const run = await fb.startAgentRun(account).catch((error) => ({ httpStatus: 0, runId: "", text: String(error?.message || error) }));
          if (!run || !run.runId) {
            failure = Object.assign(new Error(`Freebuff agent run did not start (${run?.httpStatus ?? 0}): ${redact(run?.text || "", account).slice(0, 160)}`), { httpStatus: 502 });
            break;
          }
          conv.runId = run.runId;
          if (!conv.clientId) conv.clientId = promptId();
          if (conv.step > 0 || conv.steps.length) {
            conv.step = 0;
            conv.steps = [];
          }
        }
        const stepNumber = conv.step + 1;
        const stepStart = new Date(now()).toISOString();
        const lastUser = [...(Array.isArray(body.messages) ? body.messages : [])].reverse().find((m) => m && m.role === "user");
        const lastText = typeof lastUser?.content === "string"
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("")
            : "";
        const metadata = {
          freebuff_instance_id: session.instanceId,
          freebuff_multi_session: "1",
          surface: "cli",
          freebuff_client_env: cliClientEnv(),
          freebuff_input_profile: cliInputProfile(lastText),
          trace_session_id: conv.traceSessionId,
          repo_snapshot: JSON.stringify({ gitAvailable: false, repositoryVisibility: "unknown", fileCount: 0, fileCountIsLowerBound: false, testFileCount: 0, changedFileCount: 0, changedFileScanTruncated: false }),
          compaction_version: "summary-v1",
          compaction_root_model: row.handle,
          compaction_root_version: "summary-v1",
          compaction_root_run_id: conv.runId,
          compaction_request_id: crypto.randomUUID(),
          compaction_request_group: "other",
          llm_step_number: String(stepNumber),
          run_id: conv.runId,
          client_id: conv.clientId,
          cost_mode: "free",
          ...(effort ? { freebuff_reasoning_effort: effort } : {}),
        };
        const requestBody = JSON.stringify({
          model: row.handle,
          codebuff_metadata: metadata,
          provider: { data_collection: "deny" },
          messages,
          ...(plan.upstream.length ? { tools: plan.upstream, tool_choice: "auto" } : {}),
          stream: true,
        });
        let upstream;
        try {
          upstream = await fb.openChatStream(account, { body: requestBody, catalog });
        } catch (error) {
          finishRun(account, conv, "failed", String(error?.message || error));
          failure = Object.assign(new Error(`Freebuff chat failed: ${redact(String(error?.message || error), account).slice(0, 200)}`), { httpStatus: 502 });
          break;
        }
        if (upstream.status !== 200) {
          const text = (await upstream.readAll().catch(() => Buffer.alloc(0))).toString("utf8");
          if (attempt === 0 && sessionGone(upstream.status, text)) {
            log(`session for ${row.key} was ended by Freebuff (${upstream.status}); admitting a new one`);
            sessions.delete(row.key);
            dropRemote(account, session, catalog);
            continue;
          }
          finishRun(account, conv, "failed", redact(text, account).slice(0, 500));
          const detail = redact(text, account).slice(0, 300).replace(/\s+/g, " ") || `HTTP ${upstream.status}`;
          sendJson(res, engineErrorStatus(upstream.status), { error: { message: `Freebuff refused (${upstream.status}): ${detail}`, type: "upstream_error", code: upstream.status } });
          return;
        }
        conv.step = stepNumber;
        conv.steps.push({ id: crypto.randomUUID(), stepNumber, messageId: null, status: "completed", startTime: stepStart });
        conv.lastUsedAt = now();
        await relayStream(res, { upstream, account, turn: conv, modelKey, plan, stream, gone });
        return;
      } finally {
        session.busy = Math.max(0, (session.busy || 1) - 1);
        session.lastUsedAt = now();
      }
    }
    const status = Number(failure?.httpStatus) || 502;
    const message = redact(String(failure?.message || failure || "Freebuff request failed"), account);
    if (conv.runId) finishRun(account, conv, "failed", message.slice(0, 500));
    sendJson(res, status, { error: { message } });
  }

  const heartbeatMs = deps.heartbeatMs === undefined ? HEARTBEAT_MS : Number(deps.heartbeatMs);
  const heartbeatTimer = heartbeatMs > 0 ? setInterval(() => { void heartbeatTick(); }, heartbeatMs) : null;
  if (heartbeatTimer && typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

  const server = http.createServer(async (req, res) => {
    const gone = { aborted: false };
    res.on("close", () => {
      if (!res.writableEnded) gone.aborted = true;
    });
    try {
      if (req.method === "GET" && req.url === "/health") {
        const cat = fb.catalogCached?.() || lastCatalog;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          transport: "freebuff-desktop",
          signedIn: fb.hasFreebuffVault?.() === true,
          sessions: [...sessions.values()].map(sessionView),
          catalogRows: Array.isArray(cat?.rows) ? cat.rows.length : 0,
        }));
        return;
      }
      if (req.method !== "POST" || !String(req.url || "").startsWith("/v1/chat/completions")) {
        sendJson(res, 404, { error: { message: "Not found" } });
        return;
      }
      const read = await readRequestBody(req);
      if (!read.ok) {
        sendJson(res, read.status, { error: { message: read.error } });
        return;
      }
      let body;
      try {
        body = JSON.parse(read.text || "{}");
      } catch {
        sendJson(res, 400, { error: { message: "Invalid JSON" } });
        return;
      }
      await handleChat(res, body, gone);
    } catch (error) {
      if (gone.aborted) return;
      const message = redact(String(error?.message || error));
      log(`unexpected: ${message}`);
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.write(`data: ${JSON.stringify({ error: { message: `connection closed before Freebuff finished its reply: ${message}` } })}\n\n`);
            res.write("data: [DONE]\n\n");
          } catch { /* gone */ }
          res.end();
        }
      } else {
        sendJson(res, 500, { error: { message } });
      }
    }
  });
  server.on("close", () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  });
  return server;
}
