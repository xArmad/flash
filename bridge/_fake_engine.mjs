/**
 * A fake engine for the goal-judge proofs: the two routes goal-ask.mjs uses,
 * on a loopback port, with no real engine, database or provider.
 *
 *   GET  /__byok-api__/api/settings/external-api  -> { enabled, api_key }
 *   POST /__byok-api__/api/routed-ask              -> handler({ body, auth, res, n })
 *
 * Since 2026-12-14 the judge has no account loop of its own: account routing
 * lives in the engine (`InferenceRegistry::ask`, proved in Rust). These proofs
 * therefore prove the judge's side of that contract: what it sends, how it
 * reads every answer shape, how it bounds time, and that no key leaks.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DEFAULT_PORTS } from "./engine-port.mjs";

/** Levels as the picker's rows publish them (2026-12-25); "m" stands for any model. */
export const PICKER_LEVELS = {
  "deepseek-v4.1-flash": ["off", "low", "high", "max"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "qwen4-35b-a3b-uncensored": ["none", "low", "high", "xhigh"],
  "museglimmer-30b-uncensored": ["none", "low", "medium", "high", "xhigh"],
  m: ["low", "high", "max"],
};

/**
 * A model list for FLASH_CLAUDE_MODELS_SNAPSHOT. A Claude judge refuses
 * to run without a published output limit, and the real list exists only on a
 * machine that has synced it: release runs 89 to 128 failed on GitHub for that
 * reason while the same proofs passed here.
 */
export function fakeClaudeModels(models = [{ id: "claude-haiku-5-5", maxTokens: 64000 }], levels = PICKER_LEVELS) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flash-proof-models-")), "claude-models.json");
  fs.writeFileSync(file, JSON.stringify({ models, levels }));
  return file;
}

/**
 * Run a node script asynchronously. A proof that hosts the fake engine in its
 * own process must not use spawnSync: it blocks the event loop, so the engine
 * cannot answer its own child and every call looks like "external API off".
 */
export function runNode(args, { input = "", env = {}, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, timeout);
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(input);
  });
}

export const ENGINE_KEY = "engine-key-0123456789abcdef";

export function fakeEngine(handler, { external = { enabled: true, api_key: ENGINE_KEY } } = {}) {
  const state = { asks: [], held: [] };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url.startsWith("/__byok-api__/api/settings/external-api")) {
        if (req.method === "PUT") Object.assign(external, JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(external));
        return;
      }
      if (req.method === "POST" && req.url === "/__byok-api__/api/routed-ask") {
        let body = null;
        try { body = JSON.parse(raw); } catch { /* recorded as null */ }
        state.asks.push({ body, auth: req.headers.authorization || "" });
        handler({ body, auth: req.headers.authorization || "", res, n: state.asks.length, hold: () => state.held.push(res) });
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    state.port = server.address().port;
    // Windows can hand out the real engine's default port, which the net guard refuses.
    if (Object.values(DEFAULT_PORTS).includes(state.port)) {
      server.close(() => fakeEngine(handler, { external }).then(resolve));
      return;
    }
    state.base = `http://127.0.0.1:${state.port}`;
    state.env = { FLASH_GOAL_DS_PORT: String(state.port) };
    state.close = () => new Promise((r) => {
      for (const h of state.held) try { h.destroy(); } catch { /* gone */ }
      server.closeAllConnections?.();
      server.close(r);
    });
    resolve(state);
  }));
}

/** A 200 the engine sends when a row answered. */
export function answered(res, text, { label = "DeepSeek V4.1 Flash 1214", route = "2d8a5bfb585a2eb4", tokens = 7 } = {}) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ text, route, label, requested: route, usage: { input_tokens: tokens - 2, output_tokens: 2, total_tokens: tokens } }));
}

/** The engine's refusal: 429 when every account of the chain is cooling, 502 otherwise. */
export function refused(res, message, { allCooling = false } = {}) {
  res.writeHead(allCooling ? 429 : 502, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: message, all_routes_cooling: allCooling, requested: "2d8a5bfb585a2eb4" }));
}
