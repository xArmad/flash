// Probe several cursor-byok internal routes to see which part of the server is up
const paths = [
  "/__byok-api__/api/promotions",
  "/__byok-api__/api/models",
  "/__byok-api__/api/providers",
  "/__byok-api__/api/overview",
  "/__byok-api__/api/settings",
  "/__byok-api__/api/service",
  "/v1/models",
  "/v1/chat/completions",
  "/__bridge__/cursor-tool",
  "/_health",
  "/health",
];
for (const p of paths) {
  try {
    const r = await fetch(`http://127.0.0.1:54370${p}`);
    const body = await r.text();
    console.log(`${p.padEnd(45)}  ${r.status}  len=${body.length}  ${body.slice(0,80).replace(/\n/g, " ")}`);
  } catch (e) {
    console.log(`${p.padEnd(45)}  ERR  ${e.message.slice(0,80)}`);
  }
}
