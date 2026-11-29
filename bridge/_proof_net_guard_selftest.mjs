/**
 * @proof-kind offline
 * §74 — proves _proof_net_guard.mjs blocks what it must and allows what it must.
 * Run it under the guard (the runner does; by hand:
 *   node --import ./_proof_net_guard.mjs _proof_net_guard_selftest.mjs).
 * Without the guard loaded it exits 3 instead of touching anything live.
 */
import http from "node:http";
import net from "node:net";

const guarded = net.Socket.prototype.connect.name === "guardedConnect";
if (!guarded) {
  console.log("SKIP guard not loaded (run with --import ./_proof_net_guard.mjs); refusing to probe live ports");
  process.exit(3);
}
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

// 1. fetch to the live slot is refused before any byte is sent.
try {
  await fetch("http://127.0.0.1:8766/health", { signal: AbortSignal.timeout(3000) });
  check("fetch 127.0.0.1:8766 blocked", false, "request went through");
} catch (error) {
  const cause = error?.cause?.code || error?.code || "";
  check("fetch 127.0.0.1:8766 blocked", cause === "FLASH_NET_GUARD", cause);
}
// 2. http.request with an options object (the _proof_tool_image shape).
await new Promise((resolve) => {
  const req = http.request({ hostname: "127.0.0.1", port: 8771, path: "/health" }, () => { check("http.request :8771 blocked", false, "answered"); resolve(); });
  req.on("error", (error) => { check("http.request :8771 blocked", error.code === "FLASH_NET_GUARD", error.code); resolve(); });
  req.end();
});
// 3. external host refused (no DNS lookup reaches the network either).
try {
  await fetch("https://api.anthropic.com/v1/messages", { method: "POST", signal: AbortSignal.timeout(5000) });
  check("external host blocked", false, "request went through");
} catch (error) {
  const cause = error?.cause?.code || error?.code || "";
  check("external host blocked", cause === "FLASH_NET_GUARD", cause);
}
// 4. a proof's own loopback server on a free port still works.
const server = http.createServer((_req, res) => res.end("ok"));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
try {
  const body = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  check("own loopback server reachable", body === "ok", `port ${port}`);
} catch (error) {
  check("own loopback server reachable", false, String(error?.cause?.code || error));
}
server.close();
const failed = results.filter((ok) => !ok).length;
console.log(`net-guard selftest: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
