/**
 * Read an HTTP request body without letting a client hang-up kill the server,
 * and without waiting forever for a body that never finishes.
 *
 * `for await (const chunk of req)` rejects when the socket dies mid-body. Both
 * HTTP servers used it inside an async handler with no catch, and
 * `the old slot (removed)` turns an unhandled rejection into `process.exit(1)`. A Stop
 * press, a chat switch, or a reload during a large upload therefore ended the
 * shared slot and every open reply. This returns a value instead of throwing.
 *
 * It also has a deadline. On 2026-10-27 the proxy posted a 311 KB order, the
 * slot sent no response headers, and the call sat for the proxy's full 300 s
 * idle timeout while `/health` still answered and the supervisor saw no failed
 * probe. A handler parked on an unfinished body matches that exactly: no
 * `request` log, no headers, a healthy event loop. A body that cannot finish is
 * now answered with 408 inside the bound, and the caller names the shape.
 */

const DEFAULT_LIMIT = 32 * 1024 * 1024;
// Localhost posts a few hundred KB in milliseconds. A body still incomplete
// after this long is not a slow upload; it is a stalled client.
const DEFAULT_TIMEOUT_MS = 45_000;

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {number} [limit]
 * @param {{ timeoutMs?: number, onStall?: (report: { bytes: number, declared: number, ageMs: number, url: string }) => void }} [options]
 * @returns {Promise<{ ok: true, text: string } | { ok: false, status: number, error: string }>}
 */
export async function readRequestBody(
  req,
  limit = DEFAULT_LIMIT,
  { timeoutMs = DEFAULT_TIMEOUT_MS, onStall = null } = {},
) {
  const chunks = [];
  let size = 0;
  const declared = Number(req.headers?.["content-length"] || 0);
  const started = Date.now();
  let settled = false;
  let timer = null;

  const result = await new Promise((resolve) => {
    const done = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    timer = setTimeout(() => {
      const report = {
        bytes: size,
        declared,
        ageMs: Date.now() - started,
        url: String(req.url || ""),
      };
      try {
        if (typeof onStall === "function") onStall(report);
      } catch {
        // reporting must not change the answer
      }
      done({ ok: false, status: 408, error: "request body timed out" });
    }, timeoutMs);

    (async () => {
      try {
        for await (const chunk of req) {
          size += chunk.length;
          if (size > limit) {
            return done({ ok: false, status: 413, error: "request body too large" });
          }
          chunks.push(chunk);
        }
      } catch {
        return done({
          ok: false,
          status: 400,
          error: req.aborted ? "request aborted" : "request body failed",
        });
      }
      done({ ok: true, text: Buffer.concat(chunks).toString("utf8") });
    })();
  });

  if (timer) clearTimeout(timer);
  return result;
}
