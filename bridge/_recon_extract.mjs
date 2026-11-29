/**
 * Preserve partial findings from stalled Task children.
 *
 * The four recon children stopped writing while their Pi turn was waiting on a
 * provider stream. Their session files are the only record. This script turns
 * each one into a readable section: the slice it was given, the files it read,
 * the tools it ran, and its last reasoning and answer text.
 *
 * Run: node _recon_extract.mjs <session-file> [<session-file> ...]
 * Writes: ..\docs\RECON-2026-10-26.md
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(here, "..", "docs", "RECON-2026-10-26.md");
const files = process.argv.slice(2);
if (!files.length) {
  console.error("usage: node _recon_extract.mjs <session-file> [...]");
  process.exit(2);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part?.type === "text") return part.text || "";
      if (part?.type === "thinking") return part.thinking || "";
      return "";
    })
    .join("");
}

function clip(value, limit) {
  const text = String(value || "").replace(/\r/g, "").trim();
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… [cut at ${limit} chars]`;
}

const sections = [];
for (const file of files) {
  const raw = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const events = [];
  for (const line of raw) {
    try {
      events.push(JSON.parse(line));
    } catch {
      // a torn final line is not a record
    }
  }
  const messages = events
    .filter((event) => event.type === "message")
    .map((event) => event.message)
    .filter(Boolean);
  const firstUser = messages.find((message) => message.role === "user");
  const firstUserText = textOf(firstUser?.content);
  const slice =
    firstUserText.match(/Slice:\s*([^\n]+)/i)?.[1]?.trim() ||
    firstUserText.split("\n").find((line) => line.trim())?.slice(0, 120) ||
    "(slice not found)";
  const toolCalls = [];
  const readPaths = new Set();
  let lastThinking = "";
  let lastAssistantText = "";
  let lastTool = "";
  let lastTimestamp = "";
  for (const message of messages) {
    const at = message.timestamp || "";
    if (at) lastTimestamp = at;
    if (message.role === "assistant") {
      for (const part of message.content || []) {
        if (part.type === "thinking" && part.thinking) lastThinking = part.thinking;
        if (part.type === "text" && part.text) lastAssistantText = part.text;
        if (part.type === "toolCall") {
          toolCalls.push(part.name);
          lastTool = part.name;
          const target = part.arguments?.file_path || part.arguments?.path;
          if (target) readPaths.add(String(target));
        }
      }
    }
  }
  const findings = lastThinking
    .split(/\n/)
    .filter((line) =>
      /(defect|mismatch|bug|should not|never|race|stale|leak|wrong|breaks|mismatched)/i.test(line),
    )
    .slice(-8)
    .join("\n");

  sections.push(
    [
      `## ${path.basename(file)}`,
      "",
      `- **Slice:** ${slice}`,
      `- **Messages:** ${messages.length}; tool calls: ${toolCalls.length} (${[...new Set(toolCalls)].join(", ") || "none"})`,
      `- **Files named in tool calls:** ${[...readPaths].slice(0, 18).join(", ") || "none"}`,
      `- **Last event:** ${lastTimestamp || "unknown"}; last tool: ${lastTool || "none"}`,
      "",
      "### Last reasoning",
      "",
      "```text",
      clip(lastThinking, 1600),
      "```",
      "",
      "### Last answer text",
      "",
      "```text",
      clip(lastAssistantText, 1200) || "(none — the child never emitted final text)",
      "```",
      "",
      "### Defect-shaped lines from the last reasoning",
      "",
      "```text",
      clip(findings, 1200) || "(none)",
      "```",
      "",
    ].join("\n"),
  );
}

const header = [
  "# Recon returns, 2026-10-26",
  "",
  "Four Pi Flash Max children were started at 16:30 for the third-pass recon and stalled",
  "mid-turn when their provider stream stopped producing events. These are the partial",
  "returns recovered from their session files before the turns were stopped. They are",
  "leads, not proofs: nothing here has been checked by the director yet.",
  "",
].join("\n");

writeFileSync(output, `${header}${sections.join("\n")}`, "utf8");
console.log(`wrote ${output} (${sections.length} sessions)`);
