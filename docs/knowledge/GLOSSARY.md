# Glossary

| Term | Meaning in Flash |
|---|---|
| Engine | The vendored Rust `cursor-byok` server (`cursor-byok/server`), binary `bridge/vendor/cursor-byok/cursor-byok-desktop.exe`, ports :54370 and :55613. Speaks Cursor's protocol, shapes bodies, routes to providers. |
| Provider host | `bridge/provider-host.mjs` on :8766; mounts the Claude transport on :8771, serves `/control` and `/health`. Provider-neutral. |
| Supervisor | `bridge/flash-supervisor.mjs` on :8779; keeps the host and the engine alive. |
| Model row | One configured model in the engine store (`model_configs`), identified by a 16-hex hash, with a display name. |
| Route | One model row as a candidate for serving a turn. A model's routes form its chain (e.g. Go 1 → Go 2 → Go 3 → Direct). |
| Account | The credential behind a route (an OpenCode Go subscription, the Direct DeepSeek key, a Claude account). |
| Cooling | A route the engine will not call until a known time, because it refused for quota, balance or rate limit, or its meter says it is empty. |
| Chain | The ordered routes one turn may try for its requested model: the chat's own row, every other Go row for the same model, the Direct row(s), then a configured `model_fallbacks` append. Built by `resolve_chain` in `api/cursor/inference.rs`; never hand-kept. |
| Chain walk (cursor) | The index in the chain the turn stands on. Every row before it is cooling or already tried this turn, so a refused row is never asked twice (`spend_route`). A walk that passes the end means every row is out. |
| Probe lease | A 30 s claim one turn takes on a route whose cooldown just expired, so exactly one turn probes it (`RouteHealth::acquire`, `PROBE_LEASE` in `provider/route_health.rs`). Another turn sees the row as "reserved by another turn", never as available and never as "(live)". |
| Meter | A usage/balance reading polled from the provider for a route. `MeterReading::out_until` says whether the row is out and until when; an expired window is not out. |
| Cooldown source | Where a cooldown's instant came from: `RefusalReset` (the provider's own reset text), `Default` (the class default), `Meter` (a usage reading). A meter may not overwrite a refusal's own instant (`CooldownSource` in `provider/route_health.rs`). |
| Network hold | Holding a turn, with no content frame, while its provider is unreachable, then re-issuing it inside the policy on the row the turn was on, bounded at 900 s (`hold_for_network`, `transport_fault.rs`). |
| Exhaustion hold | Holding a turn, with no content frame, when every row of its chain is cooling, until the earliest reset for at most 15 min (`when_no_row_can_serve`, `inference.rs`). The divert is tried once first. |
| Fails closed | An answer the classifier does not recognise becomes a request fault: no cooldown, no divert, an honest terminal, never a retry of a row that might be cooling. |
| Rescue row | The configured model a turn diverts to when every route of its requested model is cooling (D2). |
| Hold | Keeping a turn open, with visible status, while waiting for the network or for a route's reset. |
| Divert | Serving a turn from the rescue row instead of the requested model, with a visible label. |
| Turn | One user message and everything the agent does until it replies. |
| Child | A subagent turn started by a parent's Task tool call. |
| Terminal | The single final state of a turn or child: success, failed, cancelled, quota_exhausted, network_exhausted. |
| FlashStatus | The versioned status event every turn and child emits (`contracts/flash-status.md`). |
| Served route | The row that actually answered a turn, which need not be the row the chat asked for. Recorded once per turn (`call_id`, requested row, served row, labels, reason). |
| Label | A row's `model_configs.display_name`: the only name an owner-visible string may use for a row. Never the 16-hex hash. The label formatter is `label_for` in `provider/route_health.rs`. |
| Workbench patch | Flash's edits to Cursor's installed JS bundle (chat strip, skill cap, etc.). |
| Scratch board | `C:\Users\armad\swarm-board\reversecursor\`, outside the repo; raw swarm output. Never committed. |
