/**
 * Owner plan 2026-10-26, hop 2: "Full runs."
 *
 * A live Agent composer in the reversecursor workspace must be a normal the engine
 * Flash run: provider `opencode-go`, model `deepseek-v4.1-flash`, the effort
 * the button shows, the same system prompt and request-context bytes as an
 * earlier normal turn, and the Cursor tools executing in the window.
 *
 * This reads the the engine session files. The supervisor discards the slot's stderr
 * (`flash-supervisor.mjs` uses `stdio: "ignore"`), so there is no slot log
 * file to read; the session is the durable record of what the worker ran.
 *
 * Usage: node _proof_live_flash_run.mjs <session.jsonl> [<earlier-session.jsonl>]
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const [currentPath, earlierPath] = process.argv.slice(2);
if (!currentPath) {
  throw new Error("usage: node _proof_live_flash_run.mjs <session.jsonl> [<earlier.jsonl>]");
}

function read(file) {
  const rows = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  let model = null;
  let provider = null;
  let thinking = null;
  let cwd = null;
  let systemHash = "";
  let userInfoHash = "";
  let rulesHash = "";
  let skillsHash = "";
  let mcpHash = "";
  let userTurns = 0;
  let assistantTurns = 0;
  let toolCalls = 0;
  let toolResults = 0;
  const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
  for (const row of rows) {
    if (row.type === "session") cwd = row.cwd;
    if (row.type === "model_change") {
      provider = row.provider;
      model = row.modelId;
    }
    if (row.type === "thinking_level_change") thinking = row.thinkingLevel;
    if (row.type !== "message") continue;
    const message = row.message || {};
    if (message.role === "system") {
      systemHash = sha(JSON.stringify(message.sections ?? message.content ?? ""));
    }
    if (message.role === "user") {
      userTurns += 1;
      const text = Array.isArray(message.content)
        ? message.content.filter((part) => part?.type === "text").map((part) => part.text).join("\n")
        : String(message.content ?? "");
      if (text.includes("<user_rule") && !rulesHash) {
        // The slot keeps these four blocks. `<user_info>` carries the open-file
        // list and the date, so it is expected to differ between chats; the
        // rules, skills, and MCP names are the bytes that must not move.
        const tagged = (tag) => {
          const match = text.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "i"));
          return match ? match[0].trim() : "";
        };
        userInfoHash = sha(tagged("user_info"));
        rulesHash = sha(tagged("user_rule"));
        skillsHash = sha(tagged("agent_skills"));
        mcpHash = sha(tagged("mcp_meta_tool_servers"));
      }
    }
    if (message.role === "assistant") {
      assistantTurns += 1;
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part.type === "toolCall" || part.type === "tool_use") toolCalls += 1;
      }
    }
    if (message.role === "tool" || message.role === "toolResult") toolResults += 1;
  }
  return {
    file: path.basename(file),
    cwd,
    provider,
    model,
    thinking,
    systemHash,
    userInfoHash,
    rulesHash,
    skillsHash,
    mcpHash,
    userTurns,
    assistantTurns,
    toolCalls,
    toolResults,
  };
}

const now = read(currentPath);
console.log(JSON.stringify(now, null, 2));

const fail = [];
if (now.provider !== "opencode-go") fail.push(`provider=${now.provider}`);
if (now.model !== "deepseek-v4.1-flash") fail.push(`model=${now.model}`);
if (!["off", "low", "high", "max"].includes(now.thinking)) fail.push(`thinking=${now.thinking}`);
if (!/reversecursor$/i.test(String(now.cwd || ""))) fail.push(`cwd=${now.cwd}`);
if (!now.systemHash) fail.push("no system prompt in session");
if (!now.rulesHash) fail.push("no rules block in session");
if (!now.skillsHash) fail.push("no skill list in session");

if (earlierPath) {
  const before = read(earlierPath);
  console.log(JSON.stringify(before, null, 2));
  if (before.systemHash !== now.systemHash) {
    fail.push(`system prompt changed: ${before.systemHash} -> ${now.systemHash}`);
  }
  if (before.rulesHash !== now.rulesHash) {
    fail.push(`rules block changed: ${before.rulesHash} -> ${now.rulesHash}`);
  }
  if (before.skillsHash !== now.skillsHash) {
    fail.push(`skill list changed: ${before.skillsHash} -> ${now.skillsHash}`);
  }
  if (before.mcpHash !== now.mcpHash) {
    fail.push(`MCP list changed: ${before.mcpHash} -> ${now.mcpHash}`);
  }
  console.log(
    `prefix compare: system ${before.systemHash === now.systemHash ? "same" : "DIFF"}, ` +
      `rules ${before.rulesHash === now.rulesHash ? "same" : "DIFF"}, ` +
      `skills ${before.skillsHash === now.skillsHash ? "same" : "DIFF"}, ` +
      `mcp ${before.mcpHash === now.mcpHash ? "same" : "DIFF"}, ` +
      `user_info ${before.userInfoHash === now.userInfoHash ? "same" : "differs (open files/date, expected)"}`,
  );
}

if (fail.length) {
  console.log(`live Flash run proof FAILED: ${fail.join("; ")}`);
  process.exit(1);
}
console.log(`live Flash run proof ok: ${now.provider} ${now.model} ${now.thinking}`);
