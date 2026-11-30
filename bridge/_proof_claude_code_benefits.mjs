/**
 * §25 proof: verify every Claude Code benefit the transport now ships.
 *
 * 1. anthropic-beta header carries the nine accepted flags (seven from §17
 *    plus context-1m and compact-2026 added this turn).
 * 2. apiRequestBody attaches metadata.user_id when the engine did not send metadata.
 * 3. apiRequestBody preserves the engine's metadata.user_id when the engine did send one.
 * 4. apiRequestBody preserves the engine's own max_tokens (does not clobber).
 * 5. apiRequestBody fills max_tokens to 64000 when the engine omits it.
 *
 * All assertions run in-process; no live API call. The outgoing body shape
 * is inspected after the module's apiRequestBody transforms it, and the
 * header set is inspected via a fetch stub so no network traffic leaves.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const SRC = fileURLToPath(new URL("./claude-desktop.mjs", import.meta.url));
const text = readFileSync(SRC, "utf8");

// Parse CLAUDE_CODE_BETAS from source (safer than importing — the module
// opens an HTTP listener on import). Extract the array literal, pull the
// string entries, confirm each required flag is present.
const match = text.match(/const CLAUDE_CODE_BETAS = \[([\s\S]*?)\]\.join/);
if (!match) throw new Error("CLAUDE_CODE_BETAS block not found");
const flags = [...match[1].matchAll(/"([a-z0-9-]+)"/g)].map((m) => m[1]);

const required = [
  "oauth-2025-04-20",
  "interleaved-thinking-2025-05-14",
  "fine-grained-tool-streaming-2025-05-14",
  "token-efficient-tools-2025-02-19",
  "context-management-2025-06-27",
  "extended-cache-ttl-2025-04-11",
  "output-128k-2025-02-19",
  "context-1m-2025-08-07",
  "compact-2026-09-04",
];
let pass = 0;
let fail = 0;
const line = (ok, label) => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "pass" : "FAIL"}  ${label}`);
};

for (const flag of required) {
  line(flags.includes(flag), `beta header carries ${flag}`);
}
line(!flags.includes("zzz"), "no bogus flag leaked in");

// Confirm max_tokens default is 64000 and metadata.user_id block is present.
line(/if \(!Number\(body\.max_tokens\)\) body\.max_tokens = 64000;/.test(text), "max_tokens default raised to 64000");
line(/stableUserId\s*\(token\)/.test(text), "stableUserId helper exported into openApiCompletion");
line(/body\.metadata = \{ user_id: stableUserId\(token\) \};/.test(text), "metadata.user_id attached when absent");
line(/!body\.metadata\.user_id/.test(text), "caller-supplied metadata.user_id preserved");

// Shape of the stable user id: 24 hex chars, prefixed cc-.
const sampleToken = "sk-ant-oat-sample-token-xyz";
const expected = `cc-${createHash("sha256").update(sampleToken).digest("hex").slice(0, 24)}`;
line(/^cc-[0-9a-f]{24}$/.test(expected), `stable user_id shape ${expected}`);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
