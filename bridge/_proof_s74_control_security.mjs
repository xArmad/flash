/**
 * @proof-kind offline
 * §74 — /control can no longer be used to delete folders or be driven by a
 * web page. Everything runs against a SANDBOX accounts folder; the proof
 * refuses to send a single request unless it has confirmed the sandbox is in
 * use (so even against older code it can never reach the real bridge/).
 *
 *   C1 forget {"id":".."} -> 400, nothing deleted (it used to remove bridge/)
 *   C2 forget {"id":"..\\.."} -> 400, nothing deleted (the whole project)
 *   C3 go-forget {"id":".."} -> 400, nothing deleted
 *   C4 a web page's text/plain POST (foreign Origin) -> 403, nothing deleted
 *   C5 a foreign preflight gets no CORS grant; the workbench origin does
 *   C6 a POST that is not JSON -> 415
 *   C7 forgetting a real (sandbox) account still works
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "s74-control-"));
const root = path.join(tmp, "root");           // stands in for bridge/
const claudeDir = path.join(root, "claude-accounts");
const goDir = path.join(root, "go-accounts");
const canary = path.join(root, "CANARY.txt");  // what ".." would have deleted
const canary2 = path.join(tmp, "CANARY2.txt"); // what "..\\.." would have deleted
for (const d of [claudeDir, goDir, path.join(claudeDir, "abc123"), path.join(goDir, "def456")]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(canary, "x");
fs.writeFileSync(canary2, "x");
fs.writeFileSync(path.join(claudeDir, "abc123", "meta.json"), JSON.stringify({ id: "abc123", label: "sandbox" }));
fs.writeFileSync(path.join(claudeDir, "abc123", "Cookies"), "x");
fs.writeFileSync(path.join(tmp, "auth.json"), JSON.stringify({}));
Object.assign(process.env, {
  FLASH_CLAUDE_ACCOUNTS: claudeDir, FLASH_GO_ROOT: goDir, FLASH_GO_AUTH: path.join(tmp, "auth.json"),
  FLASH_WIRE_LOG: path.join(tmp, "wire.log"), FLASH_CLAUDE_STATE: path.join(tmp, "state.json"), FLASH_OAUTH_AUTH: path.join(tmp, "oauth.json"),
});

const { accountPaths } = await import("./claude-desktop.mjs");
if (path.resolve(accountPaths().dir) !== path.resolve(claudeDir)) {
  console.log(`ABORT the sandbox accounts folder is not in use (${accountPaths().dir}); refusing to send any /control request`);
  process.exit(2);
}
const { handleControl } = await import("./claude-accounts.mjs");
const server = http.createServer((req, res) => {
  handleControl(req, res).then((handled) => { if (!handled) { res.writeHead(404); res.end(); } }).catch(() => { res.writeHead(500); res.end(); });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const post = (p, body, headers = { "content-type": "application/json" }) => fetch(`${base}${p}`, { method: "POST", headers, body: JSON.stringify(body) });

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };
const intact = () => fs.existsSync(canary) && fs.existsSync(canary2) && fs.existsSync(claudeDir) && fs.existsSync(goDir);

const r1 = await post("/control/forget", { id: ".." });
check("C1 forget '..' refused, nothing deleted", r1.status === 400 && intact(), `status=${r1.status}`);
const r2 = await post("/control/forget", { id: "..\\.." });
check("C2 forget '..\\\\..' refused, nothing deleted", r2.status === 400 && intact(), `status=${r2.status}`);
const r3 = await post("/control/go-forget", { id: ".." });
check("C3 go-forget '..' refused, nothing deleted", r3.status === 400 && intact(), `status=${r3.status}`);
const r4 = await fetch(`${base}/control/forget`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "text/plain" }, body: JSON.stringify({ id: "abc123" }) });
check("C4 web page POST (foreign Origin) -> 403, account kept", r4.status === 403 && fs.existsSync(path.join(claudeDir, "abc123")) && !r4.headers.get("access-control-allow-origin"), `status=${r4.status}`);
const p1 = await fetch(`${base}/control/forget`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
const p2 = await fetch(`${base}/control/hot`, { method: "OPTIONS", headers: { origin: "vscode-file://vscode-app", "access-control-request-method": "POST" } });
check("C5 foreign preflight: no grant; workbench preflight: granted", p1.status === 403 && !p1.headers.get("access-control-allow-origin") && p2.status === 204 && p2.headers.get("access-control-allow-origin") === "vscode-file://vscode-app", `${p1.status}/${p2.status}`);
const r6 = await post("/control/forget", { id: "abc123" }, { "content-type": "text/plain" });
check("C6 non-JSON POST -> 415, account kept", r6.status === 415 && fs.existsSync(path.join(claudeDir, "abc123")), `status=${r6.status}`);
const r7 = await post("/control/forget", { id: "abc123" });
check("C7 forgetting a real sandbox account still works", r7.status === 200 && !fs.existsSync(path.join(claudeDir, "abc123")) && intact(), `status=${r7.status}`);

// Close keep-alive sockets and wait: process.exit while libuv handles are
// still closing trips "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)".
server.closeAllConnections?.();
await new Promise((r) => server.close(r));
fs.rmSync(tmp, { recursive: true, force: true });
const failed = results.filter((ok) => !ok).length;
console.log(`§74 control security: ${results.length - failed}/${results.length} passed`);
if (process.env.S74_DEBUG_HANDLES) console.log(`active: ${process.getActiveResourcesInfo().join(",")}`);
// Let the loop drain instead of process.exit(): fetch's pooled sockets are
// still closing here, and exiting under them trips the libuv assertion.
process.exitCode = failed ? 1 : 0;
