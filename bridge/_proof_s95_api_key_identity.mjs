/**
 * @proof-kind offline
 * @proof-timeout 60000
 * §95 2026-11-11 — a Console API key must not carry the Claude Code identity.
 *
 * The transport injected "You are Claude Code, Anthropic's official CLI for
 * Claude." into every request's system. Anthropic bills that as Claude Code
 * usage, and the owner's promotional credit (Console: "Applies to: Agent SDK,
 * API, Batch API, Playground, Managed Agents") does not cover Claude Code, so
 * every key turn answered 400 "Your credit balance is too low" while the same
 * key and body without that block answered 200 (wire ids req_011CgvmA7Q8… /
 * req_011CgvmAJmz…, 2026-11-11).
 *
 *   K1 an API-key body has no Claude Code identity
 *   K2 an identity the engine itself sent is stripped for a key too
 *   K3 the OAuth body keeps the identity (Claude Code requires it)
 *   K4 the whole transport path sends no identity: openApiCompletion against a
 *      fake Messages API, with the key, carries no "You are Claude Code"
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFakeAnthropic } from "./_fake_providers.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

const fake = await startFakeAnthropic();
const root = fs.mkdtempSync(path.join(os.tmpdir(), "s95-identity-"));
let code = 1;
try {
  process.env.FLASH_ANTHROPIC_BASE = `http://127.0.0.1:${fake.port}`;
  process.env.PI_CLAUDE_PORT = String(fake.port + 1);
  const mod = await import(`./claude-desktop.mjs?proof=${Date.now()}`);
  const base = { model: "claude-sonnet-5-5", max_tokens: 64, messages: [{ role: "user", content: "hi" }] };
  const hasIdentity = (body) => (body.system || []).some((b) => String(b?.text || "").startsWith("You are Claude Code"));

  const keyBody = mod.apiRequestBody(base, { apiKey: true });
  check("K1 an API-key body has no Claude Code identity", !hasIdentity(keyBody) && Array.isArray(keyBody.system), JSON.stringify(keyBody.system || []).slice(0, 160));

  const piSent = mod.apiRequestBody({ ...base, system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }, { type: "text", text: "rules" }] }, { apiKey: true });
  check("K2 an identity the caller sent is stripped for a key", !hasIdentity(piSent) && (piSent.system || []).some((b) => String(b?.text || "") === "rules"), JSON.stringify(piSent.system || []).slice(0, 160));

  const oauthBody = mod.apiRequestBody(base, { apiKey: false });
  check("K3 the OAuth body keeps the identity", hasIdentity(oauthBody), JSON.stringify(oauthBody.system || []).slice(0, 160));

  fake.plan.push({ kind: "text", text: "transport-ok" });
  let transportOk = false;
  try {
    await mod.openApiCompletion(base, "s95-proof", { apiKey: "sk-ant-api03-proof-not-real" });
    transportOk = true;
  } catch (error) {
    console.log("transport error:", String(error?.message || error).slice(0, 300));
  }
  const seen = fake.requests.at(-1)?.body || {};
  check("K4 the transport path sends no identity with a key", transportOk && !hasIdentity(seen), `identity=${hasIdentity(seen)} keys=${Object.keys(seen).join(",")}`);
  code = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.log(`FAIL harness error: ${error?.message || error}`);
} finally {
  await fake.close().catch(() => {});
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* a child may hold a file */ }
}
console.log(`§95 api key identity: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(code);
