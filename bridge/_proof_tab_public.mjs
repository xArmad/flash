/**
 * @proof-kind live  (queries the running byok service)
 * Prove Tab stays Public (not the engine Flash) under takeover.
 * Reads byok settings API — StreamCpp forwards to PUBLIC_TAB_SERVICE_URL.
 */
const port = Number(process.env.BYOK_SERVICE_PORT || 56374);
const res = await fetch(`http://127.0.0.1:${port}/__byok-api__/api/settings/tab`);
const json = await res.json();
const ok = res.ok && String(json.mode).toLowerCase() === "public";
console.log(JSON.stringify({ port, status: res.status, json, ok }, null, 2));
process.exit(ok ? 0 : 2);
