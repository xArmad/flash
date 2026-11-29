// cursor-byok is a MITM HTTPS proxy (hudsucker + rustls), not a regular HTTP server.
// To test it, we need to make a request THROUGH it, not TO it.
// Use node's http.request with the proxy as the host and the real URL as the path.

import http from "node:http";

function proxyGet(targetUrl) {
  return new Promise((resolve) => {
    const parsed = new URL(targetUrl);
    const opts = {
      host: "127.0.0.1",
      port: 54370,
      method: "GET",
      path: targetUrl, // absolute URL (proxy-style)
      headers: {
        host: parsed.host,
        "user-agent": "cursor-byok-probe/1.0",
      },
    };
    const req = http.request(opts, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", (e) => resolve({ error: e.message }));
    req.setTimeout(5000, () => { req.destroy(); resolve({ error: "timeout" }); });
    req.end();
  });
}

// Test 1: through the proxy, requesting a URL (what Cursor does)
console.log("=== Through-proxy GET https://api.cursor.sh/aiserver.v1/health ===");
let r = await proxyGet("https://api.cursor.sh/aiserver.v1/health");
console.log(JSON.stringify({ status: r.status, server: r.headers?.server, bodyLen: r.body?.length, bodyPrefix: r.body?.slice(0, 200) }, null, 2));

console.log("\n=== Through-proxy GET http://api.cursor.sh/ ===");
r = await proxyGet("http://api.cursor.sh/");
console.log(JSON.stringify({ status: r.status, server: r.headers?.server, bodyLen: r.body?.length, bodyPrefix: r.body?.slice(0, 200) }, null, 2));

console.log("\n=== Through-proxy GET https://api2.cursor.sh/aiserver.v1/StreamChat ===");
r = await proxyGet("https://api2.cursor.sh/aiserver.v1/StreamChat");
console.log(JSON.stringify({ status: r.status, server: r.headers?.server, bodyLen: r.body?.length, bodyPrefix: r.body?.slice(0, 200) }, null, 2));

// Test 2: CONNECT (what Cursor does for HTTPS)
console.log("\n=== CONNECT api2.cursor.sh:443 ===");
await new Promise((resolve) => {
  const req = http.request({
    host: "127.0.0.1",
    port: 54370,
    method: "CONNECT",
    path: "api2.cursor.sh:443",
  });
  req.on("connect", (res, socket) => {
    console.log("CONNECT response status:", res.statusCode);
    socket.end();
    resolve();
  });
  req.on("error", (e) => { console.log("CONNECT error:", e.message); resolve(); });
  req.setTimeout(5000, () => { req.destroy(); console.log("CONNECT timeout"); resolve(); });
  req.end();
});
