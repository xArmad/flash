// Live A/B: raw shell result vs the native bridge's tail-capped result.
//
// The model sees a shell tool result with a token on its last non-empty line.
// The raw arm sends the whole output; the shaped arm applies the same
// compacted 16K-tail policy in this harness. Both must return the result code.
// This isolates the cap's prompt-token benefit; the Rust path is exercised by
// the isolated lifecycle run, not by this harness.
//
// Spends real Go quota. @proof-kind live

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactToolText } from "./tool-result-compact.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.dirname(here);
const authFile = process.env.FLASH_OAUTH_AUTH || path.join(process.env.USERPROFILE || "", ".pi", "agent", "auth.json");
const goBase = "https://opencode.ai/inference/go/openai/v1";
const model = "deepseek-v4.1-flash";
const runs = Number(process.env.AB_RUNS || 2);
const rawChars = Number(process.env.AB_RAW_CHARS || 60_000);
const shapedLimit = 16_000;
const token = `RESULT-${Date.now()}`;
const contract = readFileSync(path.join(here, "pi-stable-rules.md"), "utf8");
const cursorPrompt = readFileSync(path.join(project, "cursor-byok", "server", "prompt", "cursor", "agent", "prompt.md"), "utf8")
  .replaceAll("{{FAKE_MODEL_NAME}}", model)
  .replaceAll("{{MODEL_NAME}}", model);
const system = `${cursorPrompt}\n\n${contract}`;

function key() {
  const auth = JSON.parse(readFileSync(authFile, "utf8"));
  const value = auth?.["opencode-go"]?.key;
  if (!value) throw new Error(`no opencode-go API key in ${authFile}`);
  return value;
}

function rawOutput() {
  const rows = [];
  for (let index = 0; index < Math.ceil(rawChars / 200); index += 1) {
    rows.push(`row ${index} ${String(index).padStart(4, "0")} ${"x".repeat(180)}`);
  }
  return "STREAM-START\n" + rows.join("\n") + `\nfinal result code: ${token}\n`;
}

function shapedOutput(raw) {
  const compacted = compactToolText(raw, "Shell");
  const tail = compacted.slice(-shapedLimit);
  return `[output truncated; showing the tail]\n${tail}`;
}

async function call(content, arm) {
  const started = Date.now();
  const body = {
    model,
    messages: [
      { role: "system", content: system },
      { role: "assistant", content: null, tool_calls: [{ id: `${arm}-call`, type: "function", function: { name: "Shell", arguments: "{}" } }] },
      { role: "tool", tool_call_id: `${arm}-call`, name: "Shell", content },
      { role: "user", content: `The shell result above ends with a result code. Reply with exactly that code and nothing else.` },
    ],
    max_tokens: 8_192,
    reasoning_effort: "high",
    thinking: { type: "enabled" },
  };
  const response = await fetch(`${goBase}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key()}`,
      "x-opencode-session": `native-long-${arm}-${Date.now()}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Go HTTP ${response.status}: ${text.slice(0, 400)}`);
  const json = JSON.parse(text);
  const message = json.choices?.[0]?.message?.content || "";
  return {
    arm,
    pass: String(message).trim() === token,
    reply: String(message).trim().slice(0, 80),
    promptTokens: json.usage?.prompt_tokens || 0,
    completionTokens: json.usage?.completion_tokens || 0,
    seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
    chars: content.length,
  };
}

const raw = rawOutput();
const shaped = shapedOutput(raw);
if (shaped.length > shapedLimit + 64) throw new Error(`shaped result ${shaped.length} chars`);
console.log(`fixture raw=${raw.length} shaped=${shaped.length} runs=${runs}`);
const results = [];
for (let index = 0; index < runs; index += 1) {
  for (const [arm, value] of [["raw", raw], ["shaped", shaped]]) {
    process.stdout.write(`run ${index + 1}/${runs} ${arm} ... `);
    const result = await call(value, arm);
    results.push(result);
    console.log(`${result.pass ? "pass" : "FAIL"} prompt=${result.promptTokens} chars=${result.chars} ${result.seconds}s reply=${JSON.stringify(result.reply)}`);
  }
}
const shapedFailures = results.filter((result) => result.arm === "shaped" && !result.pass);
if (shapedFailures.length) throw new Error(`${shapedFailures.length}/${results.filter((result) => result.arm === "shaped").length} shaped runs failed`);
const rawPasses = results.filter((result) => result.arm === "raw" && result.pass).length;
const average = (values) => Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
const rawTokens = average(results.filter((result) => result.arm === "raw").map((result) => result.promptTokens));
const shapedTokens = average(results.filter((result) => result.arm === "shaped").map((result) => result.promptTokens));
if (shapedTokens >= rawTokens * 0.8) throw new Error(`shaped prompt did not shrink enough: raw=${rawTokens} shaped=${shapedTokens}`);
console.log(`native long-context: shaped ${results.filter((result) => result.arm === "shaped").length}/${results.filter((result) => result.arm === "shaped").length} passed, raw ${rawPasses}/${results.filter((result) => result.arm === "raw").length} passed; prompt ${rawTokens} -> ${shapedTokens} (${Math.round((1 - shapedTokens / rawTokens) * 100)}% smaller)`);