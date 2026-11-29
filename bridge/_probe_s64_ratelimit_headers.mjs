#!/usr/bin/env node
// §64 probe: which rate-limit headers does the OAuth Messages API return?
// If it returns the subscription's 5h utilization, every wire row can record
// what each request actually cost of the owner's 5-hour bucket.
// One tiny Haiku call (max_tokens 1). Prints header names/values only.
import { readFileSync } from "node:fs";

const auth = JSON.parse(readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")).anthropic || {};
const token = String(auth.access || "");
if (!token.startsWith("sk-ant-oat")) { console.log("no oat token"); process.exit(2); }
const BETAS = ["claude-code-20250219", "oauth-2025-04-20"].join(",");
const res = await fetch("https://api.anthropic.com/v1/messages", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "anthropic-beta": BETAS },
  body: JSON.stringify({
    model: process.argv[2] || "claude-haiku-4-5",
    max_tokens: 1,
    system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }],
    messages: [{ role: "user", content: "hi" }],
  }),
});
console.log("status", res.status);
for (const [k, v] of res.headers) if (/ratelimit|limit|usage|quota/i.test(k)) console.log(k, "=", v);
if (!res.ok) console.log((await res.text()).slice(0, 300));
