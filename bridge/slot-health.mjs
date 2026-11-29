import { request as httpRequest } from "node:http";

/**
 * One loopback GET that always settles. Every probe below is built on it so a
 * stranded request can never disable the supervisor's recovery: its next probe
 * is guarded by a shared in-flight flag.
 */
export function getJson(url, timeoutMs, maxBytes) {
  return new Promise((resolve) => {
    let settled = false;
    let deadline;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };

    const request = httpRequest(url, { method: "GET", agent: false }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > maxBytes) {
          finish({ status: 0, body: null, error: "too-large" });
          request.destroy();
        }
      });
      response.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { parsed = null; }
        finish({ status: Number(response.statusCode) || 0, body: parsed, error: parsed ? "" : "unreadable" });
      });
      response.on("error", () => finish({ status: 0, body: null, error: "response-error" }));
      response.on("close", () => {
        if (!response.complete) finish({ status: 0, body: null, error: "incomplete" });
      });
    });

    request.on("error", () => finish({ status: 0, body: null, error: "request-error" }));
    request.on("close", () => finish({ status: 0, body: null, error: "closed" }));
    deadline = setTimeout(() => {
      // Resolve first; recovery must not depend on destroy's event sequence.
      finish({ status: 0, body: null, error: "timeout" });
      request.destroy();
    }, timeoutMs);
    request.end();
  });
}

/**
 * The host's `/health` body, or null when it did not answer with our shape.
 * The supervisor needs the body itself now: the transports it must probe are
 * listed there, so a boolean is not enough (see probeTransportHealth).
 */
export async function readSlotHealth(timeoutMs = 1800, url = "http://127.0.0.1:8766/health") {
  const answer = await getJson(url, timeoutMs, 65536);
  if (answer.status !== 200 || !answer.body) return null;
  const health = answer.body;
  if (health?.ok !== true || health?.occupant !== "provider-host") return null;
  return health;
}

/**
 * A health probe must always settle: the supervisor's next probe is guarded by
 * a shared in-flight flag, so a stranded promise would disable auto-recovery.
 */
export async function probeSlotHealth(timeoutMs = 1800, url = "http://127.0.0.1:8766/health") {
  return (await readSlotHealth(timeoutMs, url)) !== null;
}

/**
 * 2026-11-18 — the slot probe above answered for two hours while every Claude
 * call failed. `:8766` is the host's own control surface; a 200 there says
 * nothing about the provider transports mounted beside it. On 11-18 the host
 * answered `/health` on 8766 and every request to the Claude transport on 8771
 * failed from 11:59:23Z to 13:44:38Z (338 calls, 0 successes in the engine DB
 * `llm_calls`), so the supervisor's slot-health check stayed green and nothing
 * was restarted.
 *
 * This probe is the transport's OWN answer over a real socket: GET
 * `http://127.0.0.1:<port>/health` must be 200 and must name the transport.
 * A transport is healthy only if it answers for itself.
 */
export async function probeTransportHealth(port, timeoutMs = 1800, expected = "") {
  const number = Number(port);
  if (!Number.isInteger(number) || number <= 0) return false;
  const answer = await getJson(`http://127.0.0.1:${number}/health`, timeoutMs, 16384);
  if (answer.status !== 200 || !answer.body) return false;
  const health = answer.body;
  if (health?.ok !== true) return false;
  return !expected || String(health?.transport || "") === String(expected);
}

/**
 * The transports a host `/health` body declares that are NOT answering for
 * themselves. Empty means every transport the host lists was probed and
 * answered, which is the only state that counts as healthy.
 *
 * `probe` is injected so the caller (and the proof) decides how a port is
 * reached; the default is the real socket probe above.
 */
export async function deadTransports(health, probe = probeTransportHealth) {
  const list = Array.isArray(health?.transports) ? health.transports : null;
  if (!list || !list.length) return [];
  const dead = [];
  for (const transport of list) {
    const port = Number(transport?.port);
    // A host that says a transport is not listening is already telling on
    // itself; do not spend a timeout re-asking.
    if (transport?.listening === false) {
      dead.push({ ...transport, port, reason: "not-listening" });
      continue;
    }
    const ok = await probe(port, 1800, transport?.kind === "claude-desktop" ? "claude-desktop" : "");
    if (!ok) dead.push({ ...transport, port, reason: "no-answer" });
  }
  return dead;
}
