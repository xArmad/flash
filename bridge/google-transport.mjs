/**
 * Google AI Pro (Antigravity gateway) transport, mounted next to the Claude
 * transport on its own loopback port.
 *
 * The engine already knows how to talk to an OpenAI-Chat-shaped endpoint
 * (that is how the OpenCode Go rows work), so this server accepts exactly that
 * shape and translates it to the gateway's envelope. Nothing about the engine
 * or Cursor changes; a Gemini row is just another OpenAI row pointed here.
 *
 *   engine  POST /v1/chat/completions  (OpenAI chat shape)
 *   here    POST {base}:streamGenerateContent?alt=sse  (gemini 4 envelope)
 *
 * Multiple Google accounts: a request uses the pinned account
 * (`FLASH_GOOGLE_ACCOUNT`), else the active one, and rotates to the next on a
 * quota/limit answer, so an exhausted account does not end the turn.
 */
import http from "node:http";
import { randomUUID } from "node:crypto";
import {
  accountsDir,
  createTokenCache,
  discoverProject,
  gatewayHeaders,
  listAccounts,
  redactSecrets,
  saveProject,
  streamUrl,
  nonStreamUrl,
} from "./google-accounts.mjs";
import { readRequestBody } from "./body-read.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "./atomic-json.mjs";

export const DEFAULT_GOOGLE_PORT = 8772;
const ACTIVE_PATH = () => join(accountsDir(), "active.json");
const PROJECT_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Gemini signs every tool call and refuses a later turn whose functionCall
 * parts no longer carry that signature ("Function call is missing a
 * thought_signature", measured 2026-11-24). The engine rebuilds tool calls
 * from its own model and keeps none of the provider's extra fields, so the
 * signature cannot ride back through it — but this transport minted the call
 * ids, so it remembers id -> signature and re-attaches it when the call comes
 * back. Kept on disk so a host reload does not lose a live chat's signatures.
 */
const SIGNATURES_PATH = () => join(accountsDir(), "tool-signatures.json");
const SIGNATURE_LIMIT = 5000;
const signatureCache = new Map();

function loadSignatures() {
  if (signatureCache.size) return;
  try {
    const stored = JSON.parse(readFileSync(SIGNATURES_PATH(), "utf8"));
    for (const [id, signature] of Object.entries(stored || {})) signatureCache.set(id, signature);
  } catch {
    /* none yet */
  }
}

export function rememberSignature(id, signature) {
  if (!id || typeof signature !== "string" || !signature) return;
  loadSignatures();
  signatureCache.set(id, signature);
  while (signatureCache.size > SIGNATURE_LIMIT) {
    signatureCache.delete(signatureCache.keys().next().value);
  }
  try {
    writeJsonFile(SIGNATURES_PATH(), Object.fromEntries(signatureCache));
  } catch {
    /* remembering is a convenience; the turn still works without a reload */
  }
}

export function signatureFor(id) {
  loadSignatures();
  return signatureCache.get(id) || "";
}

/** Which account a request uses. */
export function activeAccountId() {
  if (process.env.FLASH_GOOGLE_ACCOUNT) return String(process.env.FLASH_GOOGLE_ACCOUNT);
  try {
    return JSON.parse(readFileSync(ACTIVE_PATH(), "utf8")).id || "";
  } catch {
    return "";
  }
}

export function pickAccounts({ prefer = "" } = {}) {
  const accounts = listAccounts();
  if (!accounts.length) return [];
  const wanted = prefer || activeAccountId();
  const first = accounts.findIndex((account) => account.id === wanted || account.email === wanted);
  if (first < 0) return accounts;
  return [accounts[first], ...accounts.filter((_, index) => index !== first)];
}

/**
 * Families whose only ids are effort-named (`gemini-4-neon-high`): the level is
 * part of the id, and a bare id answers 404. Measured against the gateway
 * 2026-11-25.
 */
export const EFFORT_NAMED_FAMILIES = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-3.8-flash": ["low", "medium", "high"],
};

/**
 * Families that are a single id with no level in it, and the levels the API
 * accepts for them. `gemini-3-flash-high` is a 404: the id is bare and the
 * level travels in `thinkingConfig` only. Measured 2026-11-25.
 */
export const BARE_ID_FAMILIES = {
  "gemini-3-flash": ["low", "medium", "high"],
  "gemini-3.5-flash-lite": ["low", "medium", "high"],
  "gemini-3.1-flash-lite": ["low", "medium", "high"],
  "gemini-2.5-flash": ["low", "medium", "high"],
  "gemini-4-hydrogen-sonar": ["low", "medium", "high"],
};

/** Every level a row really offers, for the picker's menu and for checks. */
export function supportedLevels(model) {
  return EFFORT_NAMED_FAMILIES[model] || BARE_ID_FAMILIES[model] || null;
}

/**
 * The id and thinking config to send for one row at one effort.
 *
 * No substitution: an effort the model does not have is refused, because
 * quietly running a different level than the one that was picked is wrong.
 * An effort-named family puts the level in the id; a bare-id family keeps its
 * id and puts the level in `thinkingConfig` only.
 */
export function gatewayTarget(model, effort = "") {
  const base = String(model || "");
  const level = String(effort || "").trim().toLowerCase();
  const effortNamed = EFFORT_NAMED_FAMILIES[base];
  const bare = BARE_ID_FAMILIES[base];
  if (!effortNamed && !bare) return { model: base, level: "" };
  const supported = effortNamed || bare;
  if (level && !supported.includes(level)) {
    const error = new Error(`${base} does not reason at "${level}"; it offers ${supported.join(", ")}`);
    error.unsupportedEffort = level;
    throw error;
  }
  const chosen = level || "high";
  if (effortNamed) return { model: `${base}-${chosen}`, level: "" };
  return { model: base, level: chosen.toUpperCase() };
}

/** OpenAI `tools` -> Gemini `tools.functionDeclarations`. */
export function geminiTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined;
  const declarations = [];
  for (const tool of tools) {
    const fn = tool?.function || tool;
    if (!fn?.name) continue;
    declarations.push({
      name: fn.name,
      description: fn.description || "",
      parameters: fn.parameters || { type: "object", properties: {} },
    });
  }
  return declarations.length ? [{ functionDeclarations: declarations }] : undefined;
}

/** OpenAI messages -> the gateway's contents + systemInstruction. */
export function geminiContents(messages) {
  const contents = [];
  const systemParts = [];
  const toolNames = new Map();
  for (const message of messages || []) {
    const role = message?.role;
    if (role === "system" || role === "developer") {
      const text = textOf(message.content);
      if (text) systemParts.push({ text });
      continue;
    }
    if (role === "tool") {
      // Gemini matches a result to its call by the tool's name, and the engine
      // sends only the call's id. The answers to one message's calls belong
      // together in the next message.
      const part = {
        functionResponse: {
          name: toolNames.get(message.tool_call_id) || message.name || "tool",
          response: { result: textOf(message.content) },
        },
      };
      const last = contents.at(-1);
      if (last?.parts[0].functionResponse) last.parts.push(part);
      else contents.push({ role: "user", parts: [part] });
      continue;
    }
    if (role === "assistant") {
      const parts = [];
      const text = textOf(message.content);
      if (text) parts.push({ text });
      for (const call of message.tool_calls || []) {
        if (call?.id) toolNames.set(call.id, call.function?.name);
        let args = {};
        try {
          args = JSON.parse(call?.function?.arguments || "{}");
        } catch {
          args = {};
        }
        const part = { functionCall: { name: call?.function?.name || "tool", args } };
        // Gemini requires the signature it issued for this call to come back
        // on every later turn; without it the whole turn is refused with 400.
        const signature =
          (typeof call?.thoughtSignature === "string" && call.thoughtSignature) || signatureFor(call?.id || "");
        if (signature) part.thoughtSignature = signature;
        parts.push(part);
      }
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    const parts = partsOf(message.content);
    if (parts.length) contents.push({ role: "user", parts });
  }
  return { contents, systemParts };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n");
  }
  return "";
}

function partsOf(content) {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (part?.type === "text" && typeof part.text === "string" && part.text) parts.push({ text: part.text });
    if (part?.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      const match = /^data:([^;]+);base64,(.*)$/s.exec(String(url || ""));
      if (match) parts.push({ inlineData: { mimeType: match[1], data: match[2] } });
    }
  }
  return parts;
}

/** The full request body the gateway expects. */
export function geminiRequest({ model, messages, tools, maxTokens, temperature, effort, project }) {
  const { contents, systemParts } = geminiContents(messages);
  let target;
  try {
    target = gatewayTarget(model, effort);
  } catch (error) {
    return { error: String(error?.message || error) };
  }
  const generationConfig = {};
  if (Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0) generationConfig.maxOutputTokens = Number(maxTokens);
  if (Number.isFinite(Number(temperature))) generationConfig.temperature = Number(temperature);
  // An effort-named id already carries its level; a bare id needs it here.
  if (target.level) generationConfig.thinkingConfig = { thinkingLevel: target.level };
  const request = { contents, generationConfig };
  if (systemParts.length) request.systemInstruction = { parts: systemParts };
  const declarations = geminiTools(tools);
  if (declarations) request.tools = declarations;
  return {
    project,
    model: target.model,
    request,
    userAgent: "antigravity",
    requestId: randomUUID(),
  };
}

/** The gateway wraps every payload as {"response": {...}}; unwrap it once. */
export function unwrapGateway(payload) {
  if (payload && typeof payload === "object" && payload.response && typeof payload.response === "object") {
    return payload.response;
  }
  return payload;
}

/** One SSE `data:` chunk -> the OpenAI delta it means. */
export function chunkToDelta(raw) {
  const payload = unwrapGateway(raw);
  const candidate = payload?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  let text = "";
  const toolCalls = [];
  for (const part of parts) {
    if (typeof part?.text === "string" && !part.thought) text += part.text;
    if (part?.functionCall) {
      const call = {
        id: `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
        type: "function",
        function: { name: part.functionCall.name || "tool", arguments: JSON.stringify(part.functionCall.args || {}) },
      };
      // Gemini signs every tool call. On the following turn it refuses a
      // history whose functionCall parts lack that signature ("Function call
      // is missing a thought_signature", measured 2026-11-24), so the
      // signature travels with the call and comes back with it.
      if (typeof part.thoughtSignature === "string" && part.thoughtSignature) {
        call.thoughtSignature = part.thoughtSignature;
      }
      rememberSignature(call.id, call.thoughtSignature || "");
      toolCalls.push(call);
    }
  }
  const usage = payload?.usageMetadata
    ? {
        prompt_tokens: Number(payload.usageMetadata.promptTokenCount || 0),
        completion_tokens: Number(payload.usageMetadata.candidatesTokenCount || 0),
        total_tokens: Number(payload.usageMetadata.totalTokenCount || 0),
      }
    : null;
  return { text, toolCalls, finish: candidate?.finishReason ? String(candidate.finishReason).toLowerCase() : "", usage };
}

/**
 * Why a payload means the reply failed, or "". Only STOP and MAX_TOKENS end a
 * reply normally: SAFETY, MALFORMED_FUNCTION_CALL and the others used to look
 * like a finished, empty answer.
 */
function failureIn(raw) {
  const payload = unwrapGateway(raw);
  const error = raw?.error || payload?.error;
  // "upstream request failed" is what the engine reads as the provider's fault.
  if (error) return redactSecrets(`upstream request failed: ${error.code || ""} ${error.message || error.status || "no reason given"}`);
  const blocked = payload?.promptFeedback?.blockReason;
  if (blocked) return `Google blocked this prompt (${blocked})`;
  const reason = payload?.candidates?.[0]?.finishReason;
  return reason && reason !== "STOP" && reason !== "MAX_TOKENS" ? `Gemini stopped without finishing its reply (${reason})` : "";
}

/** The JSON payload of every SSE frame. The gateway ends frames with CRLF pairs. */
async function* gatewayFrames(body) {
  const decoder = new TextDecoder();
  let buffer = "";
  const read = (frame) => {
    const line = frame.split(/\r?\n/).find((text) => text.startsWith("data:"));
    try { return JSON.parse(line.slice(5)); } catch { return null; }
  };
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop();
    for (const frame of frames) {
      const payload = read(frame);
      if (payload) yield payload;
    }
  }
  const last = read(buffer);
  if (last) yield last;
}

function sse(res, value) {
  if (!res || res.writableEnded || res.destroyed) return;
  try {
    res.write(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`);
  } catch {
    /* the reply socket is gone */
  }
}

/** Is this answer the gateway saying the account is out of room? */
export function isQuotaAnswer(status, text) {
  const body = String(text || "").toLowerCase();
  return (
    status === 429 ||
    /resource_exhausted|quota|rate limit|exceeded your current quota|capacity/.test(body)
  );
}

/**
 * Is this answer the account itself being unusable (not verified, wrong region,
 * signed out)? Those move to the next account in the same turn, exactly like a
 * quota refusal: leaving one unverified account as the active one made every
 * request fail while another account had room (measured 2026-11-25, 403
 * VALIDATION_REQUIRED).
 */
export function isAccountUnusable(status, text) {
  const body = String(text || "").toLowerCase();
  return (
    status === 401 ||
    status === 403 ||
    /validation_required|permission_denied|verify your account|not eligible|unauthenticated|invalid_grant/.test(body)
  );
}

/**
 * Start the transport. `deps` is injectable so the proof runs offline: fetch,
 * token cache, account list, project lookup.
 */
export function startGoogleTransport(port = DEFAULT_GOOGLE_PORT, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const tokens = deps.tokens || createTokenCache({ fetchImpl });
  const accounts = deps.accounts || pickAccounts;
  const projects = new Map();
  const log = deps.log || ((line) => process.stderr.write(`google-transport ${line}\n`));

  async function projectFor(account, accessToken) {
    const cached = projects.get(account.id);
    if (cached && Date.now() - cached.at < PROJECT_TTL_MS) return cached.project;
    const stored = String(account.project || "").trim();
    if (stored) {
      projects.set(account.id, { project: stored, at: Date.now() });
      return stored;
    }
    const discovered = await (deps.discoverProject || discoverProject)(accessToken, { fetchImpl });
    projects.set(account.id, { project: discovered, at: Date.now() });
    try {
      saveProject(account.id, discovered);
    } catch {
      /* storing the project is a convenience, not a requirement */
    }
    return discovered;
  }

  const server = http.createServer(async (req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    try {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, transport: "google-antigravity", accounts: accounts().length }));
        return;
      }
      if (req.method !== "POST" || !String(req.url || "").startsWith("/v1/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Not found" } }));
        return;
      }
      const read = await readRequestBody(req);
      if (!read.ok) {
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
      const pool = accounts({ prefer: body.account || "" });
      if (!pool.length) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "No Google account signed in. Run: node bridge/google-login.mjs" } }));
        return;
      }
      const stream = body.stream !== false;
      let lastStatus = 0;
      let lastText = "";
      for (const account of pool) {
        if (gone.signal.aborted) return;
        let accessToken;
        let project;
        try {
          accessToken = await tokens.accessToken(account.refresh_token);
          project = await projectFor(account, accessToken);
        } catch (error) {
          lastStatus = 409;
          lastText = redactSecrets(String(error?.message || error));
          log(`account ${account.email || account.id}: ${lastText}`);
          continue;
        }
        const envelope = geminiRequest({
          model: body.model,
          messages: body.messages,
          tools: body.tools,
          maxTokens: body.max_tokens ?? body.max_completion_tokens,
          temperature: body.temperature,
          effort: body.reasoning_effort,
          project,
        });
        if (envelope.error) {
          // A level this model does not reason at. Say so; never quietly run
          // a different level than the one that was picked.
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: envelope.error, type: "invalid_request_error" } }));
          return;
        }
        let response;
        try {
          response = await fetchImpl(stream ? streamUrl() : nonStreamUrl(), {
            method: "POST",
            headers: gatewayHeaders(accessToken),
            body: JSON.stringify(envelope),
            signal: AbortSignal.any([gone.signal, AbortSignal.timeout(stream ? 900_000 : 300_000)]),
          });
        } catch (error) {
          if (gone.signal.aborted) return;
          lastStatus = 502;
          lastText = redactSecrets(String(error?.message || error));
          log(`account ${account.email || account.id}: request failed: ${lastText}`);
          continue;
        }
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          lastStatus = response.status;
          lastText = redactSecrets(text).slice(0, 500);
          log(`account ${account.email || account.id}: gateway ${response.status} ${lastText.slice(0, 160)}`);
          // Out of room, or this account cannot serve at all: try the next
          // signed-in account in the same turn. One unverified account must not
          // fail a turn another account can answer.
          if (isQuotaAnswer(response.status, text) || isAccountUnusable(response.status, text)) continue;
          res.writeHead(response.status === 400 ? 400 : 502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `Google gateway refused (${response.status}): ${lastText}` } }));
          return;
        }
        if (!stream) {
          const payload = await response.json().catch(() => ({}));
          const failure = failureIn(payload);
          if (failure) {
            res.writeHead(502, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: failure } }));
            return;
          }
          const { text, toolCalls, finish } = chunkToDelta(payload);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: `chatcmpl-${randomUUID()}`,
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model: body.model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: text || null,
                    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
                  },
                  finish_reason: finish === "max_tokens" ? "length" : toolCalls.length ? "tool_calls" : "stop",
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const id = `chatcmpl-${randomUUID()}`;
        const send = (delta, finishReason = null, more = {}) => sse(res, {
          id,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: body.model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...more,
        });
        let finish = "";
        let failure = "";
        let usage = null;
        // Counted over the whole reply: the engine joins the arguments of calls
        // that share an index, and each frame carries its own calls.
        let calls = 0;
        for await (const payload of gatewayFrames(response.body)) {
          failure = failureIn(payload);
          if (failure) break;
          const chunk = chunkToDelta(payload);
          if (chunk.usage) usage = chunk.usage;
          if (chunk.finish) finish = chunk.finish;
          if (!chunk.text && !chunk.toolCalls.length) continue;
          send({
            ...(chunk.text ? { content: chunk.text } : {}),
            ...(chunk.toolCalls.length ? { tool_calls: chunk.toolCalls.map((call) => ({ index: calls++, ...call })) } : {}),
          });
        }
        // "connection closed" is what the engine reads as a cut connection.
        if (!failure && !finish) failure = "connection closed before Gemini finished its reply";
        if (failure) {
          log(`account ${account.email || account.id}: ${failure}`);
          sse(res, { error: { message: failure } });
        } else {
          send({}, finish === "max_tokens" ? "length" : calls ? "tool_calls" : "stop", usage ? { usage } : {});
        }
        sse(res, "[DONE]");
        res.end();
        return;
      }
      res.writeHead(lastStatus || 502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Every Google account failed. Last: ${lastText}` } }));
    } catch (error) {
      if (gone.signal.aborted) return;
      const message = redactSecrets(String(error?.message || error));
      log(`unexpected: ${message}`);
      if (res.headersSent) {
        const cut = error?.name === "TimeoutError" ? "provider request timed out after 15 minutes" : `connection closed by Google: ${message}`;
        sse(res, { error: { message: cut } });
        sse(res, "[DONE]");
      } else {
        res.writeHead(500, { "content-type": "application/json" });
        res.write(JSON.stringify({ error: { message } }));
      }
      res.end();
    }
  });
  return server;
}
