// s74: reproduce the libuv "!(handle->flags & UV_HANDLE_CLOSING)" crash that
// _reload_slot_now.mjs hits at exit (exit code 3221226505 = 0xC0000409).
// Mode "exit": fetch live /health (read-only GET) then process.exit(0).
// Mode "drain": same fetch, then set process.exitCode and return.
const mode = process.argv[2] || "exit";
const r = await fetch("http://127.0.0.1:8766/health", { signal: AbortSignal.timeout(1500) });
await r.json();
const r2 = await fetch("http://127.0.0.1:8771/health", { signal: AbortSignal.timeout(3000) });
await r2.json();
if (mode === "exit") process.exit(0);
process.exitCode = 0;
