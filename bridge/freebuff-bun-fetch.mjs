// Performs one HTTP request under Bun's runtime (the same HTTP/TLS stack as the
// official Freebuff CLI built with Bun). Node spawns this per upstream call and
// reads JSON lines from stdout: head, chunk (base64), end, or error.
const chunks = [];
for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
const raw = Buffer.concat(chunks).toString("utf8").trim();
let spec;
try {
  spec = JSON.parse(raw);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ type: "error", message: `bad spec: ${error?.message || error}` })}\n`);
  process.exit(0);
}
const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const controller = new AbortController();
const timeoutMs = Math.max(1000, Number(spec.timeoutMs) || 60_000);
const timer = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
try {
  const body = typeof spec.bodyBase64 === "string" ? Buffer.from(spec.bodyBase64, "base64") : undefined;
  const init = { method: spec.method || "GET", headers: spec.headers || {}, signal: controller.signal };
  if (body && body.length) init.body = body;
  const res = await fetch(spec.url, init);
  const headers = {};
  for (const name of ["content-type", "content-length", "retry-after", "x-request-id"]) {
    const value = res.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  write({ type: "head", status: res.status, headers });
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length) write({ type: "chunk", data: Buffer.from(value).toString("base64") });
    }
  }
  write({ type: "end" });
} catch (error) {
  const message = String(error?.name === "AbortError" ? `timed out after ${Math.round(timeoutMs / 1000)} s` : error?.message || error);
  const cause = String(error?.cause?.code || error?.cause?.message || "");
  write({ type: "error", message, cause });
} finally {
  clearTimeout(timer);
}
process.exit(0);
