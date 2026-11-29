// Probe cursor-byok to get the actual 502 response body and headers
// (not just status code).
const url = "http://127.0.0.1:54370/v1/models";
try {
  const r = await fetch(url, { headers: { "accept": "application/json" } });
  console.log("status:", r.status);
  console.log("headers:");
  for (const [k, v] of r.headers.entries()) console.log(`  ${k}: ${v}`);
  const body = await r.text();
  console.log("body length:", body.length);
  console.log("body:", body.length > 2000 ? body.slice(0, 2000) + "...TRUNCATED" : body);
} catch (e) {
  console.log("fetch error:", e.message);
}

// Also probe a GET on the root to see the server's default error page
try {
  const r = await fetch("http://127.0.0.1:54370/");
  console.log("\n--- GET / ---");
  console.log("status:", r.status);
  console.log("server header:", r.headers.get("server"));
  const body = await r.text();
  console.log("body:", body.slice(0, 500));
} catch (e) {
  console.log("fetch error:", e.message);
}

// Check what port 56374 serves (that one returned 404 which means an actual axum router responded)
try {
  const r = await fetch("http://127.0.0.1:56374/");
  console.log("\n--- GET / (56374) ---");
  console.log("status:", r.status);
  for (const [k, v] of r.headers.entries()) console.log(`  ${k}: ${v}`);
  const body = await r.text();
  console.log("body:", body.slice(0, 500));
} catch (e) {
  console.log("fetch error:", e.message);
}
