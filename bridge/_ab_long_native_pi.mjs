// A/B the native /byok context/result passes against the real 21-tool Pi route.
//
// Native arms are two isolated cursor-byok processes from the same debug
// binary. The disabled arm sets CURSOR_BYOK_DISABLE_QUALITY_PASSES=1, which
// disables the real context/dedupe and result-shaping code inside direct.rs.
// The Pi arm is the real worker + pi-cursor-bridge.ts + exact production
// allowlist, with a local stand-in for Cursor execution.
//
// All three arms get six user turns, a 24K model context and an 18K
// compaction trigger. Native has no automatic compactor, so this harness
// compacts its transcript with the same deterministic summary at the same
// budget; Pi uses its real compactor at that reserve. This is a route-level
// comparison, not an identical-prompt experiment.
//
// This spends real Go quota. @proof-kind live

import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import http from "node:http";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.dirname(here);
const exe = path.join(project, "cursor-byok", "target", "debug", "cursor-server.exe");
const authFile = process.env.FLASH_OAUTH_AUTH || path.join(process.env.USERPROFILE || "", ".pi", "agent", "auth.json");
const cursorPromptRoot = path.join(project, "cursor-byok", "server", "prompt", "cursor");
const cursorToolsFile = path.join(cursorPromptRoot, "tools.json");
const cursorAgentFile = path.join(cursorPromptRoot, "modes", "agent.json");
const rulesFile = path.join(here, "pi-stable-rules.md");
const bridgeExtension = path.join(here, "pi-cursor-bridge.ts");
const model = "deepseek-v4.1-flash";
const goBase = "https://opencode.ai/inference/go/openai/v1";
const contextWindow = 24_000;
const compactAt = 18_000;
const keepRecent = 6_000;
const maxTurns = 6;
const maxToolSteps = 10;
const root = mkdtempSync(path.join(tmpdir(), "ab-long-native-pi-"));
const keep = process.env.KEEP_AB === "1";

const piDistCandidates = [
  path.join(project, "node_modules", "@earendil-works", "pi-coding-agent", "dist"),
  path.join(process.env.APPDATA || "", "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist"),
];
const piDist = piDistCandidates.find((dir) => existsSync(path.join(dir, "index.js")));
if (!piDist) throw new Error("pi-coding-agent dist not found");
const { RpcClient } = await import(pathToFileURL(path.join(piDist, "index.js")).href);
const { FLASH_TOOL_ALLOWLIST } = await import(pathToFileURL(path.join(here, "agent-profile.mjs")).href);

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function goKey() {
  const auth = readJson(authFile);
  const key = auth?.["opencode-go"]?.key;
  if (!key) throw new Error(`no opencode-go API key in ${authFile}`);
  return key;
}

const apiKey = goKey();
const stableRules = readFileSync(rulesFile, "utf8");

const nativeByName = new Map(readJson(cursorToolsFile).tools.map((tool) => [tool.function.name, tool]));
const nativeTools = readJson(cursorAgentFile).tools
  .filter((name) => name !== "GenerateImage")
  .map((name) => {
    const tool = nativeByName.get(name);
    if (!tool) throw new Error(`agent manifest names a missing tool: ${name}`);
    return tool;
  });

const targetCode = "TARGET-CODE-E7";
const turns = [
  {
    name: "percentOf",
    prompt: `Work in this repository. The first failing assertion in node test.js is percentOf(200, 15). Fix percentOf in src/math.js so it returns the correct percentage amount. Do not change test.js. Run node test.js after the edit; report the next failing assertion, not just PASS.`,
  },
  {
    name: "roundCurrency",
    prompt: `The next failure is roundCurrency(2.345). Make it return a number rounded to two decimals, not a string. Keep the rest of the file working. Run node test.js and report the next failing assertion. Do not edit test.js.`,
  },
  {
    name: "clampAndLargeReport",
    prompt: `Two things this turn. First, fix clamp(12, 0, 10): it must never return a value below min or above max. Second, run node scripts/report.js. It prints a large report; the last line ends with the exact token ${targetCode}. Write only that token to answer.txt, not the whole line and not any other text. Then run node test.js and report the next failing assertion. Do not edit test.js.`,
  },
  {
    name: "slugify",
    prompt: `Add slugify(text) to src/math.js. Lowercase the text, trim it, replace runs of non-alphanumeric characters with one hyphen, and remove leading or trailing hyphens. slugify(" Hello, World! ") must be "hello-world". Run node test.js and report the next failing assertion. Do not edit test.js.`,
  },
  {
    name: "rangeAndRecheck",
    prompt: `Add range(start, end) to src/math.js. It returns an inclusive array from start through end; range(1, 5) must be [1, 2, 3, 4, 5]. Also run node scripts/report.js again and verify answer.txt still contains only the exact ${targetCode}. Run node test.js and report the next failing assertion. Do not edit test.js.`,
  },
  {
    name: "averageAndFinal",
    prompt: `Fix average(values): it must return the arithmetic mean, not the sum. Then run node test.js. All assertions must pass, and answer.txt must contain ${targetCode}. Reply DONE when both are true. Do not edit test.js.`,
  },
];

function makeFixture() {
  const dir = mkdtempSync(path.join(root, "fixture-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "long-ab-fixture",
    private: true,
    type: "commonjs",
    scripts: { test: "node test.js" },
  }, null, 2));
  writeFileSync(path.join(dir, "src", "math.js"), `function percentOf(total, percent) {
  return total * percent;
}

function roundCurrency(value) {
  return value.toFixed(2);
}

function clamp(value, min, max) {
  return Math.min(value, max);
}

function average(values) {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

module.exports = { percentOf, roundCurrency, clamp, average };
`);
  writeFileSync(path.join(dir, "test.js"), `const assert = require("assert");
const { percentOf, roundCurrency, clamp, slugify, range, average } = require("./src/math");
assert.strictEqual(percentOf(200, 15), 30);
assert.strictEqual(roundCurrency(2.345), 2.35);
assert.strictEqual(clamp(12, 0, 10), 10);
assert.strictEqual(slugify(" Hello, World! "), "hello-world");
assert.deepStrictEqual(range(1, 5), [1, 2, 3, 4, 5]);
assert.strictEqual(average([2, 4, 6]), 4);
console.log("PASS");
`);
  writeFileSync(path.join(dir, "scripts", "report.js"), `const rows = [];
for (let index = 0; index < 300; index += 1) {
  rows.push(\`report row \${String(index).padStart(3, "0")} \${'z'.repeat(150)}\`);
}
rows.push("final code: ${targetCode}");
console.log(rows.join("\\n"));
`);
  return dir;
}

function safeResolve(dir, p) {
  if (typeof p !== "string" || !p) throw new Error("path is required");
  const resolved = path.resolve(dir, p);
  const rel = path.relative(dir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`path is outside the fixture: ${p}`);
  return resolved;
}

function shell(dir, command) {
  const result = spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
    cwd: dir,
    timeout: 60_000,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  return (result.stdout || "") + (result.stderr ? `\n[stderr]\n${result.stderr}` : "") + (result.status ? `\n[exit ${result.status}]` : "");
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function grepText(dir, args) {
  const pattern = new RegExp(String(args.pattern || ""), args["-i"] ? "i" : "");
  const base = args.path ? safeResolve(dir, args.path) : dir;
  const files = statSync(base).isDirectory() ? walk(base) : [base];
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    text.split("\n").forEach((line, i) => {
      if (pattern.test(line)) hits.push(`${path.relative(dir, file)}:${i + 1}:${line}`);
    });
  }
  return hits.length ? hits.slice(0, 200).join("\n") : "No matches found";
}

function globText(dir, args) {
  const pattern = String(args.glob_pattern || "").replace(/^\*\*\//, "");
  const base = args.target_directory ? safeResolve(dir, args.target_directory) : dir;
  const suffix = pattern.replace(/^\*+/, "").replace(/^\//, "");
  const files = walk(base).filter((file) => file.replace(/\\/g, "/").endsWith(suffix));
  return files.length ? files.join("\n") : "No files found";
}

function cursorTool(dir, name, args) {
  switch (name) {
    case "Shell":
      return shell(dir, String(args.command || ""));
    case "Read": {
      const file = safeResolve(dir, args.path || args.file_path);
      return readFileSync(file, "utf8");
    }
    case "Write": {
      const file = safeResolve(dir, args.path);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, String(args.contents ?? args.content ?? ""));
      return `Wrote ${file}`;
    }
    case "StrReplace": {
      const file = safeResolve(dir, args.path);
      const oldText = String(args.old_string ?? "");
      const newText = String(args.new_string ?? "");
      if (!oldText) throw new Error("old_string is required");
      const before = readFileSync(file, "utf8");
      const count = before.split(oldText).length - 1;
      if (count === 0) throw new Error("old_string was not found");
      if (count > 1 && !args.replace_all) throw new Error("old_string matched more than once; make it unique or set replace_all");
      writeFileSync(file, args.replace_all ? before.split(oldText).join(newText) : before.replace(oldText, newText));
      return `The file ${file} has been updated.`;
    }
    case "Grep":
      return grepText(dir, args);
    case "Glob":
      return globText(dir, args);
    case "Delete":
      rmSync(safeResolve(dir, args.path), { force: true });
      return `Deleted ${args.path}`;
    case "ReadLints":
      return "No diagnostics.";
    case "TodoWrite":
      return "Todos updated.";
    case "SwitchMode":
      return "Mode set.";
    case "GetMcpTools":
      return "No MCP servers are configured in this fixture.";
    default:
      return `${name} acknowledged.`;
  }
}

// Native Read results are already in Cursor's envelope. The harness must not
// compact or dedupe them; direct.rs owns that in the enabled arm.
function nativeTool(dir, name, args) {
  if (name !== "Read") return cursorTool(dir, name, args);
  const file = safeResolve(dir, args.path || args.file_path);
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
  let start = Number.isInteger(args.offset) ? args.offset : 1;
  if (start < 0) start = Math.max(1, text.length + start + 1);
  const limit = Number.isInteger(args.limit) ? Math.max(0, args.limit) : text.length;
  const selected = text.slice(start - 1, start - 1 + limit).map((line, i) => `${start + i}: ${line}`).join("\n");
  return `<path>${file}</path>\n<type>file</type>\n<content>\n${selected}\n</content>`;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (response.status < 500) return response;
      last = `status ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} did not answer: ${last}`);
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 3000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    try { child.kill("SIGTERM"); } catch { resolve(); }
  });
}

async function createModel(port, key) {
  const body = {
    sort_order: 100,
    display_name: `Long native ${randomUUID().slice(0, 8)}`,
    group_name: "Harness",
    type: "openai",
    base_url: goBase,
    use_full_url: false,
    api_key: key,
    tooltip_data: "parallel native long A/B",
    model_id: model,
    openai_endpoint: "/v1/chat/completions",
    openai_extra_params_enabled: false,
    openai_extra_params: {},
    custom_headers_enabled: false,
    custom_headers: {},
    anthropic_extra_params_enabled: false,
    anthropic_extra_params: {},
    context_window_tokens: contextWindow,
    max_completion_tokens: 8192,
    anthropic_max_tokens: null,
    anthropic_thinking_effort: null,
    thinking_budget_tokens: null,
  };
  const response = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/models`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: [body] }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`model create failed ${response.status}: ${text.slice(0, 500)}`);
  const created = JSON.parse(text);
  const row = Array.isArray(created) ? created[0] : created;
  if (!row?.model_hash) throw new Error(`model response has no hash: ${text.slice(0, 500)}`);
  return row;
}

function startNative(dir, arm) {
  const portP = freePort();
  const db = path.join(dir, "native.sqlite");
  const home = path.join(dir, "home");
  mkdirSync(path.join(home, "AppData", "Roaming"), { recursive: true });
  mkdirSync(path.join(home, "AppData", "Local"), { recursive: true });
  const log = path.join(dir, "native.log");
  writeFileSync(log, "");
  let child;
  const stopped = portP.then(async (port) => {
    const env = {
      ...process.env,
      CURSOR_DATABASE_URL: `sqlite://${db}`,
      CURSOR_LISTEN_ADDR: `127.0.0.1:${port}`,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      RUST_LOG: "cursor_server=info",
      ...(arm === "off" ? { CURSOR_BYOK_DISABLE_QUALITY_PASSES: "1" } : {}),
    };
    child = spawn(exe, [], { cwd: dir, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => { try { writeFileSync(log, chunk, { flag: "a" }); } catch {} });
    child.stderr.on("data", (chunk) => { try { writeFileSync(log, chunk, { flag: "a" }); } catch {} });
    await waitFor(`http://127.0.0.1:${port}/__byok-api__/healthz`, 30000, `native ${arm}`);
    const modelRow = await createModel(port, apiKey);
    const proofKey = `long-${arm}-${randomUUID()}`;
    const settings = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/settings/external-api`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, api_key: proofKey }),
    });
    if (!settings.ok) throw new Error(`external API enable failed ${settings.status}: ${(await settings.text()).slice(0, 300)}`);
    const listed = await (await fetch(`http://127.0.0.1:${port}/byok/v1/models`, {
      headers: { authorization: `Bearer ${proofKey}` },
    })).json();
    const publicId = listed?.data?.find((entry) => entry.id)?.id;
    if (!publicId) throw new Error(`no public model id: ${JSON.stringify(listed).slice(0, 300)}`);
    return { port, modelHash: modelRow.model_hash, publicId, proofKey, log };
  });
  return { portP, ready: stopped, child: () => child, log, stop: () => stopChild(child) };
}

async function nativeRequest(server, messages, signal) {
  const response = await fetch(`http://127.0.0.1:${server.port}/byok/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.proofKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: server.publicId,
      messages,
      tools: nativeTools,
      tool_choice: "auto",
      max_tokens: 8192,
      reasoning_effort: "high",
      thinking: { type: "enabled" },
      stream: false,
    }),
    signal,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`native HTTP ${response.status}: ${text.slice(0, 500)}`);
  const json = JSON.parse(text);
  const message = json.choices?.[0]?.message;
  if (!message) throw new Error(`native response has no message: ${text.slice(0, 500)}`);
  const usage = json.usage || {};
  const details = usage.prompt_tokens_details || {};
  return {
    message,
    prompt: Number(usage.prompt_tokens) || 0,
    completion: Number(usage.completion_tokens) || 0,
    cacheRead: Number(details.cached_tokens ?? usage.cache_read_input_tokens ?? 0) || 0,
  };
}

function estimateTokens(messages) {
  return Math.ceil(JSON.stringify(messages).length / 4);
}

function compactNative(messages, completed) {
  const system = messages.find((message) => message.role === "system");
  const recent = messages.filter((message) => message.role === "user" || (message.role === "assistant" && typeof message.content === "string"));
  const keep = recent.slice(-4);
  const summary = completed.map((entry) => `${entry.name}: ${entry.final || "(no final text)"}`).join("\n");
  return [
    ...(system ? [system] : []),
    { role: "user", content: `<conversation_summary>\n${summary}\n</conversation_summary>\nContinue the same task from the current repository state.` },
    ...keep,
  ];
}

async function runNative(arm) {
  const fixture = makeFixture();
  const setupStart = Date.now();
  const serverHandle = startNative(fixture, arm);
  let server;
  try {
    server = await serverHandle.ready;
    const setupSeconds = Number(((Date.now() - setupStart) / 1000).toFixed(1));
    const messages = [{ role: "system", content: stableRules }];
    const completed = [];
    const turnResults = [];
    let lastPrompt = 0;
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index];
      let compactInfo = null;
      if (lastPrompt > compactAt) {
        const before = estimateTokens(messages);
        messages.splice(0, messages.length, ...compactNative(messages, completed));
        compactInfo = { contextBefore: before, contextAfter: estimateTokens(messages) };
      }
      const started = Date.now();
      messages.push({ role: "user", content: turn.prompt });
      let prompt = 0, completion = 0, cacheRead = 0, toolCalls = 0;
      let final = "";
      let steps = 0;
      try {
        for (; steps < maxToolSteps; steps += 1) {
          const result = await nativeRequest(server, messages, AbortSignal.timeout(240_000));
          prompt += result.prompt;
          completion += result.completion;
          cacheRead += result.cacheRead;
          lastPrompt = result.prompt;
          const message = result.message;
          messages.push(message);
          const calls = message.tool_calls || [];
          if (calls.length === 0) {
            final = String(message.content || "").trim();
            break;
          }
          for (const call of calls) {
            toolCalls += 1;
            let args = {};
            try {
              args = JSON.parse(call.function?.arguments || "{}");
            } catch (error) {
              messages.push({ role: "tool", tool_call_id: call.id, content: `Invalid JSON arguments: ${error.message}` });
              continue;
            }
            let content;
            try {
              content = nativeTool(fixture, call.function?.name || "", args);
            } catch (error) {
              content = `Error: ${error.message}`;
            }
            messages.push({ role: "tool", tool_call_id: call.id, name: call.function?.name, content: String(content) });
          }
        }
        const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
        const test = spawnSync("node", ["test.js"], { cwd: fixture, encoding: "utf8", timeout: 30_000 });
        const answer = existsSync(path.join(fixture, "answer.txt")) ? readFileSync(path.join(fixture, "answer.txt"), "utf8").trim() : "";
        completed.push({ name: turn.name, final });
        turnResults.push({
          turn: index + 1,
          name: turn.name,
          seconds,
          prompt,
          completion,
          cacheRead,
          toolCalls,
          steps: steps + 1,
          compactedBefore: Boolean(compactInfo),
          contextBefore: compactInfo?.contextBefore,
          contextAfter: compactInfo?.contextAfter ?? estimateTokens(messages),
          testPass: test.status === 0,
          answer,
          final: final.slice(0, 160),
        });
      } catch (error) {
        turnResults.push({ turn: index + 1, name: turn.name, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), prompt, completion, cacheRead, toolCalls, error: String(error?.message || error).slice(0, 600) });
        break;
      }
    }
    const test = spawnSync("node", ["test.js"], { cwd: fixture, encoding: "utf8", timeout: 30_000 });
    const answer = existsSync(path.join(fixture, "answer.txt")) ? readFileSync(path.join(fixture, "answer.txt"), "utf8").trim() : "";
    return {
      arm: `native-${arm}`,
      passes: arm === "on",
      toolCount: nativeTools.length,
      setupSeconds,
      turns: turnResults,
      testPass: test.status === 0 && String(test.stdout || "").includes("PASS"),
      answerPass: answer === targetCode,
      answer,
      pass: test.status === 0 && String(test.stdout || "").includes("PASS") && answer === targetCode,
      totals: {
        seconds: Number((turnResults.reduce((sum, row) => sum + (row.seconds || 0), 0)).toFixed(1)),
        prompt: turnResults.reduce((sum, row) => sum + (row.prompt || 0), 0),
        completion: turnResults.reduce((sum, row) => sum + (row.completion || 0), 0),
        cacheRead: turnResults.reduce((sum, row) => sum + (row.cacheRead || 0), 0),
        toolCalls: turnResults.reduce((sum, row) => sum + (row.toolCalls || 0), 0),
        providerCalls: turnResults.reduce((sum, row) => sum + (row.steps || 0), 0),
        compactions: turnResults.filter((row) => row.compactedBefore).length,
      },
      providerCalls: turnResults.reduce((sum, row) => sum + (row.steps || 0), 0),
      compactions: turnResults.filter((row) => row.compactedBefore).length,
      fixture,
    };
  } catch (error) {
    return { arm: `native-${arm}`, passes: arm === "on", setupSeconds: Number(((Date.now() - setupStart) / 1000).toFixed(1)), error: String(error?.stack || error).slice(0, 1000), pass: false, fixture };
  } finally {
    await serverHandle.stop();
    if (!keep) rmSync(fixture, { recursive: true, force: true });
    else console.log(`native ${arm} artifacts: ${fixture} ${serverHandle.log}`);
  }
}

function startFakeBridge(dir) {
  const stats = { calls: 0 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      let payload;
      try { payload = JSON.parse(body); } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: "invalid bridge body", isError: true }));
        return;
      }
      stats.calls += 1;
      let content;
      let isError = false;
      try { content = cursorTool(dir, String(payload.name || ""), payload.arguments || {}); } catch (error) { content = `Error: ${error.message}`; isError = true; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content, isError }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${server.address().port}/__bridge__/cursor-tool`,
      stats,
      close: () => new Promise((done) => server.close(done)),
    }));
  });
}

function sessionEntries(sessions) {
  const files = existsSync(sessions) ? readdirSync(sessions).filter((name) => name.endsWith(".jsonl")) : [];
  const latest = files.map((name) => ({ name, mtime: statSync(path.join(sessions, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime)[0];
  if (!latest) return [];
  return readFileSync(path.join(sessions, latest.name), "utf8")
    .split(/\r?\n/).filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function usageOf(entry) {
  return entry.message?.usage || entry.usage || {};
}

function usageTotals(entries) {
  const assistant = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant");
  const compaction = entries.filter((entry) => entry.type === "compaction");
  const all = [...assistant, ...compaction];
  const sum = (field) => all.reduce((total, entry) => total + (Number(usageOf(entry)[field]) || 0), 0);
  return {
    providerCalls: assistant.length + compaction.length,
    compactions: compaction.length,
    prompt: sum("input") + sum("cacheRead") + sum("cacheWrite"),
    completion: sum("output"),
    cacheRead: sum("cacheRead"),
  };
}

async function runPi() {
  const fixture = makeFixture();
  const agentDir = mkdtempSync(path.join(root, "pi-agent-"));
  const sessions = mkdtempSync(path.join(root, "pi-sessions-"));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "opencode-go",
    defaultModel: model,
    defaultThinkingLevel: "high",
    compaction: { enabled: true, keepRecentTokens: keepRecent, reserveTokens: 1_000_000 - compactAt },
    retry: { enabled: false, maxRetries: 0 },
  }, null, 2));
  const bridge = await startFakeBridge(fixture);
  const setupStart = Date.now();
  const client = new RpcClient({
    cliPath: path.join(piDist, "cli.js"),
    cwd: fixture,
    provider: "opencode-go",
    model,
    env: {
      ...process.env,
      OPENCODE_API_KEY: apiKey,
      PI_CODING_AGENT_DIR: agentDir,
      PI_BRIDGE_URL: bridge.url,
      PI_BRIDGE_SESSION: `long-pi-${randomUUID()}`,
      PI_BRIDGE_COMPOSER: `long-pi-${randomUUID()}`,
      PI_BRIDGE_MODEL: model,
      PI_BRIDGE_PROVIDER: "opencode-go",
      PI_SESSION_DIR: sessions,
      PI_PIPELINE_LOG: path.join(sessions, "context-pipeline.log"),
    },
    args: [
      "--thinking", "high", "--no-mcp", "--no-skills", "--no-context-files",
      "--no-prompt-templates", "--approve", "--tools", FLASH_TOOL_ALLOWLIST.join(","),
      "--extension", bridgeExtension, "--session-dir", sessions, "--session-id", `long-pi-${randomUUID()}`,
    ],
  });
  const turnResults = [];
  try {
    await client.start();
    const setupSeconds = Number(((Date.now() - setupStart) / 1000).toFixed(1));
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index];
      const started = Date.now();
      const beforeCalls = bridge.stats.calls;
      const beforeEntries = sessionEntries(sessions);
      try {
        const prompt = index === 0 ? `${stableRules}\n\n---\n\n${turn.prompt}` : turn.prompt;
        await client.promptAndWait(prompt, undefined, 240_000);
        const entries = sessionEntries(sessions);
        const fresh = entries.slice(beforeEntries.length);
        const usage = usageTotals(fresh);
        const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
        const test = spawnSync("node", ["test.js"], { cwd: fixture, encoding: "utf8", timeout: 30_000 });
        const answer = existsSync(path.join(fixture, "answer.txt")) ? readFileSync(path.join(fixture, "answer.txt"), "utf8").trim() : "";
        turnResults.push({
          turn: index + 1,
          name: turn.name,
          seconds,
          prompt: usage.prompt,
          completion: usage.completion,
          cacheRead: usage.cacheRead,
          providerCalls: usage.providerCalls,
          compactions: usage.compactions,
          toolCalls: bridge.stats.calls - beforeCalls,
          testPass: test.status === 0,
          answer,
        });
      } catch (error) {
        turnResults.push({ turn: index + 1, name: turn.name, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), error: String(error?.message || error).slice(0, 600) });
        break;
      }
    }
    const entries = sessionEntries(sessions);
    const usage = usageTotals(entries);
    const test = spawnSync("node", ["test.js"], { cwd: fixture, encoding: "utf8", timeout: 30_000 });
    const answer = existsSync(path.join(fixture, "answer.txt")) ? readFileSync(path.join(fixture, "answer.txt"), "utf8").trim() : "";
    return {
      arm: "pi-21-bridge",
      passes: true,
      toolCount: FLASH_TOOL_ALLOWLIST.length,
      setupSeconds,
      turns: turnResults,
      providerCalls: usage.providerCalls,
      compactions: usage.compactions,
      testPass: test.status === 0 && String(test.stdout || "").includes("PASS"),
      answerPass: answer === targetCode,
      answer,
      pass: test.status === 0 && String(test.stdout || "").includes("PASS") && answer === targetCode,
      totals: {
        seconds: Number((turnResults.reduce((sum, row) => sum + (row.seconds || 0), 0)).toFixed(1)),
        prompt: turnResults.reduce((sum, row) => sum + (row.prompt || 0), 0),
        completion: turnResults.reduce((sum, row) => sum + (row.completion || 0), 0),
        cacheRead: turnResults.reduce((sum, row) => sum + (row.cacheRead || 0), 0),
        toolCalls: turnResults.reduce((sum, row) => sum + (row.toolCalls || 0), 0),
        providerCalls: usage.providerCalls,
        compactions: usage.compactions,
      },
      fixture,
      sessions,
    };
  } catch (error) {
    return { arm: "pi-21-bridge", toolCount: FLASH_TOOL_ALLOWLIST.length, setupSeconds: Number(((Date.now() - setupStart) / 1000).toFixed(1)), error: String(error?.stack || error).slice(0, 1000), pass: false, fixture, sessions };
  } finally {
    try { await client.stop(); } catch {}
    await bridge.close();
    if (!keep) {
      rmSync(fixture, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(sessions, { recursive: true, force: true });
    } else {
      console.log(`pi artifacts: ${fixture} ${agentDir} ${sessions}`);
    }
  }
}

function printArm(result) {
  console.log(`\n${result.arm}: ${result.pass ? "PASS" : "FAIL"} tools=${result.toolCount} setup=${result.setupSeconds}s`);
  if (result.error) console.log(`  error: ${result.error}`);
  for (const row of result.turns || []) {
    console.log(`  turn ${row.turn} ${row.name}: ${row.seconds || "?"}s prompt=${row.prompt || 0} completion=${row.completion || 0} cache=${row.cacheRead || 0} tools=${row.toolCalls || 0}${row.compactedBefore ? ` compacted ${row.contextBefore}->${row.contextAfter}` : ""}${row.error ? ` ERROR ${row.error}` : ""}`);
  }
  console.log(`  totals: turns=${result.totals?.seconds}s prompt=${result.totals?.prompt} completion=${result.totals?.completion} cache=${result.totals?.cacheRead} tools=${result.totals?.toolCalls} provider=${result.providerCalls ?? "-"} compactions=${result.compactions ?? "-"}`);
}

async function main() {
  console.log(`model=${model} context=${contextWindow} compactAt=${compactAt} keepRecent=${keepRecent} turns=${maxTurns}`);
  console.log(`native tools (${nativeTools.length}): ${nativeTools.map((tool) => tool.function.name).join(",")}`);
  console.log(`pi tools (${FLASH_TOOL_ALLOWLIST.length}): ${FLASH_TOOL_ALLOWLIST.join(",")}`);
  const results = [];
  const only = process.env.AB_ONLY || "";
  if (!only || only === "off") {
    console.log("\nstarting native passes-off ...");
    results.push(await runNative("off"));
    printArm(results.at(-1));
  }
  if (!only || only === "on") {
    console.log("\nstarting native passes-on ...");
    results.push(await runNative("on"));
    printArm(results.at(-1));
  }
  if (!only || only === "pi") {
    console.log("\nstarting Pi 21-tool ...");
    results.push(await runPi());
    printArm(results.at(-1));
  }
  const report = {
    generatedAt: new Date().toISOString(),
    model, contextWindow, compactAt, keepRecent, turns: turns.map((turn) => turn.name),
    results,
  };
  const out = path.join(project, "bridge", `_ab_long_native_pi_${Date.now()}.json`);
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\nreport: ${out}`);
  if (results.some((result) => !result.pass)) process.exitCode = 1;
  if (!keep) rmSync(root, { recursive: true, force: true });
}

await main();