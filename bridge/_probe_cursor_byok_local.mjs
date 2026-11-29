// Test REAL cursor local paths through the proxy
import http from "node:http";

function proxyGet(targetUrl) {
  return new Promise((resolve) => {
    const parsed = new URL(targetUrl);
    const opts = {
      host: "127.0.0.1",
      port: 54370,
      method: "GET",
      path: targetUrl,
      headers: { host: parsed.host },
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

// Test paths that cursor-byok handles LOCALLY on api2.cursor.sh (which resolves)
const paths = [
  "https://api2.cursor.sh/aiserver.v1.AiService/GetServerConfig",
  "https://api2.cursor.sh/aiserver.v1.AiService/AvailableModels",
  "https://api2.cursor.sh/aiserver.v1.AiService/GetDefaultModel",
  "https://api2.cursor.sh/aiserver.v1.AuthService/GetEmail",
  "https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe",
  // Also test api.cursor.sh variants to confirm failure mode
  "https://api.cursor.sh/aiserver.v1.AiService/GetDefaultModel",
];
for (const p of paths) {
  const r = await proxyGet(p);
  const line = r.error
    ? `ERR ${r.error}`
    : `status=${r.status} bodyLen=${r.body?.length} prefix=${(r.body || "").slice(0, 100).replace(/\n/g, " ")}`;
  console.log(`${p}\n  ${line}\n`);
}
