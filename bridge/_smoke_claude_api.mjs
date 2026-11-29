/**
 * Run one real Pi Claude turn on a staging slot and report which transport
 * served it.
 *
 * Why: the probe bodies are not Pi's bodies. Pi adds system blocks, tools and
 * thinking fields of its own, and a field the Messages API refuses would send
 * the turn quietly back to the website. This starts a second slot on 8898 with
 * a temp session dir and no transport of its own (so it uses the live one on
 * 8771), sends a Claude order, and prints the reply plus the wire-log entries
 * it added. The live slot is never restarted or contacted.
 *
 * Run: node _smoke_claude_api.mjs
 * Exit: 0 when the reply arrives through the api transport, 1 otherwise.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const port = 8898;
const sessionDir = mkdtempSync(path.join(os.tmpdir(), "flash-claude-smoke-"));
const wireLog = path.join(here, "claude-wire.log");
// By timestamp, not line count: the file ends with a newline, so slicing by
// length drops the first entry the turn adds.
const startedAt = new Date().toISOString();
let stderr = "";
let child = null;

function fail(message) {
  console.error(`claude api smoke failed: ${message}`);
  if (stderr) console.error(`staging stderr (tail):\n${stderr.slice(-2000)}`);
  process.exitCode = 1;
}

function wireSince() {
  if (!existsSync(wireLog)) return [];
  return readFileSync(wireLog, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line.slice(0, 160) };
      }
    })
    .filter((entry) => String(entry.at || "") >= startedAt);
}

try {
  child = spawn(process.execPath, [path.join(here, "pi-slot.mjs")], {
    cwd: here,
    env: {
      ...process.env,
      PI_SLOT_PORT: String(port),
      PI_SESSION_DIR: sessionDir,
      // The live slot already owns 8771; this one only needs to reach it.
      PI_SLOT_NO_CLAUDE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.on("data", (chunk) => { stderr += chunk; });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    if (stderr.length > 20_000) stderr = stderr.slice(-10_000);
  });

  const deadline = Date.now() + 20_000;
  let healthy = false;
  while (Date.now() < deadline) {
    try {
      const body = await (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) })).json();
      if (body?.ok === true) { healthy = true; break; }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!healthy) {
    fail("the staging slot did not answer /health");
  } else {
    const order =
      "Cursor mode: Agent.\n\n" +
      `<user_info>\nWorkspace Path: ${path.join(os.homedir(), "Documents", "reversecursor")}\n</user_info>\n\n` +
      "<user_query>Reply with exactly PONG-API and nothing else. Do not call any tools.</user_query>";
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer pi-slot-local",
        "x-reversecursor-session": `claude-smoke-${Date.now()}`,
      },
      body: JSON.stringify({
        model: "claude-sonnet-5-5[context=1000000,reasoning=high]",
        stream: true,
        messages: [{ role: "user", content: order }],
      }),
      signal: AbortSignal.timeout(150_000),
    });
    const raw = await response.text();
    const content = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .filter((data) => data !== "[DONE]")
      .map((data) => {
        try {
          return JSON.parse(data)?.choices?.[0]?.delta?.content || "";
        } catch {
          return "";
        }
      })
      .join("");
    const entries = wireSince();
    const api = entries.filter((entry) => entry.transport === "api");
    const website = entries.filter((entry) => !entry.transport && entry.promptChars);
    console.log(JSON.stringify({
      status: response.status,
      reply: content.trim().slice(0, 200),
      wire: entries,
      servedBy: api.some((entry) => entry.status === 200) ? "api" : website.length ? "website" : "none",
    }));
    if (response.status !== 200) fail(`the staging chat returned HTTP ${response.status}`);
    else if (!content.includes("PONG-API")) fail(`the staging chat did not answer the mark: ${content.slice(-300) || raw.slice(-500)}`);
    else if (!api.some((entry) => entry.status === 200)) fail("the turn did not reach the Messages API");
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  try {
    if (process.platform === "win32" && child?.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child?.kill();
    }
  } catch {
    // already gone
  }
  try {
    rmSync(sessionDir, { recursive: true, force: true });
  } catch {
    // a killed worker may still hold a file for a moment
  }
}
