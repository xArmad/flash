// Freebuff upstream helper, run under Freebuff Desktop's own bundled Bun
// (resources/bun/bun.exe, 1.4.2). Node's fetch does not pass Freebuff's client
// gate (measured 2026-12-27: the desktop subagent request answers HTTP 200 only
// under that Bun runtime with this request shape); the transport signs the
// request in Node and hands the finished job to this child.
//
// stdin: one JSON job { url, method, headers, body?, timeoutMs? }
// stdout: one JSON line { status, headers } (or { error }), then the raw
//         response body bytes exactly as Bun received them.
const raw = await Bun.stdin.text();
let job;
try {
  job = JSON.parse(raw);
} catch {
  process.stdout.write(`${JSON.stringify({ error: "bad job json" })}\n`);
  process.exit(1);
}
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(job.timeoutMs) || 120000));
try {
  const init = {
    method: job.method || "GET",
    headers: job.headers || {},
    signal: controller.signal,
  };
  if (job.body !== undefined && job.body !== null) init.body = job.body;
  const response = await fetch(job.url, init);
  const headers = {};
  for (const name of ["content-type", "content-length", "retry-after", "x-request-id"]) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  process.stdout.write(`${JSON.stringify({ status: response.status, headers })}\n`);
  if (response.body) {
    for await (const chunk of response.body) {
      if (!process.stdout.write(chunk)) {
        await new Promise((resolve) => process.stdout.once("drain", resolve));
      }
    }
  }
  clearTimeout(timer);
} catch (error) {
  clearTimeout(timer);
  try {
    process.stdout.write(`${JSON.stringify({ error: String(error?.message || error) })}\n`);
  } catch {
    /* stdout already closed */
  }
  process.exit(1);
}
