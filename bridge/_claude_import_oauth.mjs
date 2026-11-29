/**
 * One-shot Claude Desktop OAuth import.
 *
 * Manual diagnostic only. The live transport calls the same module
 * asynchronously (bridge/claude-desktop.mjs ensureOAuthAccess); this CLI does
 * not run automatically. The AES key is read as base64 from stdin; the shared
 * module decrypts the Desktop cache, rejects expired entries, and writes only
 * `auth.anthropic`.
 */
import { readFileSync } from "node:fs";
import { importFromClaudeDesktopCache } from "./claude-oauth-cache.mjs";

const keyB64 = readFileSync(0, "utf8").trim();
const key = Buffer.from(keyB64, "base64");
if (key.length !== 32) {
  console.log(JSON.stringify({ ok: false, reason: "key-length", n: key.length }));
  process.exit(1);
}

try {
  const result = importFromClaudeDesktopCache({ key });
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 2;
} catch (error) {
  console.log(JSON.stringify({
    ok: false,
    reason: "import-failed",
    detail: String(error?.message || error).replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 160),
  }));
  process.exitCode = 1;
}
