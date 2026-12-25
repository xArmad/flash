#!/usr/bin/env node
/**
 * @proof-kind offline
 * @proof-timeout 300000
 *
 * Round 3: every export of goal-ask.mjs, and every command form of goal-judge.mjs,
 * gets a proof that FAILS when the code is semantically broken. Round 2's mutation
 * pass measured 9 of the then 15 goal-ask exports with no covering proof.
 * 2026-12-14: account routing moved into the engine (one system for chats and
 * the judge), so the judge's own row loop, database reader and quota memory are
 * gone, and their letters (F, L, the row parts of G0/H/J) went with them. The
 * DeepSeek letters now drive a fake engine; the engine's own Rust tests prove
 * the account hop. Each letter below names the mutation it kills.
 *
 * Runs ~68 checks, several spawning child processes, so under a loaded suite it needs
 * far more than the 120 s default: measured 37 s alone, timed out at 120 s while other
 * proofs were also spawning nodes.
 *
 *   A  the owner's live judge config and goals are hashed, and must be identical
 *      at the end (no proof may read-modify-write the live state)
 *   B  export parity: all 15 exports exist and are callable
 *   C  judgeEffort                  (mutant: a level list typed in the code)
 *   D  judgeBudgetMs                (mutant: return the raw fractional budget)
 *   E  safeError, end to end        (mutant: delete the loose-redaction pass)
 *   G  answerFromResponse / usageFromResponse / messageText (mutant: ignore deltas)
 *   G0 engineExternalKey / engineBase (mutant: return a key with the API off)
 *   H  candidates                   (mutant: drop the second transport target)
 *   I  ask, Claude path             (mutant: give the first target the whole budget)
 *   J  askDeepSeek through the engine (mutant: accept an empty answer)
 *   K  goal-judge.mjs, every command form, corrupt config, unknown fields,
 *      read-only config, concurrent atomic saves
 *   L  goal-ask reads no engine database and keeps no routing state of its own
 *
 * Every server is a loopback stub on a random port, which the suite's network
 * guard allows (it blocks only Flash's live ports and non-loopback hosts). At
 * most two real provider calls are permitted for the whole audit; this proof
 * makes zero.
 *
 * Usage: node bridge/_proof_goal_judge_exports.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { answered, fakeClaudeModels, fakeEngine, refused } from "./_fake_engine.mjs";
import { pathToFileURL } from "node:url";

process.env.FLASH_CLAUDE_MODELS_SNAPSHOT = fakeClaudeModels();
// The default judge depends on the saved OpenCode accounts: none here.
process.env.FLASH_GO_ROOT = path.join(os.tmpdir(), "flash-proof-no-accounts");

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const ASK_PATH = path.join(HERE, "goal-ask.mjs");
const JUDGE_PATH = path.join(HERE, "goal-judge.mjs");
const HOOK_ENTRY = path.join(HERE, "goal-hook-entry.mjs");
const ASK_URL = pathToFileURL(ASK_PATH).href;
const GUARD_URL = pathToFileURL(path.join(HERE, "_proof_net_guard.mjs")).href;
/**
 * The suite runs a module's top level with NO arguments, so a "no healthy
 * rows" case that depends on a closed port cannot open one: under
 * `_run_proofs --offline` the guard blocks live ports and, worse, a reply-holding
 * socket on 8771 or 8766 is exactly the "unresponsive host" a chat is stuck on.
 * The guard exports its verdict, so an unreachable engine is proved on the
 * decision table instead of by opening a socket.
 */
const guardVerdict = (await import(GUARD_URL)).verdict;
const GUARD_PORT = (() => {
  const server = net.createServer();
  try {
    server.listen(0, "127.0.0.1");
    const port = server.address().port;
    server.close();
    return port;
  } catch {
    return 37654;
  }
})();
const DEAD_ENGINE = `http://127.0.0.1:${GUARD_PORT}`;

let pass = 0;
let fail = 0;
const check = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`PASS ${name}`); }
  catch (error) { fail += 1; console.log(`FAIL ${name}: ${error?.message || error}`); }
};

/* ------------------------------------------------------------------ A: guard */

/**
 * The live state this proof must never change.
 *
 * The judge config is in scope for the WHOLE tree: a proof that reads it with
 * goal-judge's own default path aborts a run of this proof ("config changed")
 * even when the file's bytes are identical, which is a false alarm. A real
 * write changes the bytes or `at`, so the check below compares content, not
 * mtime, and this proof's own goal fixture exists only to catch a hook run that
 * wrote the owner's store.
 *
 * The owner's goal files are another agent's live workspace: this proof never
 * touches them, but another chat mid-run can rewrite one while this proof runs,
 * so asserting their bytes here would fail this proof for someone else's work.
 * Nothing this proof runs can reach that folder (every path is a temp FLASH_GOAL_DIR
 * or fake HOME), so it does not make the claim at all rather than make it falsely.
 */
const LIVE = {
  config: path.join(HERE, "state", "goal-judge.json"),
};
function fingerprint() {
  const out = {};
  const one = (file) => {
    try {
      const buf = fs.readFileSync(file);
      out[file] = `${buf.length}:${crypto.createHash("sha256").update(buf).digest("hex")}`;
    } catch { out[file] = "absent"; }
  };
  one(LIVE.config);
  return out;
}
const LIVE_BEFORE = fingerprint();
console.log(`guard: live judge config ${LIVE_BEFORE[LIVE.config]}`);

/* ---------------------------------------------------------------- utilities */

const BOXES = [];
function box(tag = "box") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gje-${tag}-`));
  BOXES.push(dir);
  return dir;
}

/** A temp HOME, so nothing the judge might write can reach the owner's. */
function fakeHome() {
  const home = box("home");
  return { home };
}

const servers = [];
function stub(handler) {
  const state = { hits: [], bodies: [], headers: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      state.hits.push(req.url);
      try { state.bodies.push(JSON.parse(body)); } catch { state.bodies.push(null); }
      state.headers.push(req.headers);
      handler({ req, res, n: state.hits.length, state });
    });
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    state.port = server.address().port;
    state.base = `http://127.0.0.1:${state.port}`;
    state.close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    resolve(state);
  }));
}


/**
 * Every child inherits a preload that records any open of the live judge config.
 *
 * Reading that file with goal-judge's `show` and writing it back are the same
 * bytes, so a content hash cannot see the read; a proof that quietly ran
 * `goal-judge show` against the owner's config would pass every assertion here
 * while doing exactly what round 2 was told never to do. The spike records the
 * open, and the final check fails on it.
 */
function makeSpike() {
  const file = path.join(box("spike"), "spike.mjs");
  fs.writeFileSync(file, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const target = process.env.FLASH_GUARD_CONFIG ? path.resolve(process.env.FLASH_GUARD_CONFIG) : "";',
    'const marker = process.env.FLASH_GUARD_SPIKE || "";',
    'const hit = (p) => { try { if (target && p !== marker && path.resolve(String(p)) === target) fs.appendFileSync(marker, "hit\\n"); } catch {} };',
    'const origRead = fs.readFileSync;',
    'fs.readFileSync = function (p, ...rest) { hit(p); return origRead.call(this, p, ...rest); };',
    'const origOpen = fs.openSync;',
    'fs.openSync = function (p, ...rest) { hit(p); return origOpen.call(this, p, ...rest); };',
    'const origWrite = fs.writeFileSync;',
    'fs.writeFileSync = function (p, ...rest) { hit(p); return origWrite.call(this, p, ...rest); };',
    'const origRename = fs.renameSync;',
    'fs.renameSync = function (from, to, ...rest) { hit(from); hit(to); return origRename.call(this, from, to, ...rest); };',
  ].join("\n"), "utf8");
  return file;
}
const SPIKE = makeSpike();
const SPIKE_MARK = path.join(path.dirname(SPIKE), "opened");

function run(script, args, { home, env = {}, input = "", timeout = 90000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      env: {
        ...process.env,
        ...(home ? { USERPROFILE: home } : {}),
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=${pathToFileURL(SPIKE).href}`.trim(),
        FLASH_GUARD_CONFIG: LIVE.config,
        FLASH_GUARD_SPIKE: SPIKE_MARK,
        ...env,
      },
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, ms: Date.now() - started }); });
    child.stdin.end(input);
  });
}

/** Longest contiguous run of `key` that appears verbatim in `text`. */
function longestFragment(text, key) {
  let longest = 0;
  for (let i = 0; i < key.length; i += 1) {
    for (let j = i + longest + 1; j <= key.length; j += 1) {
      if (text.includes(key.slice(i, j))) longest = j - i; else break;
    }
  }
  return longest;
}

let generation = 0;
/** A fresh copy of goal-ask per test, so env changes cannot leak between cases. */
async function freshAsk() {
  generation += 1;
  return import(`${ASK_URL}?case=${generation}`);
}

/* -------------------------------------------------------------- B: exports */

await check("A0 the live-config open detector itself records a read", async () => {
  // The guard at the end is only worth as much as the detector behind it: prove
  // here that a child which reads the watched file is recorded, and that an
  // unrelated read is not, then clear the marker so the real run starts clean.
  const watched = path.join(box("probe"), "watched.json");
  const other = path.join(path.dirname(watched), "other.json");
  const mark = path.join(path.dirname(watched), "probe-opened");
  fs.writeFileSync(watched, "{}");
  fs.writeFileSync(other, "{}");
  const readBoth = `import fs from "node:fs";
fs.readFileSync(${JSON.stringify(watched)}, "utf8");
fs.readFileSync(${JSON.stringify(other)}, "utf8");
fs.readFileSync(${JSON.stringify(watched)}, "utf8");`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", readBoth], {
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=${pathToFileURL(SPIKE).href}`.trim(),
      FLASH_GUARD_CONFIG: watched,
      FLASH_GUARD_SPIKE: mark,
    },
    windowsHide: true,
    stdio: "ignore",
  });
  await new Promise((resolve) => child.on("close", resolve));
  const hits = fs.readFileSync(mark, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(hits.length, 2, `the detector recorded ${hits.length} reads of the watched file, expected 2`);
  fs.rmSync(mark, { force: true });
  let liveMark = "";
  try { liveMark = fs.readFileSync(SPIKE_MARK, "utf8").trim(); } catch { liveMark = ""; }
  assert.equal(liveMark, "", "the self-test wrote the live marker");
});

await check("B all 12 goal-ask exports exist and are callable, and the routing copies are gone", async () => {
  const mod = await freshAsk();
  const expected = {
    judgeEffort: "function", judgeBudgetMs: "function", safeError: "function",
    messageText: "function", candidates: "function", askDeepSeek: "function", engineBase: "function",
    engineExternalKey: "function", ask: "function",
    probeJudge: "function", answerFromResponse: "function", usageFromResponse: "function",
  };
  const missing = Object.keys(expected).filter((k) => typeof mod[k] !== expected[k]);
  assert.deepEqual(missing, [], `missing or wrong: ${missing.join(", ")}`);
  assert.equal(Object.keys(mod).filter((k) => k in expected).length, 12);
  for (const gone of ["rowUrl", "openCodeRows", "healthyRows", "loadRecentQuotaFailures", "noteQuotaFailure"]) {
    assert.equal(mod[gone], undefined, `${gone} is a second copy of the engine's routing and must not come back`);
  }
});

/* ----------------------------------------------------------------- C: effort */

await check("C judgeEffort takes the levels each model publishes, and refuses the rest", async () => {
  const { judgeEffort: takes } = await freshAsk();
  const judgeEffort = (value, model = "deepseek-v4.1-flash") => takes(value, model);
  assert.equal(judgeEffort("off"), "off");
  assert.equal(judgeEffort("medium", "gemini-4-carbon"), "medium");
  assert.equal(judgeEffort("medium", "museglimmer-30b-uncensored"), "medium");
  assert.throws(() => judgeEffort("max", "gemini-4-carbon"), /low \| medium \| high/);
  assert.throws(() => judgeEffort("high", "nobody-lists-this"), /publishes no effort levels/);
  assert.equal(judgeEffort(" MAX "), "max");
  assert.equal(judgeEffort("High"), "high");
  assert.equal(judgeEffort("low"), "low");
  for (const empty of ["", "   ", null, undefined]) assert.equal(judgeEffort(empty), "");
  for (const bad of ["medium", "xhigh", "garbage", 5, "low high"]) {
    assert.throws(() => judgeEffort(bad), /effort must be one of off \| low \| high \| max/, `accepted ${JSON.stringify(bad)}`);
  }
});

/* --------------------------------------------------------------- D: budget */

await check("D no environment value can produce a timer AbortSignal rejects", async () => {
  const { judgeBudgetMs } = await freshAsk();
  const outers = [undefined, "", "0", "1", "2", "-5", "-1e9", "abc", "NaN", "Infinity", "-Infinity", "1e400", "9e13",
    "2147483647", "2147483648", "3000000000", "120000", "120001", "90000", "120000.5", "118000.9", "2000", "1999", "0.5"];
  const rows = [undefined, "", "0", "-5", "abc", "NaN", "Infinity", "1e400", "9e13", "2147483647", "3000000000", "30000", "30000.5", "1"];
  const table = [];
  const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  try {
    for (const outer of outers) {
      for (const rowEnv of rows) {
        set("FLASH_GOAL_JUDGE_TIMEOUT_MS", outer);
        set("FLASH_GOAL_ROW_TIMEOUT_MS", rowEnv);
        const { budget, row } = judgeBudgetMs();
        const label = `outer=${JSON.stringify(outer)} row=${JSON.stringify(rowEnv)}`;
        // No negative, non-finite, fractional or out-of-range timer may reach a signal.
        assert.ok(Number.isInteger(budget) && budget > 0, `${label}: budget=${budget} is not a positive integer`);
        assert.ok(Number.isInteger(row) && row > 0, `${label}: row=${row} is not a positive integer`);
        assert.ok(budget <= 2147483647 && row <= 2147483647, `${label}: past 2^31-1`);
        assert.ok(row <= budget, `${label}: one row (${row}) may outlive the whole budget (${budget})`);
        assert.doesNotThrow(() => AbortSignal.timeout(budget), `${label}: AbortSignal rejects budget ${budget}`);
        assert.doesNotThrow(() => AbortSignal.timeout(row), `${label}: AbortSignal rejects row ${row}`);
        // The hook kills the judge at FLASH_GOAL_JUDGE_TIMEOUT_MS; the judge's own
        // ceiling must stay under it with margin, so a verdict wins, not a kill.
        // The 2 s floor and the row cap mean a cap under ~3 s cannot keep a real
        // margin; that floor is the documented trade-off, so the margin is
        // asserted only where it can hold.
        const cap = Number(outer);
        if (Number.isFinite(cap) && cap > 3000 && cap <= 2147483647) {
          assert.ok(budget + 2000 <= cap, `${label}: budget ${budget} leaves no margin under the hook's ${cap}`);
        }
        table.push({ outer: String(outer), row: String(rowEnv), budget, row: row });
      }
    }
  } finally {
    set("FLASH_GOAL_JUDGE_TIMEOUT_MS", undefined);
    set("FLASH_GOAL_ROW_TIMEOUT_MS", undefined);
  }
  const worst = Math.max(...table.map((t) => t.budget));
  assert.ok(worst <= 2147483647);
  // The owner's defaults, quoted in the reply.
  delete process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS;
  delete process.env.FLASH_GOAL_ROW_TIMEOUT_MS;
  const d = judgeBudgetMs();
  console.log(`       budget table: ${table.length} combinations, default budget=${d.budget}ms row=${d.row}ms (hook cap 120000ms)`);
});

await check("D the whole judge finishes inside its own budget when the engine hangs", async () => {
  const e = await fakeEngine(({ hold }) => hold());
  servers.push({ close: () => e.close(), closeAllConnections: () => {} });
  const { home } = fakeHome();
  const r = await run(ASK_PATH, ["--deepseek", "--model", "deepseek-v4.1-flash"], {
    home,
    input: "hi",
    env: { ...e.env, FLASH_GOAL_JUDGE_TIMEOUT_MS: "3000", FLASH_GOAL_ROW_TIMEOUT_MS: "3000" },
    timeout: 30000,
  });
  await e.close();
  assert.equal(r.status, 2, `a bounded judge must fail, got ${r.status}: ${r.stderr.slice(0, 200)}`);
  assert.ok(r.ms < 3000, `a hanging engine ran ${r.ms} ms past the 3000 ms budget`);
});

/* ------------------------------------------------- E: redaction, end to end */

const SECRETS = {
  "an sk- key": `sk-OPENCODE${"0123456789".repeat(4)}`,
  "a hyphenated sk-ant- key": `sk-ant-oat01-${"abcdefghijklmnop".repeat(2)}`,
  "a 51-character opencode key": "sk-opencode-go-9f2c1e7a4b8d0c3e5f6a7b8c9d0e1f2a3b4c",
};
const WRAPS = {
  "a line break every 18": (k) => k.match(/.{1,18}/g).join("\n"),
  "a line break every 4": (k) => k.match(/.{1,4}/g).join("\n"),
  "a space every 5": (k) => k.match(/.{1,5}/g).join(" "),
  "CRLF every 24": (k) => k.match(/.{1,24}/g).join("\r\n"),
  "a zero-width space every 6": (k) => k.match(/.{1,6}/g).join("\u200b"),
  "a word joiner every 7": (k) => k.match(/.{1,7}/g).join("\u2060"),
  "a trailing newline": (k) => `${k}\n`,
  "a CR in the middle": (k) => `${k.slice(0, 12)}\r${k.slice(12)}`,
  "inside a JSON body": (k) => JSON.stringify({ model: "m", api_key: k, headers: { authorization: `Bearer ${k}` } }),
  "in a URL query": (k) => `https://api.example/v1/chat?key=${k}&stream=1`,
  "percent-encoded": (k) => encodeURIComponent(k),
  "base64": (k) => Buffer.from(k).toString("base64"),
};

for (const [keyName, key] of Object.entries(SECRETS)) {
  for (const [wrapName, wrap] of Object.entries(WRAPS)) {
    await check(`E ${keyName} echoed back with ${wrapName} never reaches output or the goal record`, async () => {
      const quoted = wrap(key);
      // The engine itself redacts provider keys (handlers.rs redact_row_keys,
      // Rust-tested); this proves the judge's own last line of defence: an
      // error carrying a key-shaped secret, wrapped, never reaches output.
      const e = await fakeEngine(({ res }) => refused(res, `OpenAI Chat 401: Incorrect API key provided: ${quoted}`), { external: { enabled: true, api_key: key } });
      const { home } = fakeHome();
      const r = await run(ASK_PATH, ["--deepseek", "--model", "deepseek-v4.1-flash"], { home, input: "hi", env: e.env });
      await e.close();
      const out = `${r.stdout}${r.stderr}`;
      const forms = { plain: key, bearer: `Bearer ${key}`, encoded: encodeURIComponent(key), base64: Buffer.from(key).toString("base64") };
      for (const [formName, form] of Object.entries(forms)) {
        if (form.length < 8) continue;
        assert.ok(!out.includes(form), `the ${formName} form of the ${keyName} reached output`);
        if (form.length >= 12) {
          const frag = longestFragment(out, form);
          assert.ok(frag < 8, `${frag} characters of the ${formName} form survived: ${JSON.stringify(out.slice(-160))}`);
        }
      }
      assert.equal(r.status, 2, `the judge must fail, got ${r.status}`);
      fs.rmSync(home, { recursive: true, force: true });
    });
  }
}

await check("E a wrapped key never reaches the goal record or the event log", async () => {
  const root = box("leak");
  const { home } = fakeHome();
  const goals = path.join(root, "state", "goals");
  fs.mkdirSync(goals, { recursive: true });
  const chat = "round3-leak-chat";
  const key = SECRETS["an sk- key"];
  const wrapped = key.match(/.{1,18}/g).join("\n");
  const e = await fakeEngine(({ res }) => refused(res, `OpenAI Chat 401: Incorrect API key provided: ${wrapped}`), { external: { enabled: true, api_key: key } });
  fs.writeFileSync(path.join(root, "state", "goal-judge.json"), JSON.stringify({ judge: "deepseek", model: "deepseek-v4.1-flash", effort: "high" }) + "\n");
  fs.writeFileSync(path.join(goals, `${chat}.json`), JSON.stringify({
    conversationId: chat, condition: "the tests pass", objective: "make the tests pass", status: "active",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), loopCount: 0,
    boundConversationId: chat, failedEvals: 0, turnsEvaluated: 0,
  }, null, 2) + "\n");
  const payload = JSON.stringify({
    conversation_id: chat, status: "success", generation_id: "gen-round3-leak", loop_count: 0,
    workspace_roots: [root],
  });
  const hook = await run(HOOK_ENTRY, [], { home, env: { ...e.env, FLASH_GOAL_DIR: goals }, input: payload });
  await e.close();
  const leaked = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      const text = fs.readFileSync(full, "utf8");
      const frag = longestFragment(text, key);
      const forms = [key, encodeURIComponent(key), Buffer.from(key).toString("base64")].filter((f) => text.includes(f));
      if (frag >= 8 || forms.length) leaked.push(`${path.relative(root, full)}: ${frag} chars/${forms.length} forms`);
    }
  };
  walk(root);
  walk(home);
  const record = JSON.parse(fs.readFileSync(path.join(goals, `${chat}.json`), "utf8"));
  assert.match(String(record.lastReason || ""), /evaluation failed/, `the hook did not record the judge failure: ${hook.stderr.slice(0, 200)}`);
  assert.deepEqual(leaked, [], `a key fragment reached: ${leaked.join(", ")}`);
});

await check("E safeError prefers the error's own message over a bare cause code, and caps length", async () => {
  const { safeError } = await freshAsk();
  const withCause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { cause: { code: "ECONNREFUSED" } });
  assert.equal(safeError(withCause), "ECONNREFUSED");
  const long = safeError(new Error("x".repeat(2000)));
  assert.ok(long.length <= 300, `safeError returned ${long.length} characters`);
  assert.equal(safeError(null), "unknown error");
  // A short value (<8 chars) is not a credential and may pass through.
  assert.equal(safeError(new Error("key abc"), ["abc"]), "key abc");
  // The result is one line: every run of whitespace is collapsed.
  assert.equal(safeError(new Error("a\n\n\tb")), "a b");
});

/* --------------------------------------- G0: engineExternalKey / engineBase */

await check("G0 engineBase follows the port the engine recorded, and FLASH_GOAL_DS_PORT overrides it", async () => {
  const { engineBase } = await freshAsk();
  const { DatabaseSync } = await import("node:sqlite");
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "g0-port-"));
  const dbFile = path.join(dbDir, "cursor-byok.db");
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE service_settings (setting_key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER)");
  // 2026-12-19: the engine fell back to :60576 and wrote it here; the judge
  // kept calling :55613 and paused the goal.
  db.prepare("INSERT INTO service_settings VALUES ('network_ports', ?, 0)").run(JSON.stringify({ proxy_port: 60579, service_port: 60576 }));
  db.close();
  const saved = { db: process.env.FLASH_DB, port: process.env.FLASH_GOAL_DS_PORT, svc: process.env.FLASH_SERVICE_PORT };
  delete process.env.FLASH_GOAL_DS_PORT;
  delete process.env.FLASH_SERVICE_PORT;
  process.env.FLASH_DB = dbFile;
  try {
    assert.equal(await engineBase(), "http://127.0.0.1:60576", "the recorded port must win over the old default");
    process.env.FLASH_GOAL_DS_PORT = "4321";
    assert.equal(await engineBase(), "http://127.0.0.1:4321");
    delete process.env.FLASH_GOAL_DS_PORT;
    process.env.FLASH_DB = path.join(dbDir, "missing.db");
    assert.equal(await engineBase(), "http://127.0.0.1:56374", "an unreadable store falls back to the port a new engine binds");
  } finally {
    for (const [k, v] of [["FLASH_DB", saved.db], ["FLASH_GOAL_DS_PORT", saved.port], ["FLASH_SERVICE_PORT", saved.svc]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

await check("G0 engineExternalKey returns the key only when the external API is on", async () => {
  const { engineExternalKey } = await freshAsk();
  const on = await stub(({ res }) => res.end(JSON.stringify({ enabled: true, api_key: "engine-key-0123456789" })));
  process.env.FLASH_GOAL_DS_PORT = String(on.port);
  try { assert.equal(await engineExternalKey(), "engine-key-0123456789"); }
  finally { delete process.env.FLASH_GOAL_DS_PORT; }
  await on.close();
  for (const [name, body] of [
    ["the switch is off", { enabled: false, api_key: "engine-key-0123456789" }],
    ["there is no key", { enabled: true }],
    ["the key is not a string", { enabled: true, api_key: 42 }],
    ["the body is empty", {}],
  ]) {
    const s = await stub(({ res }) => res.end(JSON.stringify(body)));
    process.env.FLASH_GOAL_DS_PORT = String(s.port);
    try { assert.equal(await engineExternalKey(), "", `${name}: a key was returned`); }
    finally { delete process.env.FLASH_GOAL_DS_PORT; }
    await s.close();
  }
  const bad = await stub(({ res }) => { res.writeHead(503); res.end("down"); });
  process.env.FLASH_GOAL_DS_PORT = String(bad.port);
  try { assert.equal(await engineExternalKey(), "", "a 503 returned a key"); }
  finally { delete process.env.FLASH_GOAL_DS_PORT; }
  await bad.close();
  process.env.FLASH_GOAL_DS_PORT = String(GUARD_PORT);
  try { assert.equal(await engineExternalKey(), "", "an unreachable control route returned a key"); }
  finally { delete process.env.FLASH_GOAL_DS_PORT; }
});

/* ------------------------------------------ G: response parsers */
await check("G answerFromResponse reads blocks, SSE deltas, starts and a plain string", async () => {
  const { answerFromResponse } = await freshAsk();
  assert.equal(answerFromResponse(JSON.stringify({ content: [{ type: "text", text: '{"met":true}' }] })), '{"met":true}');
  assert.equal(answerFromResponse(JSON.stringify({ content: "plain answer" })), "plain answer");
  assert.equal(answerFromResponse('data: {"type":"content_block_start","content_block":{"type":"text","text":"ab"}}\n'), "ab");
  assert.equal(answerFromResponse(
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"cd"}}\n\n' +
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ef"}}\n\ndata: [DONE]\n',
  ), "cdef");
  assert.equal(answerFromResponse("\n\n  " + JSON.stringify({ content: [{ type: "text", text: "padded" }] }) + "  \n"), "padded");
  // A malformed body must yield "" (the caller treats that as a failed attempt).
  for (const bad of ["<html>nope</html>", "", "data: {not json}\n", JSON.stringify({ content: null }), JSON.stringify({ choices: [{ message: { content: "x" } }] }), undefined, null]) {
    assert.equal(answerFromResponse(bad), "", `malformed body produced text: ${JSON.stringify(bad)}`);
  }
});

await check("G usageFromResponse sums every usage shape and never returns NaN", async () => {
  const { usageFromResponse } = await freshAsk();
  assert.equal(usageFromResponse('data: {"usage":{"input_tokens":10,"output_tokens":5}}\n'), 15);
  assert.equal(usageFromResponse('data: {"message":{"usage":{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":3,"cache_creation_input_tokens":4}}}\n'), 10);
  assert.equal(usageFromResponse('data: {"usage":{"input_tokens":5}}\ndata: {"usage":{"input_tokens":2,"output_tokens":1}}\n'), 5);
  for (const bad of ["", "garbage", 'data: {not json}\n', JSON.stringify({ usage: { total_tokens: 9 } })]) {
    const value = usageFromResponse(bad);
    assert.ok(Number.isFinite(value) && value >= 0, `${JSON.stringify(bad)} gave ${value}`);
  }
});

await check("G messageText joins blocks, ignores non-text parts and never throws", async () => {
  const { messageText } = await freshAsk();
  assert.equal(messageText("abc"), "abc");
  assert.equal(messageText([{ type: "text", text: "a" }, { type: "tool_use", id: "t" }, "b", { text: "c" }]), "abc");
  for (const bad of [null, undefined, 5, { text: "x" }, [], [null, 3, { text: 7 }]]) {
    assert.equal(typeof messageText(bad), "string", `messageText(${JSON.stringify(bad)}) is not a string`);
  }
});

/* -------------------------------------------------------- H: candidates */

await check("H candidates prefers FLASH_GOAL_API_URL and always keeps both local transports", async () => {
  const { candidates } = await freshAsk();
  delete process.env.FLASH_GOAL_API_URL;
  assert.deepEqual(candidates(), ["http://127.0.0.1:8766/v1/messages", "http://127.0.0.1:8771/v1/messages"]);
  process.env.FLASH_GOAL_API_URL = "http://127.0.0.1:9/custom";
  try {
    const list = candidates();
    assert.equal(list[0], "http://127.0.0.1:9/custom", "the configured URL is not tried first");
    assert.equal(list.length, 3, "both local transports must remain as fallbacks");
    assert.deepEqual(list.slice(1), ["http://127.0.0.1:8766/v1/messages", "http://127.0.0.1:8771/v1/messages"]);
  } finally { delete process.env.FLASH_GOAL_API_URL; }
});

/* ------------------------------------------------------------- I: Claude ask */

await check("I a hanging first Claude target does not starve the second", async () => {
  const held = [];
  const s = await stub(({ req, res }) => {
    if (req.url.startsWith("/hang")) { held.push(res); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"met\\":true}"}}\n\n');
  });
  const { ask } = await freshAsk();
  process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS = "3000";
  let result;
  try {
    result = await Promise.race([
      ask({ prompt: "x", targets: [`${s.base}/hang`, `${s.base}/answer`] }),
      new Promise((r) => setTimeout(() => r({ ok: false, error: "the proof's own wall clock expired" }), 12000)),
    ]);
  } finally { delete process.env.FLASH_GOAL_JUDGE_TIMEOUT_MS; }
  for (const res of held) try { res.destroy(); } catch { /* gone */ }
  await s.close();
  assert.ok(!/wall clock/.test(String(result.error)), "the Claude path hung past 12 s on its first target");
  assert.equal(result.ok, true, `the healthy target behind the hang did not answer: ${String(result.error).slice(0, 200)}`);
  assert.match(String(result.url), /\/answer$/, `the wrong target answered: ${result.url}`);
  assert.deepEqual(s.hits, ["/hang", "/answer"], `the stub saw ${JSON.stringify(s.hits)}`);
});

await check("I all targets failing returns one clear error naming each target", async () => {
  const s = await stub(({ req, res }) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `boom on ${req.url}` } }));
  });
  const { ask } = await freshAsk();
  const targets = [`${s.base}/a`, `${s.base}/b`];
  const result = await ask({ prompt: "x", targets });
  await s.close();
  assert.equal(result.ok, false);
  assert.match(result.error, /\/a: HTTP 500/, String(result.error));
  assert.match(result.error, /\/b: HTTP 500/, "the second target's failure is missing");
  assert.match(result.error, /boom on/, "the provider's own sentence is missing");
});

await check("I ask returns tokens from the stream", async () => {
  const s = await stub(({ res }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\ndata: {"type":"message_delta","usage":{"input_tokens":7,"output_tokens":3}}\n');
  });
  const { ask } = await freshAsk();
  const result = await ask({ prompt: "x", targets: [`${s.base}/one`] });
  await s.close();
  assert.equal(result.ok, true, String(result.error));
  assert.equal(result.tokens, 10, `tokens=${result.tokens}`);
});

/* ------------------------------------------- J: DeepSeek through the engine */

await check("J the judge asks the engine once, with the stored effort, and reports the row that answered", async () => {
  const e = await fakeEngine(({ res }) => answered(res, '{"met": true, "reason": "second row"}', { label: "DeepSeek V4.1 Flash 1214", route: "b9211897b00b0c1a" }));
  const { home } = fakeHome();
  const r = await run(ASK_PATH, ["--deepseek", "--model", "deepseek-v4.1-flash", "--effort", "high"], { home, input: "hi", env: e.env });
  await e.close();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(e.asks.length, 1, `the judge must ask the engine exactly once, saw ${e.asks.length}`);
  assert.equal(e.asks[0].body.effort, "high", "the stored effort did not reach the engine");
  assert.equal(e.asks[0].body.model, "deepseek-v4.1-flash");
  assert.match(r.stdout, /second row/);
  assert.match(r.stderr, /goal-ask usage: \{"tokens":7\}/);
});

await check("J an empty answer, a non-JSON body and a 200 with no text are all failures", async () => {
  const replies = [
    (res) => answered(res, "   "),
    (res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>proxy error</html>"); },
    (res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ route: "x" })); },
    (res) => { res.writeHead(500, { "content-type": "text/html" }); res.end("<html>boom</html>"); },
  ];
  for (const [i, reply] of replies.entries()) {
    const e = await fakeEngine(({ res }) => reply(res));
    const { home } = fakeHome();
    const r = await run(ASK_PATH, ["--deepseek", "--model", "deepseek-v4.1-flash"], { home, input: "hi", env: e.env });
    await e.close();
    assert.equal(r.status, 2, `reply ${i} was reported as success`);
    assert.equal(r.stdout, "", "a failure printed something on stdout");
    assert.match(r.stderr, /no OpenCode row answered/, r.stderr.slice(0, 200));
  }
});

await check("J an engine that is down is a clear failure, never a hang", async () => {
  const { home } = fakeHome();
  const r = await run(ASK_PATH, ["--deepseek", "--model", "deepseek-v4.1-flash"], { home, input: "hi", env: { FLASH_GOAL_DS_PORT: String(GUARD_PORT) } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /external API is off/, r.stderr.slice(0, 200));
});

/* ------------------------------------------------------- K: goal-judge CLI */

await check("K goal-judge: show, both providers, model with spaces, effort forms", async () => {
  const root = box("cli");
  const cfg = path.join(root, "goal-judge.json");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1" };
  const cli = (args) => run(JUDGE_PATH, args, { home: root, env });

  let r = await cli(["show"]);
  assert.equal(r.status, 0, r.stderr);
  let shown = JSON.parse(r.stdout);
  assert.equal(shown.judge, "claude", "an absent config must default to claude");
  assert.deepEqual(shown.commands.providers, ["node bridge/goal-judge.mjs deepseek", "node bridge/goal-judge.mjs qwen"]);

  r = await cli(["deepseek"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).judge, "deepseek");
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "high", "deepseek must default to effort high");

  // qwen: the local Qwen4 row, engine-routed like deepseek, its own effort scale.
  r = await cli(["qwen"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).judge, "qwen");
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).model, "qwen4-35b-a3b-uncensored");
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "xhigh", "qwen must default to effort xhigh");
  r = await cli(["effort", "low"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "low");
  r = await cli(["effort", "xhigh"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "xhigh", "qwen's own top level must be accepted");
  r = await cli(["effort", "max"]);
  assert.equal(r.status, 64, "max is a DeepSeek level, not one of Qwen's low/high/xhigh");
  assert.match(r.stdout, /effort must be one of: none, low, high, xhigh/);

  r = await cli(["claude"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "", "claude must not keep a reasoning level");

  r = await cli(["model", "vendor", "model", "with", "spaces"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).model, "vendor model with spaces");

  r = await cli(["model"]);
  assert.equal(r.status, 64, "a missing model id must be refused");
  assert.match(r.stdout, /usage: node bridge\/goal-judge\.mjs model <name or id>/);

  r = await cli(["effort", "low"]);
  assert.equal(r.status, 64, "a level must be refused for a model with no published levels");
  assert.match(r.stdout, /publishes no effort levels/);

  await cli(["deepseek"]);
  for (const level of ["low", "HIGH", " max "]) {
    r = await cli(["effort", level]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, level.trim().toLowerCase(), `effort ${level} not stored`);
  }
  for (const bad of ["medium", "xhigh", "garbage", "0"]) {
    const before = fs.readFileSync(cfg, "utf8");
    r = await cli(["effort", bad]);
    assert.equal(r.status, 64, `effort ${bad} was accepted`);
    assert.match(r.stdout, /effort must be one of: off, low, high, max/);
    assert.equal(fs.readFileSync(cfg, "utf8"), before, `effort ${bad} changed the file`);
  }
  r = await cli(["effort"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, "utf8")).effort, "", "a bare 'effort' must clear to the provider default");

  r = await cli(["nonsense"]);
  assert.equal(r.status, 64);
  assert.match(r.stdout, /usage: node bridge\/goal-judge\.mjs/);
});

await check("K goal-judge: a corrupt config is repaired, not remembered as corrupt", async () => {
  const root = box("corrupt");
  const cfg = path.join(root, "goal-judge.json");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1" };
  const cli = (args) => run(JUDGE_PATH, args, { home: root, env });

  fs.writeFileSync(cfg, "{ this is not json");
  let r = await cli(["show"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).corrupted, true, "a corrupt file was not reported");
  assert.equal(JSON.parse(r.stdout).judge, "claude", "a corrupt file must fall back to claude");

  r = await cli(["model", "recovered"]);
  assert.equal(r.status, 0, r.stderr);
  const repaired = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.equal(repaired.model, "recovered");
  assert.equal(repaired.corrupted, undefined, "the view field 'corrupted' was persisted into the config");
  r = await cli(["show"]);
  assert.equal(JSON.parse(r.stdout).corrupted, undefined, "a repaired config still reports itself corrupt");
});

await check("K goal-judge: unknown fields and a rejected effort survive, a view field does not", async () => {
  const root = box("fields");
  const cfg = path.join(root, "goal-judge.json");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1" };
  const cli = (args) => run(JUDGE_PATH, args, { home: root, env });

  fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "m", effort: "low", note: "keep", schema: 9, nested: { a: [1, 2] } }) + "\n");
  await cli(["effort", "max"]);
  let stored = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.equal(stored.note, "keep");
  assert.equal(stored.schema, 9);
  assert.deepEqual(stored.nested, { a: [1, 2] });
  assert.equal(stored.effort, "max");
  assert.match(String(stored.at), /^\d{4}-\d{2}-\d{2}T/, "the save must stamp `at`");

  fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "m", effort: "medium" }) + "\n");
  const r = await cli(["model", "m2"]);
  assert.equal(r.status, 0, r.stderr);
  stored = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.equal(stored.effort, "medium", "an invalid stored effort must be preserved verbatim, not silently emptied");
  const shown = JSON.parse((await cli(["show"])).stdout);
  assert.equal(shown.effort, "", "an invalid effort reached the request path");
  assert.equal(shown.rejectedEffort, "medium");
  assert.equal(stored.rejectedEffort, undefined, "the view field 'rejectedEffort' was persisted");
  assert.match(r.stdout, /ignored effort "medium"/, `the change did not say the stored effort is unusable: ${r.stdout}`);
});

await check("K goal-judge: a read-only config is refused in one sentence and left intact", async () => {
  const root = box("readonly");
  const cfg = path.join(root, "goal-judge.json");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1" };
  const original = JSON.stringify({ judge: "deepseek", model: "m", effort: "low" }) + "\n";
  fs.writeFileSync(cfg, original);
  fs.chmodSync(cfg, 0o444);
  let r;
  try { r = await run(JUDGE_PATH, ["effort", "max"], { home: root, env }); }
  finally { try { fs.chmodSync(cfg, 0o666); } catch { /* gone */ } }
  const litter = fs.readdirSync(root).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(litter, [], `temp files left behind: ${litter.join(", ")}`);
  assert.equal(fs.readFileSync(cfg, "utf8"), original, "the read-only config was changed");
  assert.equal(r.status, 2, `a refused save must exit 2, got ${r.status}`);
  assert.match(r.stderr, /goal-judge: cannot write .*read-only or locked/, `unclear refusal: ${r.stderr.slice(0, 200)}`);
  assert.doesNotMatch(r.stderr, /at renameWithRetry|node:fs:/, "a stack trace was printed instead of a sentence");
});

await check("K goal-judge: concurrent saves stay atomic and leave no temp file", async () => {
  const root = box("atomic");
  const cfg = path.join(root, "goal-judge.json");
  fs.writeFileSync(cfg, JSON.stringify({ judge: "deepseek", model: "m", effort: "low" }) + "\n");
  const env = { FLASH_GOAL_JUDGE_STATE: cfg, FLASH_GOAL_DS_PORT: "1" };
  // A reader that opens the file while writers rename over it: EVERY read must
  // parse. A truncating write would show a half file here.
  //
  // The reader is deliberately gentler than a hot spin: `readFileSync` holds a
  // Windows handle for the whole read, and a tight loop can monopolise DELETE
  // access so that no writer's rename lands inside any sane budget. That is a
  // property of the test being maximally hostile, not of the product - the hook
  // reads once per turn, not thousands of times a second. A realistic cadence
  // still proves atomicity (a half file would be parsed as invalid) without
  // asserting that six saves can win against a 100%-duty-cycle reader.
  const readerSrc = `
import fs from "node:fs";
const [file, n] = process.argv.slice(2);
let bad = 0;
for (let i = 0; i < Number(n); i += 1) {
  try { JSON.parse(fs.readFileSync(file, "utf8")); } catch { bad += 1; }
  await new Promise((r) => setTimeout(r, 3));
}
process.stdout.write(String(bad));
`;
  const readerPath = path.join(root, "read.mjs");
  fs.writeFileSync(readerPath, readerSrc);
  const reader = spawn(process.execPath, [readerPath, cfg, "600"], { stdio: ["ignore", "pipe", "inherit"] });
  // Listened for from the start: slow saves can outlast the reader, and waiting
  // for a close that has already happened never ends.
  const readerClosed = new Promise((r) => reader.on("close", r));
  let readerOut = "";
  reader.stdout.on("data", (c) => { readerOut += c; });
  const levels = ["max", "low", "high", "max", "low", "high"];
  // The contract under a hostile reader is NOT "every save must win the race" - on a
  // machine with real-time antivirus scanning the temp dir (this one), a rename can be
  // held for seconds and no budget can guarantee a win. The contract IS: a save either
  // succeeds, or refuses in one sentence with the change NOT applied - and either way
  // nothing is left behind and no reader ever sees a half-written file.
  let succeeded = 0;
  for (const level of levels) {
    const r = await run(JUDGE_PATH, ["effort", level], { home: root, env });
    if (r.status === 0) {
      assert.match(r.stdout, /judge effort ->/, "a successful save did not report its result");
      succeeded += 1;
      continue;
    }
    // A refusal must be the clear one-sentence form, never a stack trace or a .tmp path.
    assert.match(String(r.stderr), /cannot write .*read-only or locked|is read-only or locked/i, `an unclear failure: ${r.stderr.slice(0, 240)}`);
    assert.doesNotMatch(String(r.stderr), /\.tmp/, "the refusal leaks a temp path the user cannot act on");
  }
  assert.ok(succeeded >= 1, `no save succeeded at all (${levels.length} attempts): the retry never wins`);
  assert.equal(
    JSON.parse(fs.readFileSync(cfg, "utf8")).effort !== undefined,
    true,
    "the config is unreadable after the race",
  );
  await readerClosed;
  await new Promise((r) => setTimeout(r, 100));
  const litter = fs.readdirSync(root).filter((f) => f.endsWith(".tmp"));
  const stored = JSON.parse(fs.readFileSync(cfg, "utf8"));
  assert.deepEqual(litter, [], `temp files left behind: ${litter.join(", ")}`);
  assert.equal(readerOut, "0", `${readerOut} reads saw a half-written config`);
  assert.ok(levels.includes(stored.effort), `the final file holds ${JSON.stringify(stored.effort)}`);
});

/* ----------------------------------------- L: no second copy of the routing */

await check("L goal-ask reads no engine database and keeps no routing state of its own", async () => {
  const src = fs.readFileSync(ASK_PATH, "utf8");
  for (const forbidden of ["node:sqlite", "DatabaseSync", "cursor-byok.db", "model_configs", "goal-quota-memory", "x-opencode-session", "opencode.ai"]) {
    assert.ok(!src.includes(forbidden), `goal-ask still contains ${forbidden}: account routing belongs to the engine`);
  }
});

/* --------------------------------------------------------------- teardown */

for (const server of servers) {
  try { server.closeAllConnections?.(); server.close(); } catch { /* gone */ }
}
for (const dir of BOXES) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a child may hold it */ }
}

await check("A the owner's live judge config is byte-identical and was never opened", async () => {
  const after = fingerprint();
  assert.equal(after[LIVE.config], LIVE_BEFORE[LIVE.config], "the live judge config changed");
  let opened = "";
  try { opened = fs.readFileSync(SPIKE_MARK, "utf8").trim(); } catch { opened = ""; }
  assert.equal(opened, "", `a child opened the owner's live judge config ${opened ? opened.split("\n").length + " time(s)" : ""}`);
});

console.log(`goal judge exports: ${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
