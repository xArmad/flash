/**
 * @proof-kind offline
 * @proof-timeout 120000
 * §84 — a saved Anthropic Console API key is a Claude source beside the
 * subscription, selected in the Flash panel, and routing's limit move walks
 * both kinds in one list.
 *
 * Everything runs in a temp accounts folder against a fake Messages API on a
 * loopback port (FLASH_ANTHROPIC_BASE => SANDBOXED: no Desktop cookies, no
 * claude.ai, no network). The sandbox also holds a fake OAuth token in
 * FLASH_OAUTH_AUTH, so "did the key or the subscription pay?" is answerable
 * from the headers the fake received.
 *
 *   P1  selection: the active API row resolves to {kind:"api", key}
 *   P2  a selected API row sends x-api-key, no Bearer, no OAuth-only beta;
 *       a small body also omits the long-context beta
 *   P3  a selected website row still resolves to the chat route (unchanged)
 *   P4  a 429 on the key moves to the next row and its key serves the retry;
 *       the failed key is marked cooling with the provider's reset
 *   P5  a key with no other key left moves to the subscription row (and loads
 *       its website session, not a key)
 *   P6  a full subscription with a cooled-down key moves back to the key
 *   P7  the Console spend limit answers 400, not 429; it still counts as a limit
 *   P8  the spend cap's "regain access on ..." date becomes the reset time
 *   P9  the key is never written to meta.json, a log, or a /control reply
 *   P10 the panel renders it as one more row (API key tag, no window meter)
 *       and its add form posts to the one new endpoint
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const KEY_A = "sk-ant-api03-PROOFA-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "sk-ant-api03-PROOFB-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s84-api-key-"));
const accounts = path.join(root, "accounts");
const fakeAuth = path.join(root, "auth.json");
fs.mkdirSync(accounts, { recursive: true });
fs.writeFileSync(fakeAuth, JSON.stringify({
  anthropic: { type: "oauth", access: "sk-ant-oat-offline-proof-fake-token", expires: Date.now() + 86_400_000 },
}, null, 2));
const authBytes = () => createHash("sha256").update(fs.readFileSync(fakeAuth)).digest("hex");
const authBefore = authBytes();

// --- fake Messages API (loopback, recorded) --------------------------------
const plan = [];
const seen = [];
const fake = http.createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  seen.push({ at: Date.now(), headers: req.headers, body: JSON.parse(raw || "{}") });
  const item = plan.shift() || { kind: "text" };
  if (item.kind === "status") {
    res.writeHead(item.status, { "content-type": "application/json", ...(item.headers || {}) });
    res.end(JSON.stringify(item.body || { type: "error", error: { type: "rate_limit_error", message: "fake 429" } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_fake_${seen.length}` });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message: { id: `msg_${seen.length}`, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } } });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: item.text || "answer" } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
  ev("message_stop", {});
  res.end();
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));

// Sandbox BEFORE the modules read these at import time.
Object.assign(process.env, {
  FLASH_ANTHROPIC_BASE: `http://127.0.0.1:${fake.address().port}`,
  FLASH_CLAUDE_ACCOUNTS: accounts,
  FLASH_CLAUDE_ROUTING: path.join(accounts, "routing.json"),
  FLASH_OAUTH_AUTH: fakeAuth,
  FLASH_WIRE_LOG: path.join(root, "wire.log"),
  FLASH_CLAUDE_STATE: path.join(root, "state.json"),
  FLASH_GO_ROOT: path.join(root, "go"),
  FLASH_GO_AUTH: path.join(root, "go-auth.json"),
});
delete process.env.FLASH_CLAUDE_WEBSITE;

const { protectText } = await import("./claude-secret.mjs");
const accountsMod = await import("./claude-accounts.mjs");
// §84: routing mode is stored by go-accounts (one state file for both
// providers); claude-accounts only consumes it.
const { setRoutingMode } = await import("./go-accounts.mjs");
const desktop = await import("./claude-desktop.mjs");
if (path.resolve(desktop.accountPaths().dir) !== path.resolve(accounts)) {
  console.log(`ABORT the sandbox accounts folder is not in use (${desktop.accountPaths().dir})`);
  process.exit(2);
}

// --- the subscription row and two saved keys -------------------------------
fs.mkdirSync(path.join(accounts, "chat01"), { recursive: true });
fs.writeFileSync(path.join(accounts, "chat01", "session.bin"),
  protectText(JSON.stringify({ cookie: "sessionKey=s84-proof; lastActiveOrg=org-proof", orgId: "org-proof" })));
fs.writeFileSync(path.join(accounts, "chat01", "meta.json"), JSON.stringify({ id: "chat01", label: "Subscription", rank: 1, enabled: true }));
const rowA = accountsMod.saveClaudeApiAccount("API A", KEY_A);
const rowB = accountsMod.saveClaudeApiAccount("API B", KEY_B);

const results = [];
const check = (name, ok, detail = "") => { results.push(Boolean(ok)); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

const transport = desktop.startClaudeTransport(0, { background: false });
await new Promise((resolve) => (transport.listening ? resolve() : transport.once("listening", resolve)));
const port = transport.address().port;
const post = (text) => new Promise((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-session-affinity": "s84" } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => resolve({ status: res.statusCode, text: body }));
  });
  req.on("error", (error) => resolve({ status: 0, text: String(error?.message || error) }));
  req.setTimeout(20_000, () => req.destroy(new Error("proof request hung 20 s")));
  req.end(JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 64, stream: true, messages: [{ role: "user", content: text }] }));
});

let code = 1;
try {
  accountsMod.useAccount(rowA.id);

  // P1 ---------------------------------------------------------------------
  const routeA = await accountsMod.activeClaudeRoute();
  check("P1 the selected API row resolves to its key", routeA.kind === "api" && routeA.id === rowA.id && routeA.key === KEY_A,
    `kind=${routeA.kind} id=${routeA.id}`);

  // P2 ---------------------------------------------------------------------
  const first = await post("hello from the key");
  const req1 = seen[0] || {};
  const beta1 = String(req1.headers?.["anthropic-beta"] || "");
  check("P2 the selected key pays: x-api-key, no Bearer, no OAuth-only or long-context beta",
    first.status === 200 && /answer/.test(first.text)
      && req1.headers?.["x-api-key"] === KEY_A
      && !req1.headers?.authorization
      && !/oauth-2025-04-20/.test(beta1)
      && !/context-1m-2025-08-07/.test(beta1),
    `status=${first.status} x-api-key=${req1.headers?.["x-api-key"] ? "set" : "missing"} bearer=${req1.headers?.authorization || "none"} beta=${beta1.slice(0, 60)}`);

  // P3 ---------------------------------------------------------------------
  accountsMod.useAccount("chat01");
  const routeChat = await accountsMod.activeClaudeRoute();
  check("P3 a website row still resolves to the chat route", routeChat.kind === "chat" && routeChat.id === "chat01", `kind=${routeChat.kind}`);

  // P4: key A hits its 429; key B serves the retry --------------------------
  accountsMod.setClaudeEnabled("chat01", false);
  accountsMod.useAccount(rowA.id);
  await setRoutingMode("claude", "order");
  plan.push({ kind: "status", status: 429, headers: { "retry-after": "120" } });
  plan.push({ kind: "text", text: "served-by-b" });
  const moved = await post("second try");
  const req2 = seen[1] || {}, req3 = seen[2] || {};
  const metaA = JSON.parse(fs.readFileSync(path.join(accounts, rowA.id, "meta.json"), "utf8"));
  const coolingUntil = Date.parse(String(metaA.exhaustedUntil || ""));
  check("P4 a 429 on the key moves to the next row, whose key serves it",
    moved.status === 200 && /served-by-b/.test(moved.text)
      && req2.headers?.["x-api-key"] === KEY_A && req3.headers?.["x-api-key"] === KEY_B
      && desktop.activeAccountId() === rowB.id,
    `status=${moved.status} active=${desktop.activeAccountId()} keys=${req2.headers?.["x-api-key"] === KEY_A}/${req3.headers?.["x-api-key"] === KEY_B}`);
  check("P4b the failed key is cooling until the provider's reset, with no fake window percent",
    Number.isFinite(coolingUntil) && coolingUntil > Date.now() + 60_000 && !metaA.usage,
    `exhaustedUntil=${metaA.exhaustedUntil || ""} usage=${JSON.stringify(metaA.usage || null)}`);

  // P5: no other key left -> the subscription row ---------------------------
  accountsMod.setClaudeEnabled("chat01", true);
  await setRoutingMode("claude", "order");
  const toSub = await accountsMod.pinAndLoadClaude("s84", true, rowB.id);
  check("P5 keys exhausted: the move lands on the subscription row and loads its session",
    toSub.moved && toSub.kind === "chat" && toSub.id === "chat01" && /sessionKey=/.test(String(toSub.session?.cookie || "")),
    `moved=${toSub.moved} kind=${toSub.kind} id=${toSub.id}`);

  // P6: the subscription is full; a key that cooled down serves again --------
  const metaAPath = path.join(accounts, rowA.id, "meta.json");
  const metaA2 = JSON.parse(fs.readFileSync(metaAPath, "utf8"));
  delete metaA2.exhaustedUntil;
  fs.writeFileSync(metaAPath, JSON.stringify(metaA2));
  const toKey = await accountsMod.pinAndLoadClaude("s84", true, "chat01");
  check("P6 a full subscription moves back to the (reset) key",
    toKey.moved && toKey.kind === "api" && toKey.id === rowA.id && toKey.key === KEY_A && toKey.failed?.id === "chat01",
    `moved=${toKey.moved} kind=${toKey.kind} id=${toKey.id}`);

  // P7/P8: the Console spend limit is a limit, with its own reset date -------
  // The date is computed from "now" so the fixture cannot rot: a hardcoded
  // 2026-12-01 made P8 red from 2026-12-02 on, with the parser working.
  const capDate = new Date(Date.now() + 5 * 86_400_000);
  const ymd = capDate.toISOString().slice(0, 10);
  const spendText = `You have reached your specified API usage limits. You will regain access on ${ymd} at 00:00 UTC.`;
  check("P7 a 400 spend limit counts as a limit; an ordinary 400 does not",
    accountsMod.limitFailure(`Claude Messages API refused (400): ${spendText}`) === true
      && accountsMod.limitFailure("Claude Messages API refused (400): invalid request") === false,
    "400 spend/400 invalid");
  const resetIso = (await import("./routing.mjs")).limitResetAt(spendText, null, "");
  check("P8 the spend cap's date becomes the reset time", resetIso === `${ymd}T00:00:00.000Z`, `${resetIso || "(none)"} vs ${ymd}`);

  // P9: no secret in meta, the wire log, or a /control reply -----------------
  const files = [];
  const walk = (dir) => { for (const name of fs.readdirSync(dir)) { const full = path.join(dir, name); if (fs.statSync(full).isDirectory()) walk(full); else files.push(full); } };
  walk(accounts);
  const leaked = files.filter((file) => {
    const text = fs.readFileSync(file, "utf8");
    return text.includes(KEY_A) || text.includes(KEY_B);
  });
  const wire = fs.existsSync(process.env.FLASH_WIRE_LOG) ? fs.readFileSync(process.env.FLASH_WIRE_LOG, "utf8") : "";
  const controlText = JSON.stringify(await accountsMod.controlStatus({}));
  check("P9 the key is only ciphertext on disk: not in meta, the wire log or /control",
    leaked.length === 0 && !wire.includes(KEY_A) && !controlText.includes(KEY_A) && !controlText.includes("sk-ant-"),
    `plaintextFiles=${leaked.length}`);
  const control = await accountsMod.controlStatus({});
  const publicA = control.accounts.find((row) => row.id === rowA.id) || {};
  check("P9b the API row reaches /control as kind=api with its last four characters",
    publicA.kind === "api" && publicA.tail === KEY_A.slice(-4) && JSON.stringify(publicA.methods) === '["api"]' && publicA.used === null,
    `kind=${publicA.kind} tail=${publicA.tail} methods=${JSON.stringify(publicA.methods)}`);
  check("P9c the shared login file is untouched", authBytes() === authBefore);

  // P10: the panel ----------------------------------------------------------
  const require = createRequire(import.meta.url);
  const { panelHtml, applyMessage } = require("./flash-switch/control.js");
  const html = panelHtml({ on: true, error: "", nonce: "n84", control: { ...control, routing: { claude: "order", go: "order" } } });
  const articles = html.split("<article").slice(1);
  const apiArticle = articles.find((article) => article.includes("API A")) || "";
  // §86: the row carries its bill (apiSpendHtml) instead of a session/week window
  check("P10 the panel shows the key as one more account row, with its bill and no window meter",
    /API key/.test(html) && /id="claude-api-save"/.test(html) && /id="claude-api-key"/.test(html)
      && apiArticle.length > 0
      && !/% used/.test(apiArticle)
      && !/class="meter"/.test(apiArticle)
      && /class="api-spend"/.test(apiArticle) && /Spent today/.test(apiArticle) && /This month/.test(apiArticle),
    `apiArticleLength=${apiArticle.length} windowMeter=${/class="meter"/.test(apiArticle)} spend=${/class="api-spend"/.test(apiArticle)}`);
  const calls = [];
  await applyMessage({ type: "claude-api-add", label: "API C", key: KEY_A }, { postControl: async (p, body) => { calls.push({ p, body }); } });
  await applyMessage({ type: "claude-api-add", label: "empty", key: "" }, { postControl: async () => { throw new Error("empty key must not be posted"); } });
  check("P10b the add form posts the one new endpoint and never an empty key",
    calls.length === 1 && calls[0].p === "/control/claude-api-add" && calls[0].body.key === KEY_A,
    JSON.stringify(calls.map((c) => c.p)));

  // §86 --------------------------------------------------------------------
  // B1: a replayed thinking block is bound to its prefix; the documented remedy
  // is block_binding drop_block + the thinking-binding-controls beta on EVERY
  // request (both credential kinds). The proxy used to strip the field and
  // omit the beta (25 refused requests on 2026-11-09).
  const postThinking = (text) => new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/messages", method: "POST", headers: { "content-type": "application/json", "x-session-affinity": "s86" } }, (res) => {
      let body = ""; res.setEncoding("utf8"); res.on("data", (c) => { body += c; }); res.on("end", () => resolve({ status: res.statusCode, text: body }));
    });
    req.on("error", (error) => resolve({ status: 0, text: String(error?.message || error) }));
    req.setTimeout(20_000, () => req.destroy(new Error("proof request hung 20 s")));
    req.end(JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 64, stream: true, thinking: { type: "adaptive", display: "summarized" }, messages: [
      { role: "user", content: text },
      { role: "assistant", content: [{ type: "thinking", thinking: "earlier reasoning", signature: "sig-from-another-prefix" }, { type: "text", text: "earlier answer" }] },
      { role: "user", content: `${text} again` },
    ] }));
  });
  accountsMod.useAccount(rowA.id);
  const nKey = seen.length;
  const keyTurn = await postThinking("binding on the key");
  const keyReq = seen[nKey] || {};
  accountsMod.useAccount("chat01");
  const nOauth = seen.length;
  const oauthTurn = await postThinking("binding on the subscription");
  const oauthReq = seen[nOauth] || {};
  const bindingOf = (r) => r.body?.thinking?.block_binding?.prefix_mismatch_behavior;
  const betaOf = (r) => String(r.headers?.["anthropic-beta"] || "");
  check("B1 block_binding drop_block + its beta go out on the key AND the OAuth path (adaptive thinking kept intact)",
    keyTurn.status === 200 && oauthTurn.status === 200
      && bindingOf(keyReq) === "drop_block" && bindingOf(oauthReq) === "drop_block"
      && keyReq.body?.thinking?.type === "adaptive" && oauthReq.body?.thinking?.type === "adaptive"
      && /thinking-binding-controls-2026-08-01/.test(betaOf(keyReq)) && /thinking-binding-controls-2026-08-01/.test(betaOf(oauthReq))
      && keyReq.headers?.["x-api-key"] === KEY_A && /^Bearer /.test(String(oauthReq.headers?.authorization || "")),
    `key: status=${keyTurn.status} binding=${bindingOf(keyReq)} beta=${/binding-controls/.test(betaOf(keyReq))} | oauth: status=${oauthTurn.status} binding=${bindingOf(oauthReq)} beta=${/binding-controls/.test(betaOf(oauthReq))}`);
  check("B1b the earlier thinking block itself is forwarded unmodified (nothing is stripped client-side)",
    JSON.stringify(keyReq.body?.messages?.[1]?.content?.[0]) === JSON.stringify({ type: "thinking", thinking: "earlier reasoning", signature: "sig-from-another-prefix" }),
    JSON.stringify(keyReq.body?.messages?.[1]?.content?.[0] || null).slice(0, 120));

  // B2: the key's bill. Every 200 on the key is priced (FAMILY_FACTS) and lands
  // on the row as spend.days[today]; the subscription row has no spend.
  await new Promise((r) => setTimeout(r, 150)); // noteClaudeApiSpend is fire-and-forget
  const rowsNow = accountsMod.listSavedAccounts();
  const keyRow = rowsNow.find((row) => row.id === rowA.id) || {};
  const subRow = rowsNow.find((row) => row.id === "chat01") || {};
  check("B2 the key row carries today's spend in USD and a request count; the subscription row carries none",
    keyRow.spend && Number(keyRow.spend.usdToday) > 0 && Number(keyRow.spend.requestsToday) >= 1 && Number(keyRow.spend.usdMonth) >= Number(keyRow.spend.usdToday)
      && subRow.spend === null,
    `key spend=${JSON.stringify(keyRow.spend || null).slice(0, 120)} sub spend=${JSON.stringify(subRow.spend)}`);

  // B3: a key with no Console credit cools for a day (not 15 min) and the
  // notice names billing; picking the row again in the panel clears the mark.
  accountsMod.useAccount(rowB.id);
  const unfunded = "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
  plan.push({ kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: unfunded } } });
  plan.push({ kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: unfunded } } }); // the move to key A: also refused here, so the loop ends on a notice
  plan.push({ kind: "status", status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "fake 429" } } }); // the subscription too
  const dead = await post("spend on an unfunded key");
  const rowBAfter = accountsMod.listSavedAccounts().find((row) => row.id === rowB.id) || {};
  const coolMs = Date.parse(String(rowBAfter.exhaustedUntil || "")) - Date.now();
  check("B3 an unfunded key is a limit: it cools ~24 h and the chat reads a billing notice, not a raw 400",
    dead.status === 429 && /credit balance is too low/.test(dead.text) && /Plans & Billing/.test(dead.text) && /quota exceeded/.test(dead.text)
      && coolMs > 23 * 3600_000 && coolMs <= 24 * 3600_000,
    `status=${dead.status} coolHours=${(coolMs / 3600_000).toFixed(1)} text=${dead.text.slice(0, 100)}`);
  const reuse = await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/control/use", method: "POST", headers: { "content-type": "application/json" } }, (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, text: b })); });
    req.on("error", () => resolve({ status: 0, text: "" }));
    req.end(JSON.stringify({ id: rowB.id }));
  });
  const rowBPicked = accountsMod.listSavedAccounts().find((row) => row.id === rowB.id) || {};
  check("B3b picking the key again in the panel clears its cooldown (the owner just bought credits)",
    reuse.status === 200 && !rowBPicked.exhaustedUntil && desktop.activeAccountId() === rowB.id,
    `status=${reuse.status} exhaustedUntil=${rowBPicked.exhaustedUntil}`);

  // ----- §88: rotation -------------------------------------------------------
  // A fresh subscription row (never limited) and key A; the rows the earlier
  // cases left marked are switched off so each case below has one way to go.
  const metaFile = (id) => path.join(accounts, id, "meta.json");
  const patchMeta = (id, patch) => fs.writeFileSync(metaFile(id), JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile(id), "utf8")), ...patch }));
  const activeDoc = () => JSON.parse(fs.readFileSync(path.join(accounts, "active.json"), "utf8"));
  const usedBy = (r) => (r?.headers?.["x-api-key"] ? `key:${String(r.headers["x-api-key"]).slice(-4)}` : /^Bearer /.test(String(r?.headers?.authorization || "")) ? "oauth" : "none");
  const limited = (retryAfter) => ({ kind: "status", status: 429, headers: { "retry-after": String(retryAfter) }, body: { type: "error", error: { type: "rate_limit_error", message: "fake 429" } } });
  const cleared = { exhaustedUntil: null, limitReason: null, limitAt: null, limitModel: null };
  fs.mkdirSync(path.join(accounts, "chat02"), { recursive: true });
  fs.writeFileSync(path.join(accounts, "chat02", "session.bin"),
    protectText(JSON.stringify({ cookie: "sessionKey=s88-proof; lastActiveOrg=org-proof2", orgId: "org-proof2" })));
  fs.writeFileSync(metaFile("chat02"), JSON.stringify({ id: "chat02", label: "Subscription 2", rank: 1, enabled: true }));
  accountsMod.setClaudeEnabled("chat01", false);
  accountsMod.setClaudeEnabled(rowB.id, false);
  patchMeta(rowA.id, { ...cleared, enabled: true });
  await setRoutingMode("claude", "order");
  // B3 plans three refusals and its loop ends after two (chat01 is already
  // cooling from the P-cases), so one planned 429 is still queued; every case
  // below plans exactly the answers it needs.
  plan.length = 0;

  // R1: the owner picks the subscription; it hits a limit that resets in 2 s.
  accountsMod.useAccount("chat02");
  const n1 = seen.length;
  plan.push(limited(2));
  const movedTurn = await post("a limit on the picked subscription");
  const afterMove = activeDoc();
  const controlMoved = await accountsMod.controlStatus({});
  const pub = (control, id) => (control.accounts || []).find((row) => row.id === id) || {};
  check("R1 §88 a limit moves the TURN to the key; the owner's pick stays the subscription (active.json preferred, /control preferred)",
    movedTurn.status === 200 && seen.length === n1 + 2 && usedBy(seen[n1]) === "oauth" && usedBy(seen[n1 + 1]) === "key:aaaa"
      && afterMove.id === rowA.id && afterMove.preferred === "chat02"
      && pub(controlMoved, rowA.id).selected === true && pub(controlMoved, "chat02").preferred === true && pub(controlMoved, rowA.id).preferred === false,
    `status=${movedTurn.status} requests=${seen.slice(n1).map(usedBy).join(",")} active=${JSON.stringify(afterMove)} chat02.preferred=${pub(controlMoved, "chat02").preferred}`);

  // R2: while the picked row cools, turns stay where they were moved.
  const n2 = seen.length;
  const stay = await post("while the picked row is cooling");
  check("R2 §88 while the picked row cools, the turn stays on the overflow account (one request, no bounce)",
    stay.status === 200 && seen.length === n2 + 1 && usedBy(seen[n2]) === "key:aaaa" && activeDoc().preferred === "chat02",
    `status=${stay.status} requests=${seen.slice(n2).map(usedBy).join(",")} active=${JSON.stringify(activeDoc())}`);

  // R3: its reset passes with NO usage poll in between (the sandbox has none):
  // the mark's synthetic 100 % ends with the mark and the next turn goes back.
  await new Promise((r) => setTimeout(r, 2300));
  const controlReset = await accountsMod.controlStatus({});
  const n3 = seen.length;
  const back = await post("after the limit reset");
  check("R3 §88 once the picked row's limit has reset, the next turn returns to it by itself; the mark's synthetic 100 % ended with the mark",
    back.status === 200 && seen.length === n3 + 1 && usedBy(seen[n3]) === "oauth"
      && JSON.stringify(activeDoc()) === JSON.stringify({ id: "chat02" })
      && pub(controlReset, "chat02").usage?.fiveHour == null && pub(controlReset, "chat02").used == null,
    `status=${back.status} requests=${seen.slice(n3).map(usedBy).join(",")} active=${JSON.stringify(activeDoc())} chat02.fiveHour=${pub(controlReset, "chat02").usage?.fiveHour}`);

  // R4: routing off never moves, so it never returns; a switched-off pick is not returned to.
  const moveOff = () => fs.writeFileSync(path.join(accounts, "active.json"), JSON.stringify({ id: rowA.id, preferred: "chat02" }));
  moveOff();
  await setRoutingMode("claude", "off");
  const offReturn = accountsMod.returnToPreferred();
  await setRoutingMode("claude", "order");
  accountsMod.setClaudeEnabled("chat02", false);
  const disabledReturn = accountsMod.returnToPreferred();
  accountsMod.setClaudeEnabled("chat02", true);
  const onReturn = accountsMod.returnToPreferred();
  check("R4 §88 routing off never returns; a pick the owner switched off is not returned to; an enabled pick with room is",
    offReturn === "" && disabledReturn === "" && onReturn === "chat02" && activeDoc().id === "chat02",
    `off="${offReturn}" disabled="${disabledReturn}" on="${onReturn}" active=${JSON.stringify(activeDoc())}`);

  // R5: the owner picks the KEY; it hits a limit; the move to the subscription
  // row goes out on the OAuth API (the full-fidelity path), not the website backup.
  accountsMod.useAccount(rowA.id);
  const n5 = seen.length;
  plan.push(limited(60));
  const viaOauth = await post("a limit on the picked key");
  check("R5 §88 a move from a key to a subscription row is served by the OAuth API (second request is Bearer), and the pick stays the key",
    viaOauth.status === 200 && seen.length === n5 + 2 && usedBy(seen[n5]) === "key:aaaa" && usedBy(seen[n5 + 1]) === "oauth"
      && activeDoc().id === "chat02" && activeDoc().preferred === rowA.id,
    `status=${viaOauth.status} requests=${seen.slice(n5).map(usedBy).join(",")} active=${JSON.stringify(activeDoc())} text=${viaOauth.text.slice(0, 90).replace(/\s+/g, " ")}`);

  // U1: a key Anthropic calls out of credit is benched WITH its reason, asked
  // again every few minutes with one token, and comes back by itself.
  patchMeta(rowB.id, { ...cleared, enabled: true });
  accountsMod.setClaudeEnabled(rowA.id, false);
  accountsMod.useAccount(rowB.id);
  const nU = seen.length;
  plan.push({ kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: unfunded } } });
  const benched = await post("the key is out of credit");
  const metaB = () => JSON.parse(fs.readFileSync(metaFile(rowB.id), "utf8"));
  const benchedMeta = metaB();
  check("U1 §88 an out-of-credit key is benched with its reason and the refused model; the turn is served by the subscription",
    benched.status === 200 && usedBy(seen[nU]) === "key:bbbb" && usedBy(seen[nU + 1]) === "oauth"
      && benchedMeta.limitReason === "unfunded" && benchedMeta.limitModel === "claude-sonnet-5-5"
      && Date.parse(benchedMeta.exhaustedUntil) - Date.now() > 23 * 3600_000
      && accountsMod.listSavedAccounts().find((row) => row.id === rowB.id)?.limitReason === "unfunded",
    `status=${benched.status} requests=${seen.slice(nU).map(usedBy).join(",")} reason=${benchedMeta.limitReason} model=${benchedMeta.limitModel}`);
  const nU2 = seen.length;
  const notDue = await accountsMod.recheckUnfundedKeys(Date.now());
  const sentEarly = seen.length - nU2;
  plan.push({ kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: unfunded } } });
  const stillOut = await accountsMod.recheckUnfundedKeys(Date.now() + 6 * 60_000);
  const probe = seen[nU2] || {};
  const stillMeta = metaB();
  check("U2 §88 the re-check is not sent before its interval; when due it is ONE request on that key with max_tokens 1; a refusal keeps the mark",
    notDue.length === 0 && sentEarly === 0 && stillOut.length === 0 && seen.length === nU2 + 1
      && usedBy(probe) === "key:bbbb" && probe.body?.max_tokens === 1 && probe.body?.model === "claude-sonnet-5-5" && probe.body?.stream === undefined
      && stillMeta.limitReason === "unfunded" && Boolean(stillMeta.exhaustedUntil),
    `early=${sentEarly} due-requests=${seen.length - nU2} by=${usedBy(probe)} max_tokens=${probe.body?.max_tokens} model=${probe.body?.model} reason=${stillMeta.limitReason}`);
  const funded = await accountsMod.recheckUnfundedKeys(Date.now() + 12 * 60_000); // the fake answers 200
  const fundedMeta = metaB();
  const nU3 = seen.length;
  const onKeyAgain = await post("the key serves again");
  check("U3 §88 the first re-check that is served clears the mark, and the next turn goes back to the key the owner picked",
    funded.length === 1 && funded[0] === rowB.id && !fundedMeta.exhaustedUntil && !fundedMeta.limitReason
      && onKeyAgain.status === 200 && seen.length === nU3 + 1 && usedBy(seen[nU3]) === "key:bbbb" && JSON.stringify(activeDoc()) === JSON.stringify({ id: rowB.id }),
    `cleared=${JSON.stringify(funded)} exhaustedUntil=${fundedMeta.exhaustedUntil} reason=${fundedMeta.limitReason} next=${seen.slice(nU3).map(usedBy).join(",")} active=${JSON.stringify(activeDoc())}`);

  code = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
} finally {
  transport.closeAllConnections?.();
  await new Promise((r) => transport.close(r));
  fake.closeAllConnections?.();
  await new Promise((r) => fake.close(r));
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§84 Claude API key: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(code);
