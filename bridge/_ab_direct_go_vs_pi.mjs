// A/B the live Pi route against the native cursor-byok route.
//
// Pi is spawned with FLASH_TOOL_ALLOWLIST, the exact 21-tool surface production
// gives it, through bridge/pi-cursor-bridge.ts. A per-run local bridge server
// stands in for Cursor and returns the same raw results Cursor would, so the
// bridge's own read/edit/shell handling is exercised. The native arm uses
// cursor-byok's agent prompt and the tools in prompt/cursor/modes/agent.json,
// with the model-facing names Cursor actually exposes (Shell, Read, StrReplace,
// ...).
//
// The earlier four-tool version skipped almost all of that surface. Keep both
// tool counts in the result: a route that wins by hiding tools is not the same
// route.
//
// This spends real Go quota. @proof-kind live

import { spawnSync } from "node:child_process";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { capToolText, compactToolText } from "./tool-result-compact.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.dirname(here);
const bridgeExtension = path.join(here, "pi-cursor-bridge.ts");
const rulesFile = path.join(here, "pi-stable-rules.md");
const model = "deepseek-v4.1-flash";
const goBase = "https://opencode.ai/inference/go/openai/v1";
const authFile = process.env.FLASH_OAUTH_AUTH || path.join(process.env.USERPROFILE || "", ".pi", "agent", "auth.json");
const cursorPromptRoot = path.join(project, "cursor-byok", "server", "prompt", "cursor");
const cursorPromptFile = path.join(cursorPromptRoot, "agent", "prompt.md");
const cursorToolsFile = path.join(cursorPromptRoot, "tools.json");
const cursorAgentFile = path.join(cursorPromptRoot, "modes", "agent.json");

const piDistCandidates = [
  path.join(project, "node_modules", "@earendil-works", "pi-coding-agent", "dist"),
  path.join(process.env.APPDATA || "", "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist"),
];
const piDist = piDistCandidates.find((dir) => existsSync(path.join(dir, "index.js")));
if (!piDist) throw new Error("pi-coding-agent dist not found");
const { RpcClient } = await import(pathToFileURL(path.join(piDist, "index.js")).href);
const { FLASH_TOOL_ALLOWLIST } = await import(pathToFileURL(path.join(here, "agent-profile.mjs")).href);

const runs = Number(process.env.AB_RUNS || 3);
const root = mkdtempSync(path.join(tmpdir(), "ab-direct-go-vs-pi-"));
const keep = process.env.KEEP_AB === "1";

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

// The direct arm is the actual native surface: same prompt and the same agent
// tool list cursor-byok gives Cursor. GenerateImage is removed by the compiler
// unless the model advertises image support, so it is not in this arm either.
const agentNames = readJson(cursorAgentFile).tools;
const nativeByName = new Map(
  readJson(cursorToolsFile).tools.map((tool) => [tool.function.name, tool]),
);
const nativeTools = agentNames
  .filter((name) => name !== "GenerateImage")
  .map((name) => {
    const tool = nativeByName.get(name);
    if (!tool) throw new Error(`cursor-byok agent manifest names a missing tool: ${name}`);
    return tool;
  });
const nativePrompt = `${readFileSync(cursorPromptFile, "utf8")
  .replaceAll("{{FAKE_MODEL_NAME}}", model)
  .replaceAll("{{MODEL_NAME}}", model)}\n\n${stableRules}`;

function makeFixture() {
  const dir = mkdtempSync(path.join(root, "fixture-"));
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "ab-fixture",
    private: true,
    type: "commonjs",
    scripts: { test: "node test.js" },
  }, null, 2));
  writeFileSync(path.join(dir, "src", "cart.js"), `function total(items) {
  let sum = 0;
  for (let i = 0; i < items.length; i++) {
    sum += items[i].price * items[i].quantity;
  }
  return sum.toFixed(2);
}

function applyDiscount(amount, percent) {
  return amount - amount * percent;
}

module.exports = { total, applyDiscount };
`);
  writeFileSync(path.join(dir, "test.js"), `const assert = require("assert");
const { total, applyDiscount } = require("./src/cart");
assert.strictEqual(total([{ price: 2.5, quantity: 2 }]), 5);
assert.strictEqual(total([{ price: 1, quantity: 3 }]), 3);
assert.strictEqual(applyDiscount(100, 20), 80);
console.log("PASS");
`);
  return dir;
}

const task = `Work in this repository. There are two bugs:
1. total() returns a string, which breaks callers that do arithmetic.
2. applyDiscount(amount, percent) is supposed to take a percent such as 20, not a fraction such as 0.2, so applyDiscount(100, 20) should be 80 but currently returns 80 only when passed 0.2.
Fix both in src/cart.js. Run the test suite with node test.js. Do not change the assertions in test.js. When the test passes, reply exactly PASS.`;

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
  const glob = String(args.glob_pattern || "").replace(/^\*\*\//, "");
  const base = args.target_directory ? safeResolve(dir, args.target_directory) : dir;
  const suffix = glob.replace(/^\*+/, "").replace(/^\//, "");
  const files = walk(base).filter((file) => file.replace(/\\/g, "/").endsWith(suffix));
  return files.length ? files.join("\n") : "No files found";
}

/**
 * Stand-in for Cursor's tool executor. It returns what Cursor returns: raw
 * file text for Read (the bridge adds the line-number envelope), and plain
 * command output for Shell. The real bridge code runs on top of it.
 */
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

function directNativeTool(dir, name, args) {
  switch (name) {
    case "Shell":
      return shell(dir, String(args.command || ""));
    case "Read": {
      const file = safeResolve(dir, args.path);
      const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n").split("\n");
      let start = Number.isInteger(args.offset) ? args.offset : 1;
      if (start < 0) start = Math.max(1, text.length + start + 1);
      const limit = Number.isInteger(args.limit) ? Math.max(0, args.limit) : text.length;
      const selected = text.slice(start - 1, start - 1 + limit).map((line, i) => `${start + i}: ${line}`).join("\n");
      return `<path>${file}</path>\n<type>file</type>\n<content>\n${selected}\n</content>`;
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
      return `Edited ${file}`;
    }
    case "Grep":
      return grepText(dir, args);
    case "Glob":
      return globText(dir, args);
    case "Delete":
      rmSync(safeResolve(dir, args.path), { force: true });
      return `Deleted ${args.path}`;
    case "TodoWrite":
    case "UpdateCurrentStep":
    case "ReadLints":
    case "AskQuestion":
    case "Task":
    case "CreatePlan":
    case "SwitchMode":
      return "Acknowledged.";
    case "GetMcpTools":
      return "No MCP servers are configured in this fixture.";
    case "CallMcpTool":
      return "MCP is not available in this fixture.";
    default:
      return `Tool ${name} is not available in this fixture.`;
  }
}

async function openaiCall(messages, tools) {
  const body = {
    model,
    messages,
    tools,
    tool_choice: "auto",
    max_tokens: 8192,
    stream: false,
    reasoning_effort: "high",
    thinking: { type: "enabled" },
  };
  const response = await fetch(`${goBase}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
      "x-opencode-session": "ab-native-direct",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Go HTTP ${response.status}: ${text.slice(0, 500)}`);
  const json = JSON.parse(text);
  const message = json.choices?.[0]?.message;
  if (!message) throw new Error(`no message in Go response: ${text.slice(0, 500)}`);
  return { message, usage: json.usage || {} };
}

async function directRun(id) {
  const dir = makeFixture();
  const started = Date.now();
  const transcript = [];
  let calls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  try {
    for (let step = 0; step < 16; step++) {
      const { message, usage } = await openaiCall([
        { role: "system", content: nativePrompt },
        { role: "user", content: task },
        ...transcript,
      ], nativeTools);
      promptTokens += usage.prompt_tokens || 0;
      completionTokens += usage.completion_tokens || 0;
      transcript.push(message);
      const toolCalls = message.tool_calls || [];
      if (!toolCalls.length) {
        const text = String(message.content || "").trim();
        const pass = spawnSync("node", ["test.js"], { cwd: dir, encoding: "utf8", timeout: 60_000 }).status === 0;
        return {
          arm: "direct-native",
          id,
          toolCount: nativeTools.length,
          calls,
          steps: step + 1,
          promptTokens,
          completionTokens,
          seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
          pass,
          final: text.slice(0, 160),
          dir,
        };
      }
      for (const call of toolCalls) {
        calls++;
        let args = {};
        try {
          args = JSON.parse(call.function?.arguments || "{}");
        } catch (error) {
          transcript.push({
            role: "tool",
            tool_call_id: call.id,
            content: `Invalid JSON arguments: ${error.message}`,
          });
          continue;
        }
        let result;
        try {
          result = directNativeTool(dir, call.function?.name || "", args);
        } catch (error) {
          result = `Error: ${error.message}`;
        }
        const toolName = call.function?.name || "";
        const shaped = capToolText(compactToolText(String(result), toolName), toolName);
        transcript.push({ role: "tool", tool_call_id: call.id, content: shaped });
      }
    }
    return { arm: "direct-native", id, toolCount: nativeTools.length, calls, promptTokens, completionTokens, seconds: Number(((Date.now() - started) / 1000).toFixed(1)), pass: false, final: "step limit", dir };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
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
      try {
        payload = JSON.parse(body);
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: "invalid bridge body", isError: true }));
        return;
      }
      stats.calls++;
      let content;
      let isError = false;
      try {
        content = cursorTool(dir, String(payload.name || ""), payload.arguments || {});
      } catch (error) {
        content = `Error: ${error.message}`;
        isError = true;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content, isError }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/__bridge__/cursor-tool`,
        stats,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function piRun(id) {
  const dir = makeFixture();
  const agentDir = mkdtempSync(path.join(root, "pi-agent-"));
  const sessions = mkdtempSync(path.join(root, "pi-sessions-"));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "opencode-go",
    defaultModel: model,
    defaultThinkingLevel: "high",
    compaction: { enabled: false },
    retry: { enabled: false, maxRetries: 0 },
  }, null, 2));
  const bridge = await startFakeBridge(dir);
  const started = Date.now();
  const client = new RpcClient({
    cliPath: path.join(piDist, "cli.js"),
    cwd: dir,
    provider: "opencode-go",
    model,
    env: {
      ...process.env,
      OPENCODE_API_KEY: apiKey,
      PI_CODING_AGENT_DIR: agentDir,
      PI_BRIDGE_URL: bridge.url,
      PI_BRIDGE_SESSION: id,
      PI_BRIDGE_COMPOSER: id,
      PI_BRIDGE_MODEL: model,
      PI_BRIDGE_PROVIDER: "opencode-go",
      PI_SESSION_DIR: sessions,
      PI_PIPELINE_LOG: path.join(sessions, "context-pipeline.log"),
    },
    args: [
      "--thinking", "high",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--approve",
      "--tools", FLASH_TOOL_ALLOWLIST.join(","),
      "--extension", bridgeExtension,
      "--session-dir", sessions,
      "--session-id", id,
    ],
  });
  let text = "";
  try {
    await client.start();
    const result = await client.promptAndWait(`${stableRules}\n\n---\n\n${task}`, undefined, 180_000);
    text = String(result?.text || result?.content || "").slice(0, 500);
    const state = await client.getState().catch(() => null);
    const files = readdirSync(sessions).filter((name) => name.endsWith(".jsonl"));
    const latest = files.map((name) => ({ name, mtime: statSync(path.join(sessions, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime)[0];
    const raw = latest ? readFileSync(path.join(sessions, latest.name), "utf8") : "";
    const toolCalls = (raw.match(/"type":\s*"toolCall"/g) || []).length;
    const test = spawnSync("node", ["test.js"], { cwd: dir, encoding: "utf8", timeout: 60_000 }).status === 0;
    return {
      arm: "pi-21-bridge",
      id,
      toolCount: FLASH_TOOL_ALLOWLIST.length,
      calls: bridge.stats.calls,
      toolCalls,
      sessionBytes: raw.length,
      messageCount: state?.messageCount,
      promptTokens: state?.promptTokens,
      seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
      pass: test,
      final: text,
      dir,
    };
  } catch (error) {
    return { arm: "pi-21-bridge", id, toolCount: FLASH_TOOL_ALLOWLIST.length, calls: bridge.stats.calls, pass: false, error: String(error?.stack || error).slice(0, 1200), seconds: Number(((Date.now() - started) / 1000).toFixed(1)), dir };
  } finally {
    try { await client.stop(); } catch { /* already stopped */ }
    await bridge.close();
    if (!keep) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(sessions, { recursive: true, force: true });
    }
  }
}

async function piLongRun() {
  const id = `pi-long-${randomUUID()}`;
  const dir = makeFixture();
  const agentDir = mkdtempSync(path.join(root, "pi-long-agent-"));
  const sessions = mkdtempSync(path.join(root, "pi-long-sessions-"));
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "opencode-go",
    defaultModel: model,
    defaultThinkingLevel: "high",
    compaction: { enabled: true, keepRecentTokens: 10_000, reserveTokens: 980_000 },
    retry: { enabled: false, maxRetries: 0 },
  }, null, 2));
  const bridge = await startFakeBridge(dir);
  const started = Date.now();
  const client = new RpcClient({
    cliPath: path.join(piDist, "cli.js"),
    cwd: dir,
    provider: "opencode-go",
    model,
    env: {
      ...process.env,
      OPENCODE_API_KEY: apiKey,
      PI_CODING_AGENT_DIR: agentDir,
      PI_BRIDGE_URL: bridge.url,
      PI_BRIDGE_SESSION: id,
      PI_BRIDGE_COMPOSER: id,
      PI_BRIDGE_MODEL: model,
      PI_BRIDGE_PROVIDER: "opencode-go",
      PI_SESSION_DIR: sessions,
      PI_PIPELINE_LOG: path.join(sessions, "context-pipeline.log"),
    },
    args: [
      "--thinking", "high",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--approve",
      "--tools", FLASH_TOOL_ALLOWLIST.join(","),
      "--extension", bridgeExtension,
      "--session-dir", sessions,
      "--session-id", id,
    ],
  });
  const markers = [];
  try {
    await client.start();
    const turns = Number(process.env.PI_LONG_TURNS || 6);
    for (let index = 1; index <= turns; index += 1) {
      const marker = `PI-LONG-${index}-${Date.now()}`;
      markers.push(marker);
      const prompt = `${stableRules}\n\n---\n\nUse the bash tool to run exactly this Windows PowerShell command: node -e "console.log('x'.repeat(40000))". Do not use any other tool. After the command returns, reply exactly ${marker}.`;
      const result = await client.promptAndWait(prompt, undefined, 240_000);
      const events = Array.isArray(result) ? result : [result];
      const lastAssistant = [...events].reverse().find((event) => event?.message?.role === "assistant");
      const content = lastAssistant?.message?.content;
      const text = typeof content === "string"
        ? content
        : (Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => part.text).join("") : "");
      console.log(`  pi long result ${index}: ${JSON.stringify(text).slice(0, 200)}`);
      if (!text.includes(marker)) throw new Error(`turn ${index} did not return ${marker}: ${text.slice(0, 300)}`);
      console.log(`  pi long turn ${index}/${turns} pass calls=${bridge.stats.calls}`);
    }
    const files = readdirSync(sessions).filter((name) => name.endsWith(".jsonl"));
    const latest = files.map((name) => ({ name, mtime: statSync(path.join(sessions, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime)[0];
    const raw = latest ? readFileSync(path.join(sessions, latest.name), "utf8") : "";
    const entries = raw.split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const assistant = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant");
    const compaction = entries.filter((entry) => entry.type === "compaction");
    const usage = (entry) => entry.message?.usage || entry.usage || {};
    const sum = (list, field) => list.reduce((total, entry) => total + (Number(usage(entry)[field]) || 0), 0);
    const test = markers.every((marker) => raw.includes(marker)) && compaction.length > 0;
    return {
      arm: "pi-long-21-bridge",
      id,
      toolCount: FLASH_TOOL_ALLOWLIST.length,
      calls: bridge.stats.calls,
      providerCalls: assistant.length + compaction.length,
      assistantMessages: assistant.length,
      compactions: compaction.length,
      promptTokens: sum([...assistant, ...compaction], "input") + sum([...assistant, ...compaction], "cacheRead") + sum([...assistant, ...compaction], "cacheWrite"),
      completionTokens: sum([...assistant, ...compaction], "output"),
      cacheReadTokens: sum([...assistant, ...compaction], "cacheRead"),
      seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
      pass: test,
      sessionBytes: raw.length,
    };
  } finally {
    try { await client.stop(); } catch { /* already stopped */ }
    await bridge.close();
    if (process.env.KEEP_AB !== "1") {
      rmSync(dir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
      rmSync(sessions, { recursive: true, force: true });
    } else {
      console.log(`pi long artifacts: ${dir} ${agentDir} ${sessions}`);
    }
  }
}

async function main() {
  if (process.env.AB_LONG === "1") {
    console.log(`Pi long tools (${FLASH_TOOL_ALLOWLIST.length}): ${FLASH_TOOL_ALLOWLIST.join(", ")}`);
    const result = await piLongRun();
    console.log(`\npi long: ${result.pass ? "pass" : "FAIL"} calls=${result.calls} providerCalls=${result.providerCalls} compactions=${result.compactions} prompt=${result.promptTokens} completion=${result.completionTokens} seconds=${result.seconds}`);
    console.log(JSON.stringify(result, null, 2));
    if (!result.pass) process.exitCode = 1;
    return;
  }
  console.log(`Pi tools (${FLASH_TOOL_ALLOWLIST.length}): ${FLASH_TOOL_ALLOWLIST.join(", ")}`);
  console.log(`Direct native tools (${nativeTools.length}): ${nativeTools.map((t) => t.function.name).join(", ")}`);
  console.log(`Runs per arm: ${runs}`);
  const results = [];
  for (let i = 0; i < runs; i++) {
    const id = `ab-${randomUUID()}`;
    process.stdout.write(`run ${i + 1}/${runs} direct-native ... `);
    try {
      const result = await directRun(`${id}-direct`);
      results.push(result);
      console.log(`${result.pass ? "pass" : "FAIL"} ${result.calls} calls ${result.seconds}s`);
    } catch (error) {
      const result = { arm: "direct-native", id: `${id}-direct`, toolCount: nativeTools.length, calls: 0, pass: false, error: error.message, seconds: 0 };
      results.push(result);
      console.log(`ERROR ${error.message}`);
    }
    process.stdout.write(`run ${i + 1}/${runs} pi-21-bridge ... `);
    try {
      const result = await piRun(`${id}-pi`);
      results.push(result);
      console.log(`${result.pass ? "pass" : "FAIL"} ${result.calls} calls ${result.seconds}s`);
    } catch (error) {
      const result = { arm: "pi-21-bridge", id: `${id}-pi`, toolCount: FLASH_TOOL_ALLOWLIST.length, calls: 0, pass: false, error: error.message, seconds: 0 };
      results.push(result);
      console.log(`ERROR ${error.message}`);
    }
  }
  const report = {
    generatedAt: new Date().toISOString(),
    model,
    runs,
    piTools: FLASH_TOOL_ALLOWLIST,
    nativeTools: nativeTools.map((t) => t.function.name),
    results,
  };
  const outFile = path.join(project, "bridge", `_ab_direct_go_vs_pi_${Date.now()}.json`);
  writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(`\nwrote ${outFile}`);
  for (const arm of ["direct-native", "pi-21-bridge"]) {
    const armResults = results.filter((r) => r.arm === arm);
    const passes = armResults.filter((r) => r.pass).length;
    console.log(`${arm}: ${passes}/${armResults.length} pass, calls=${armResults.map((r) => r.calls).join("/")}`);
  }
  if (results.some((r) => !r.pass)) process.exitCode = 1;
  if (!keep) rmSync(root, { recursive: true, force: true });
}

await main();
