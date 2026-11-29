/**
 * Two turns, one conversation. The second turn must not repeat the stable
 * rules block, the system prompt must not include Pi's manual, thinking
 * stays off, and the second request must reuse cached input.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const session = `prefix-${Date.now()}`;
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "pi-sessions");

async function ask(text) {
  const res = await fetch("http://127.0.0.1:8766/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer pi-slot-local",
      "content-type": "application/json",
      "x-reversecursor-session": session,
    },
    body: JSON.stringify({
      model: "deepseek-v4.1-flash[context=1m,reasoning=off]",
      reasoning_effort: "off",
      stream: true,
      messages: [{ role: "user", content: text }],
    }),
  });
  let answer = "";
  for await (const chunk of res.body) {
    const s = Buffer.from(chunk).toString("utf8");
    for (const line of s.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const data = line.slice(6).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const delta = JSON.parse(data).choices?.[0]?.delta;
        if (delta?.content) answer += delta.content;
      } catch {
        // ignore keepalives
      }
    }
  }
  return answer.trim();
}

await ask("Reply with the single word ALPHA");
await ask("Reply with the single word BETA");

// Session filenames look like `<ISO>_<session>[-<accountHash>].jsonl`. The
// account-hash suffix was added when the slot started disambiguating
// per-account sessions, which broke the old `.endsWith(session.jsonl)`
// filter. Match the session fragment preceded by `_` to pin to the
// right slot entry regardless of trailing hash.
const file = readdirSync(dir)
  .filter((name) => name.includes(`_${session}`) && name.endsWith(".jsonl"))
  .map((name) => path.join(dir, name))[0];
if (!file) {
  console.log(JSON.stringify({ ok: false, error: "session file missing", session }));
  process.exit(2);
}

const users = [];
const assistants = [];
let system = "";
for (const line of readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const row = JSON.parse(line);
  if (row.type !== "message") continue;
  const message = row.message;
  if (message.role === "system") {
    system = JSON.stringify(message.sections || message.content || "");
  }
  if (message.role === "user") {
    const text = (message.content || []).map((part) => part.text || "").join("\n");
    users.push(text);
  }
  if (message.role === "assistant") assistants.push(message);
}

const second = assistants[1];
const report = {
  ok: false,
  session,
  turns: users.length,
  firstHasRules: /<stable_rules>/.test(users[0] || ""),
  secondRepeatsRules: /<stable_rules>/.test(users[1] || ""),
  piManual: /Pi documentation/.test(system),
  cacheRead: second?.usage?.cacheRead ?? null,
  reasoning: second?.usage?.reasoning ?? null,
  thinkingLevel: second?.thinkingLevel ?? null,
};
report.ok =
  report.turns >= 2 &&
  report.firstHasRules &&
  !report.secondRepeatsRules &&
  !report.piManual &&
  report.cacheRead > 0 &&
  report.reasoning === 0 &&
  report.thinkingLevel === "off";
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 2);
