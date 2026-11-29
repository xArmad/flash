// @proof-kind state  (reads the newest live Claude session in pi-sessions; its
// skill list depends on what the owner has installed today, e.g. "stay-on-point")
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { nextCompletion } from "./claude-desktop.mjs";
import { trimLatestUser, trimOlderUser, capResult, latestUserIndex } from "./claude-prompt-trim.mjs";

const dir = join(import.meta.dirname, "pi-sessions");
const f = readdirSync(dir).filter((n) => n.endsWith(".jsonl") && n.includes("--anthropic"))
  .map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t)[0];
const lines = readFileSync(join(dir, f.n), "utf8").split(/\r?\n/).filter(Boolean);

// Pi log -> Anthropic-shaped messages
const messages = [];
for (const line of lines) {
  let o; try { o = JSON.parse(line); } catch { continue; }
  const m = o.message || o;
  if (!m.role) continue;
  const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content || "") }];
  if (m.role === "user") messages.push({ role: "user", content: blocks.filter((b) => b.type === "text") });
  else if (m.role === "assistant") {
    messages.push({
      role: "assistant",
      content: blocks.filter((b) => b.type === "text" || b.type === "toolCall").map((b) =>
        b.type === "toolCall" ? { type: "tool_use", id: b.id, name: b.name, input: b.arguments } : b),
    });
  } else if (m.role === "toolResult") {
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: m.toolCallId || "x", content: blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n") }],
    });
  }
}
console.log("messages", messages.length);

// Old behaviour = join everything untrimmed
const old = messages.map((m) => {
  const blocks = m.content;
  const parts = [];
  for (const b of blocks) {
    if (b.type === "text") parts.push(b.text);
    if (b.type === "tool_use") parts.push(`Called ${b.name} (${b.id}) with ${JSON.stringify(b.input)}`);
    if (b.type === "tool_result") parts.push(`Tool result for ${b.tool_use_id}:\n${b.content}`);
  }
  return parts.join("\n\n");
}).join("\n\n");

const plan = nextCompletion({ model: "claude-opus-5-5", messages, tools: [] }, null, "proof");
console.log("old chars", old.length, "~tokens", Math.round(old.length / 3.5));
console.log("new chars", plan.prompt.length, "~tokens", Math.round(plan.prompt.length / 3.5));
console.log("saved", Math.round((1 - plan.prompt.length / old.length) * 100) + "%");

const failures = [];
const ok = (cond, msg) => { if (!cond) failures.push(msg); };
const lastUser = messages[latestUserIndex(messages)];
const lastText = lastUser.content.map((b) => b.text).join("\n");
const lastQuery = (lastText.match(/<user_query>([\s\S]*?)<\/user_query>/) || [])[1]?.trim();
ok(lastQuery && plan.prompt.includes(lastQuery.slice(0, 80)), "newest order text must survive in full");
ok(plan.prompt.includes("<user_info>"), "newest wrapper keeps user_info");
ok(!/description|Guardrails for running the BDK/.test(trimLatestUser(lastText).split("<agent_skills>")[1]?.split("</agent_skills>")[0] || ""), "skills list has no descriptions");
ok(trimLatestUser(lastText).includes("stay-on-point"), "skill paths still listed");
ok(trimOlderUser("<system_reminder>a</system_reminder><user_query>do x</user_query>") === "<user_query>\ndo x\n</user_query>", "older order keeps only the query");
ok(capResult("a".repeat(100), 200) === "a".repeat(100), "short result untouched");
ok(capResult("a".repeat(5000), 1000).length < 1100, "long result capped");
const nearTool = messages.findLast((m) => m.content.some((b) => b.type === "tool_result"));
ok(plan.prompt.includes("[tool result]"), "tool results still present");
console.log(failures.length ? "FAIL " + failures.join("; ") : "ALL PROOFS PASS");
process.exit(failures.length ? 1 : 0);
