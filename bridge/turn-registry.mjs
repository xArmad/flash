/**
 * Provider-neutral in-flight turn tracking.
 *
 * The provider host serves /health.busy from this registry and the reload tool
 * waits for it to be empty before it restarts the process. It carries no
 * provider knowledge: every transport is tracked the same way, so a new
 * provider gets the same restart safety without a second implementation.
 */
export function createTurnRegistry() {
  let seq = 0;
  const active = new Map();
  return {
    begin({ provider = "", session = "", reason = "turn" } = {}) {
      seq += 1;
      active.set(seq, { provider, session, startedAt: Date.now(), reason });
      return seq;
    },
    end(id) {
      active.delete(id);
    },
    snapshot() {
      return [...active.values()].map((turn) => ({
        provider: turn.provider,
        session: turn.session,
        reasons: [turn.reason],
        startedAt: turn.startedAt,
      }));
    },
    size() {
      return active.size;
    },
  };
}

/**
 * Count a transport's requests as in-flight turns. `isTurn` defaults to every
 * request; a transport passes its own request predicate (the Claude transport
 * counts POST /v1/*, not its /health or /control calls).
 */
export function trackServer(server, { provider = "", registry, isTurn = () => true } = {}) {
  if (!server || !registry) throw new Error("trackServer needs a server and a registry");
  server.on("request", (req, res) => {
    try {
      if (!isTurn(req)) return;
      const session = String(req.headers["x-session-affinity"] || req.headers["x-reversecursor-session"] || "");
      const id = registry.begin({ provider, session });
      res.once("close", () => registry.end(id));
    } catch {
      // Tracking must never fail a request.
    }
  });
}
