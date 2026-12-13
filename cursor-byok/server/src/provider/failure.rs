//! One classifier and one decision for every provider answer.
//!
//! The engine used to keep three separate string matchers (`is_quota_refusal`,
//! `should_hand_over`, `route_health::classify`). A provider answer that
//! arrived after a network hold bypassed all of them (F13): its 402 ended the
//! turn with no cooldown and no hop. This module is the single place where an
//! answer becomes a typed `Failure` and a `Decision`.
//!
//! Contract: `docs/knowledge/contracts/hold-or-divert.md` (v1).

use std::time::Duration;

use crate::provider::route_health::named_reset;

/// A plain 429 that names no exhausted window is a short rate limit: the same
/// row is retried after a few seconds, never hopped away from and never
/// reported as an exhausted account (F15: 60-100 calls/min made Go 4 answer a
/// bare 429; the old policy hopped off the only live row and the turn died).
pub(crate) const DEFAULT_RATE_LIMIT_WAIT_MS: u64 = 2_000;
/// The contract's bound: a longer provider hint is not a rate limit to sit
/// through inside one turn, so the answer is treated as a route refusal.
pub(crate) const MAX_RATE_LIMIT_WAIT_MS: u64 = 30_000;
/// How many times one turn re-asks the same row after a plain rate limit before
/// it moves on: 2 s + 4 s + 8 s + 8 s + 8 s is under a minute of waiting.
pub(crate) const MAX_RATE_LIMIT_RETRIES: u32 = 4;

/// The normalised cause of a provider answer. `Transport` is the network and
/// holds; the route-owned kinds cool a row and advance the chain; `Request`
/// never cools.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FailureKind {
    Transport,
    Quota,
    Balance,
    RateLimit,
    Auth,
    Region,
    Upstream,
    Request,
    NoRoute,
}

impl FailureKind {
    pub(crate) fn cooldown_class(self) -> Option<crate::provider::route_health::CooldownClass> {
        use crate::provider::route_health::CooldownClass as Class;
        match self {
            Self::Balance => Some(Class::Balance),
            Self::Quota => Some(Class::Quota),
            Self::Auth => Some(Class::Auth),
            Self::Region => Some(Class::Region),
            // A short 429 is waited out on its own row, not parked: a cooled
            // row would be skipped by every other turn while nothing else can
            // serve it (F15).
            Self::RateLimit | Self::Transport | Self::Upstream | Self::Request | Self::NoRoute => {
                None
            }
        }
    }

    pub(crate) fn cools_route(self) -> bool {
        self.cooldown_class().is_some()
    }

    /// Whether another row of the chain could serve this answer. A rate limit
    /// is deliberately excluded: it belongs to the load on one row right now
    /// and clears on that row, so hopping only spreads the same 429.
    pub(crate) fn advances_chain(self) -> bool {
        matches!(
            self,
            Self::Quota | Self::Balance | Self::Auth | Self::Region | Self::Upstream
        )
    }
}

/// One provider answer, in the shape both the route policy and the owner text
/// formatter consume. `route_id` and `message` stay internal; neither is ever
/// rendered to the owner as a bare identifier.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Failure {
    pub(crate) route_id: String,
    pub(crate) kind: FailureKind,
    pub(crate) status: Option<u16>,
    pub(crate) code: Option<String>,
    pub(crate) retry_after_ms: Option<u64>,
    pub(crate) message: String,
}

/// The fact a decision needs about a route right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RouteAvailability {
    pub(crate) cooling_until_ms: Option<u64>,
    /// A row whose cooldown expired but whose half-open probe another turn
    /// holds is *not* available: it is waited on, never re-probed.
    pub(crate) probe_reserved_until_ms: Option<u64>,
    /// The cooldown was armed by the provider METER, not by this provider
    /// refusing a real call. A meter is a cached opinion and one live call may
    /// replace it; a real refusal is the provider's own answer and is kept.
    pub(crate) metered: bool,
}

impl RouteAvailability {
    pub(crate) const AVAILABLE: Self = Self {
        cooling_until_ms: None,
        probe_reserved_until_ms: None,
        metered: false,
    };

    pub(crate) fn at_ms(self, now_ms: u64) -> Option<u64> {
        self.cooling_until_ms
            .into_iter()
            .chain(self.probe_reserved_until_ms)
            .filter(|until| *until > now_ms)
            .min()
    }
}

/// Facts the classifier does not own: where the chain stands, whether a
/// rescue row is configured, what this turn already tried, and whether the
/// client is still there.
pub(crate) struct DecisionContext<'a> {
    pub(crate) route_id: &'a str,
    pub(crate) chain: &'a [String],
    pub(crate) cursor: usize,
    pub(crate) cooldowns: &'a dyn Fn(&str, u64) -> RouteAvailability,
    pub(crate) rescue: Option<&'a str>,
    pub(crate) attempts: &'a [String],
    pub(crate) now_ms: u64,
    pub(crate) emitted: bool,
    pub(crate) cancellation: bool,
    pub(crate) on_fallback: bool,
    /// How many times this turn already waited on a rate limit. Adds jittered
    /// exponential backoff and caps the retries on one row.
    pub(crate) rate_attempt: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DecisionOutcome {
    RetrySameGroup,
    Divert,
    Hold,
    Terminal,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Decision {
    pub(crate) outcome: DecisionOutcome,
    /// The row to try next (a hop target, or the row to retry).
    pub(crate) target: Option<String>,
    /// For `Hold`: the instant the hold ends (already capped).
    pub(crate) hold_until_ms: Option<u64>,
    /// For a rate-limit retry: how long to wait on the same row first.
    pub(crate) wait_ms: Option<u64>,
}

impl Decision {
    fn outcome(outcome: DecisionOutcome) -> Self {
        Self {
            outcome,
            target: None,
            hold_until_ms: None,
            wait_ms: None,
        }
    }
}

/// The single classifier. The adapter's status and Retry-After outrank the
/// message when they name a class; the typed gateway body outranks defaults.
/// An unknown answer fails closed as `Request`: no cooldown, no silent retry
/// of a row that might be cooling.
pub(crate) fn classify_failure(
    error: &crate::Error,
    status: Option<u16>,
    retry_after: Option<Duration>,
    route_id: &str,
) -> Failure {
    let message = match error {
        crate::Error::Provider(text) => text.clone(),
        other => other.to_string(),
    };
    // `Error::to_string` wraps a provider error as `provider error: <adapter
    // label> <status> ...`. The status is read from the text *before* the first
    // ": ", so an unwrapped display string would make the head "provider
    // error" and lose the 402/429 (F16b: Go 4's 429 was never classified, so
    // no cooldown was armed and the failure list called it "(live)"). Strip the
    // wrapper before anything reads the head.
    let display = message.as_str();
    let stripped = display
        .strip_prefix("provider error: ")
        .or_else(|| display.strip_prefix("Provider error: "))
        .unwrap_or(display);
    let lower = stripped.to_ascii_lowercase();
    // A status is only in the adapter's label, before the first `": "`. A
    // "402" inside a JSON body is upstream text, not this response's status.
    let head = lower.split_once(": ").map_or(lower.as_str(), |(head, _)| head);
    let status = status.or_else(|| status_in_head(head));
    let code = gateway_code(&lower);
    let retry_after_ms = retry_after
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .or_else(|| named_reset(&message).map(|duration| duration.as_millis() as u64));

    let kind = if let Some(fault) = crate::provider::classify_transport(error) {
        if fault.holds() {
            FailureKind::Transport
        } else {
            FailureKind::Request
        }
    } else if lower.contains("hosted outside europe") || lower.contains("settings/privacy#regions") {
        FailureKind::Region
    } else if lower.contains("entitlementerror") {
        // A meter's 403 entitlement error says the usage endpoint is not
        // enabled for this key; the model row itself is still eligible.
        FailureKind::Upstream
    } else if is_upstream(&lower)
        || matches!(status, Some(500..=599))
        || code.as_deref().is_some_and(|code| {
            matches!(code, "server_error" | "upstream_error" | "overloaded_error")
        })
    {
        // The gateway's own upstream failed (measured: 45 such 400s named
        // `trace_id`, a value this engine never sends, and the same stored
        // body answered 200 on the next route). No cooldown, still a hop.
        FailureKind::Upstream
    } else if is_request_fault(&lower) {
        FailureKind::Request
    } else if is_balance(&lower, status) {
        FailureKind::Balance
    } else if is_quota(&lower) {
        FailureKind::Quota
    } else if status == Some(429) {
        FailureKind::RateLimit
    } else if status == Some(401) || status == Some(403) {
        FailureKind::Auth
    } else {
        FailureKind::Request
    };

    Failure {
        route_id: route_id.to_owned(),
        kind,
        status,
        code,
        retry_after_ms,
        message: message.chars().take(400).collect(),
    }
}

/// The route-owned question: should the health table park this row? It is the
/// inverse of "this answer is the request's own fault"; a region block and an
/// exhausted account are route facts, a gateway upstream fault is not. Kept
/// public for the routing tests, which ask it directly.
#[cfg(test)]
pub(crate) fn is_route_refusal(error: &crate::Error, status: Option<u16>) -> bool {
    classify_failure(error, status, None, "").kind.cools_route()
}

/// Kept for the pre-existing tests; it calls the one classifier. A plain 429
/// is **not** a quota refusal: it is a rate limit on this row (see
/// `FailureKind::advances_chain`).
pub(crate) fn is_quota_refusal(error: &crate::Error) -> bool {
    matches!(
        classify_failure(error, None, None, "").kind,
        FailureKind::Balance | FailureKind::Quota
    )
}

/// Kept for the pre-existing tests; it calls the one classifier.
pub(crate) fn should_hand_over(error: &crate::Error, on_fallback: bool) -> bool {
    let failure = classify_failure(error, None, None, "");
    failure.kind.advances_chain()
        || (on_fallback
            && failure.kind == FailureKind::Request
            && is_rejected_request(&failure.message))
}

/// The single decision. `retry_same_group` is the loop's "stay on this row";
/// `Divert`/`Hold`/`Terminal` end the walk into another path.
pub(crate) fn decide(failure: &Failure, context: &DecisionContext<'_>) -> Decision {
    if context.cancellation || context.emitted {
        return Decision::outcome(DecisionOutcome::Terminal);
    }
    match failure.kind {
        FailureKind::Transport => Decision {
            outcome: DecisionOutcome::RetrySameGroup,
            target: Some(failure.route_id.clone()),
            hold_until_ms: None,
            // The network hold owns its own backoff.
            wait_ms: None,
        },
        FailureKind::RateLimit => rate_limit_decision(failure, context),
        FailureKind::Balance
        | FailureKind::Quota
        | FailureKind::Auth
        | FailureKind::Region
        | FailureKind::Upstream => {
            if let Some(next) = next_available(context) {
                return Decision {
                    outcome: DecisionOutcome::RetrySameGroup,
                    target: Some(next),
                    hold_until_ms: None,
                    wait_ms: None,
                };
            }
            exhausted_decision(context)
        }
        FailureKind::Request => {
            // A rejected request on a row this turn already handed over from
            // hops at once: the route is the owner's last resort and the body
            // may still serve elsewhere. It never cools a row.
            if context.on_fallback && is_rejected_request(&failure.message) {
                return next_available(context).map_or_else(
                    || Decision::outcome(DecisionOutcome::Terminal),
                    |next| Decision {
                        outcome: DecisionOutcome::RetrySameGroup,
                        target: Some(next),
                        hold_until_ms: None,
                        wait_ms: None,
                    },
                );
            }
            Decision::outcome(DecisionOutcome::Terminal)
        }
        FailureKind::NoRoute => exhausted_decision(context),
    }
}

/// A plain 429 stays on the row that answered it. The wait honours the
/// provider's `Retry-After` when it is short, otherwise it backs off 2 s → 4 s
/// → 8 s with jitter so a hundred children do not retry in lockstep. After
/// `MAX_RATE_LIMIT_RETRIES` attempts on that row — about half a minute of
/// waiting — the burst has not cleared, so the turn moves on like a route
/// refusal. A hint longer than the contract's bound is a capacity fact, not a
/// rate limit, and hops at once.
fn rate_limit_decision(failure: &Failure, context: &DecisionContext<'_>) -> Decision {
    let hint = failure.retry_after_ms;
    if hint.is_some_and(|wait| wait > MAX_RATE_LIMIT_WAIT_MS) {
        return hop_or_exhausted(context);
    }
    // Measured 2026-12-11: OpenCode answers a capped account with a 429 whose
    // body names the exhausted window ("GoUsageLimitError ... usage limit
    // reached (monthly, resets in 8d 8h)"). That is a capacity fact about the
    // account, not a burst: retrying the same row for ~30 s only delays the
    // hand-over and, with five accounts, ends as "no configured route". A
    // refusal that names its own reset hops at once, like any quota.
    if is_quota(&failure.message.to_ascii_lowercase()) {
        return hop_or_exhausted(context);
    }
    if context.rate_attempt >= MAX_RATE_LIMIT_RETRIES {
        tracing::warn!(
            route = %failure.route_id,
            attempts = context.rate_attempt,
            "the same row is still rate limiting after every retry; moving on"
        );
        return hop_or_exhausted(context);
    }
    let base = hint.unwrap_or_else(|| rate_backoff_ms(context.rate_attempt));
    Decision {
        outcome: DecisionOutcome::RetrySameGroup,
        target: Some(failure.route_id.clone()),
        hold_until_ms: None,
        wait_ms: Some(base.saturating_add(jitter_ms(&failure.route_id))),
    }
}

fn hop_or_exhausted(context: &DecisionContext<'_>) -> Decision {
    if let Some(next) = next_available(context) {
        return Decision {
            outcome: DecisionOutcome::RetrySameGroup,
            target: Some(next),
            hold_until_ms: None,
            wait_ms: None,
        };
    }
    exhausted_decision(context)
}

/// 2 s, 4 s, 8 s, then 8 s: a burst of 60-100 calls/min clears in seconds, so
/// the first waits are short and the last is capped.
fn rate_backoff_ms(attempt: u32) -> u64 {
    let steps = attempt.min(3);
    DEFAULT_RATE_LIMIT_WAIT_MS.saturating_mul(1 << steps).min(8000)
}

/// Up to 250 ms of jitter from the row id, so a burst of 429s spreads out.
fn jitter_ms(route_id: &str) -> u64 {
    route_id
        .bytes()
        .fold(0u64, |hash, byte| {
            hash.wrapping_mul(31).wrapping_add(u64::from(byte))
        })
        .wrapping_mul(7919)
        % 250
}

/// The earliest instant any row in the remaining chain can serve. A row with
/// no cooldown but a live probe lease is *not* available: it is held by
/// another turn and gets a `hold` decision, never a re-probe.
pub(crate) fn earliest_reset(context: &DecisionContext<'_>) -> Option<u64> {
    let mut earliest = None;
    for route in context.chain.iter().skip(context.cursor) {
        let availability = (context.cooldowns)(route, context.now_ms);
        if let Some(until) = availability.at_ms(context.now_ms) {
            earliest = Some(earliest.map_or(until, |current: u64| current.min(until)));
        }
    }
    earliest
}

fn next_available(context: &DecisionContext<'_>) -> Option<String> {
    let index = context
        .chain
        .iter()
        .position(|route| route == context.route_id)?;
    context
        .chain
        .iter()
        .enumerate()
        .skip(index + 1)
        .find(|(_, route)| (context.cooldowns)(route, context.now_ms).at_ms(context.now_ms).is_none())
        .map(|(_, route)| route.clone())
}

/// The hop when the only thing blocking the next row is the meter. Measured
/// 2026-12-11: every OpenCode account but one read "monthly 100%" from the
/// meter, that one answered 200 on a live call, and the turn ended "no
/// configured route" instead of trying it. A meter reading is a cached
/// opinion; the provider's own answer to a real call replaces it. Only a
/// cooling row is handed over here: a row reserved by another turn's probe
/// lease is never double-probed, and a row with no cooldown is `next_available`'s.
pub(crate) fn next_meter_blocked(context: &DecisionContext<'_>) -> Option<String> {
    let index = context
        .chain
        .iter()
        .position(|route| route == context.route_id)?;
    context
        .chain
        .iter()
        .enumerate()
        .skip(index + 1)
        .find(|(_, route)| {
            let availability = (context.cooldowns)(route, context.now_ms);
            availability.metered
                && availability.cooling_until_ms.is_some()
                && availability.probe_reserved_until_ms.is_none()
        })
        .map(|(_, route)| route.clone())
}

fn exhausted_decision(context: &DecisionContext<'_>) -> Decision {
    let cap = context.now_ms.saturating_add(EXHAUSTION_HOLD_CAP_MS);
    let until = earliest_reset(context).map(|reset| reset.min(cap));
    if let Some(rescue) = context.rescue {
        let available = (context.cooldowns)(rescue, context.now_ms);
        if !context.attempts.iter().any(|route| route == rescue)
            && available.at_ms(context.now_ms).is_none()
        {
            return Decision {
                outcome: DecisionOutcome::Divert,
                target: Some(rescue.to_owned()),
                hold_until_ms: None,
                wait_ms: None,
            };
        }
    }
    // Nothing has no cooldown. Before ending or holding the turn, spend one
    // attempt on a row the METER alone is holding back: a cached reading is not
    // the provider's answer, and one live call settles it (2026-12-11: a key
    // reading "monthly 100%" answered 200 while the turn ended "no route").
    if let Some(next) = next_meter_blocked(context) {
        if !context.attempts.iter().any(|route| route == &next) {
            tracing::info!(
                route = %next,
                "every row is metered out; probing this one instead of ending the turn"
            );
            return Decision {
                outcome: DecisionOutcome::RetrySameGroup,
                target: Some(next),
                hold_until_ms: None,
                wait_ms: None,
            };
        }
    }
    if let Some(until) = until {
        Decision {
            outcome: DecisionOutcome::Hold,
            target: None,
            hold_until_ms: Some(until),
            wait_ms: None,
        }
    } else {
        Decision::outcome(DecisionOutcome::Terminal)
    }
}

/// The longest one turn waits for a cooldown to end before ending with a named
/// reason (contract `EXHAUSTION_HOLD_CAP_MS`).
pub(crate) const EXHAUSTION_HOLD_CAP_MS: u64 = 900_000;

/// Masks credential shapes before a provider answer reaches a log line. The
/// engine's rule (I7/D8): no key value in owner text, events or logs.
pub(crate) fn redact_secrets(text: &str) -> String {
    const PREFIXES: [&str; 5] = ["oc_sk_", "oc_sk-", "sk-", "Bearer ", "api_key="];
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        let hit = PREFIXES
            .iter()
            .filter_map(|prefix| rest.find(prefix).map(|at| (at, *prefix)))
            .min_by_key(|(at, _)| *at);
        let Some((at, prefix)) = hit else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..at + prefix.len()]);
        let tail = &rest[at + prefix.len()..];
        let token_len = tail
            .bytes()
            .take_while(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            .count();
        if token_len < 8 {
            rest = tail;
            continue;
        }
        let token = &tail[..token_len];
        out.push_str("…");
        out.push_str(&token[token.len() - 2..]);
        rest = &tail[token_len..];
    }
    out
}

/// One line for every terminal path, so a refusal is never invisible again
/// (F15: the provider's own answer was replaced by the cooling list and never
/// logged, which is why the cause stayed unknown for a whole day).
pub(crate) fn log_terminal(reason: &str, call_id: &str, error: &crate::Error) {
    let original = redact_secrets(&error.to_string());
    tracing::warn!(
        call_id = %call_id,
        reason = %reason,
        original_error = %original,
        "turn ended; the provider's own answer is recorded here"
    );
}

fn status_in_head(head: &str) -> Option<u16> {
    ["402", "429", "401", "403", "400", "500", "502", "503"]
        .into_iter()
        .find(|code| crate::provider::route_health::status_token(head, code))
        .and_then(|code| code.parse().ok())
}

fn gateway_code(lower: &str) -> Option<String> {
    const KEYS: [&str; 6] = [
        "\"type\":\"",
        "\"code\":\"",
        "GoUsageLimitError",
        "insufficient_balance",
        "enforced_spend_limit_reached",
        "CreditLimitExceeded",
    ];
    for key in KEYS {
        let Some(start) = lower.find(key) else { continue };
        let value = &lower[start + key.len()..];
        if key.starts_with('"') {
            let end = value.find('"').unwrap_or(value.len().min(48));
            return Some(value[..end].to_owned());
        }
        return Some(key.to_owned());
    }
    None
}

fn is_request_fault(lower: &str) -> bool {
    [
        "invalid parameter value",
        "invalid_request_error",
        "prompt is too long",
        "context length",
        "must be followed by",
        "tool_call_id",
        "unsupported parameter",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        || is_upstream(lower)
}

fn is_upstream(lower: &str) -> bool {
    crate::provider::is_upstream_fault(lower)
}

fn is_balance(lower: &str, status: Option<u16>) -> bool {
    status == Some(402)
        || [
            "insufficient balance",
            "insufficient_quota",
            "insufficient credit",
            "credit balance",
            "out of credit",
            "no credits",
            "billing_hard_limit",
            "payment required",
            "creditlimitexceeded",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
}

/// An exhausted window, not a burst: the provider names a Go usage-limit or
/// quota class, or a reset window. A bare 429 ("slow down", "rate limit
/// exceeded") is a `RateLimit` and never lands here.
fn is_quota(lower: &str) -> bool {
    lower.contains("gousagelimiterror")
        || lower.contains("usage limit reached")
        || lower.contains("quota exceeded")
        || lower.contains("insufficient_quota")
        || lower.contains("resets in ")
        || lower.contains("enforced_spend_limit_reached")
}

fn is_rejected_request(message: &str) -> bool {
    crate::run::model_cycle::is_rejected_request(message)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn free_cooldowns(_route: &str, _now: u64) -> RouteAvailability {
        RouteAvailability::AVAILABLE
    }

    fn context<'a>(
        route: &'a str,
        chain: &'a [String],
        rescue: Option<&'a str>,
        attempts: &'a [String],
        now_ms: u64,
    ) -> DecisionContext<'a> {
        DecisionContext {
            route_id: route,
            chain,
            cursor: 0,
            cooldowns: &free_cooldowns,
            rescue,
            attempts,
            now_ms,
            emitted: false,
            cancellation: false,
            on_fallback: false,
            rate_attempt: 0,
        }
    }

    #[test]
    fn a_402_after_a_network_blip_is_a_balance_failure_and_advances() {
        let message = "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance. Top up at https://opencode.ai/console/x\"}}";
        let failure = classify_failure(
            &crate::Error::Provider(message.into()),
            Some(402),
            None,
            "go-1",
        );
        assert_eq!(failure.kind, FailureKind::Balance);
        assert_eq!(failure.status, Some(402));
        let chain = vec!["go-1".to_string()];
        let attempts = vec!["go-1".to_string()];
        let decision = decide(&failure, &context("go-1", &chain, None, &attempts, 1_000_000));
        assert_ne!(decision.outcome, DecisionOutcome::RetrySameGroup);
        let health = crate::provider::RouteHealth::new();
        assert!(
            health.refused("go-1", message, 1_000_000).is_some(),
            "a balance answer must arm the route cooldown"
        );
    }

    #[test]
    fn a_429_with_retry_after_is_rate_limit() {
        let failure = classify_failure(
            &crate::Error::Provider("OpenAI Chat 429 Too Many Requests: slow down".into()),
            Some(429),
            None,
            "go-2",
        );
        assert_eq!(failure.kind, FailureKind::RateLimit);
        assert_eq!(failure.status, Some(429));
        // The adapter's own Retry-After header is still parsed and used.
        let header = classify_failure(
            &crate::Error::Provider("OpenAI Chat 429 Too Many Requests: slow down".into()),
            Some(429),
            Some(Duration::from_secs(30)),
            "go-2",
        );
        assert_eq!(header.retry_after_ms, Some(30_000));
        let chain = vec!["go-2".to_string(), "go-3".to_string()];
        let attempts = vec!["go-2".to_string()];
        let decision = decide(&header, &context("go-2", &chain, None, &attempts, 1_000_000));
        assert_eq!(decision.outcome, DecisionOutcome::RetrySameGroup);
        assert_eq!(
            decision.target.as_deref(),
            Some("go-2"),
            "a rate limit stays on the row that answered, never hops"
        );
        let wait = decision.wait_ms.expect("a rate-limit retry names its wait");
        assert!((30_000..=30_250).contains(&wait), "{wait}");
    }

    /// F15: 60-100 calls/min make the only live Go row answer a bare 429. The
    /// old policy hopped, found nothing live and ended the turn as if every
    /// account were exhausted. The same row must be retried after a short wait.
    #[test]
    fn a_bare_429_on_the_only_live_row_is_retried_on_that_row() {
        let failure = classify_failure(
            &crate::Error::Provider("OpenAI Chat 429 Too Many Requests: rate limit exceeded".into()),
            Some(429),
            None,
            "go-4",
        );
        assert_eq!(failure.kind, FailureKind::RateLimit);
        assert!(!failure.kind.cools_route(), "a rate limit is not exhaustion");
        let chain = vec!["go-4".to_string()];
        let attempts = vec!["go-4".to_string()];
        let decision = decide(&failure, &context("go-4", &chain, None, &attempts, 1_000_000));
        assert_eq!(decision.outcome, DecisionOutcome::RetrySameGroup);
        assert_eq!(decision.target.as_deref(), Some("go-4"));
        let wait = decision.wait_ms.expect("the retry waits");
        assert!(
            (DEFAULT_RATE_LIMIT_WAIT_MS..DEFAULT_RATE_LIMIT_WAIT_MS + 250).contains(&wait),
            "default a few seconds with jitter: {wait}"
        );
        assert!(!should_hand_over(
            &crate::Error::Provider(
                "OpenAI Chat 429 Too Many Requests: rate limit exceeded".into()
            ),
            true
        ));
    }

    /// F16(b): the runtime path handed `route_health::refused` a
    /// `Error::to_string()` ("provider error: OpenAI Chat 429 ..."). With the
    /// adapter label after the wrapper, the status head read "provider error"
    /// and the answer was never classified. The exact production string must
    /// still classify.
    #[test]
    fn the_display_wrapped_provider_error_still_classifies_its_status() {
        let raw = "OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Rate limit exceeded. Please try again later.\"}}";
        let wrapped = format!("provider error: {raw}");
        // Both shapes, through the same function the live path uses.
        for text in [raw.to_string(), wrapped] {
            let failure = classify_failure(&crate::Error::Provider(text.clone()), None, None, "go-4");
            assert_eq!(
                failure.kind,
                FailureKind::RateLimit,
                "a wrapped display string must still classify: {text}"
            );
            assert_eq!(failure.status, Some(429), "{text}");
            assert!(!failure.kind.cools_route(), "a burst does not park the row: {text}");
        }
        // The route-health path takes the display string; it must arm nothing.
        let health = crate::provider::RouteHealth::new();
        assert_eq!(
            health.refused("go-4", &format!("provider error: {raw}"), 1_000_000),
            None,
            "a rate limit never cools the only live row"
        );
    }

    /// The exact body Go 4 answered 60 times under burst load.
    #[test]
    fn the_go4_burst_body_is_a_short_rate_limit_returned_to_the_same_row() {
        let message = "provider error: OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Rate limit exceeded. Please try again later.\"}}";
        let failure = classify_failure(
            &crate::Error::Provider(message.into()),
            None,
            None,
            "go-4",
        );
        assert_eq!(failure.kind, FailureKind::RateLimit);
        let chain = vec!["go-4".to_string()];
        let decision = decide(&failure, &context("go-4", &chain, None, &[], 1_000_000));
        assert_eq!(decision.outcome, DecisionOutcome::RetrySameGroup);
        assert_eq!(decision.target.as_deref(), Some("go-4"));
        let wait = decision.wait_ms.expect("the retry waits");
        assert!((DEFAULT_RATE_LIMIT_WAIT_MS..=DEFAULT_RATE_LIMIT_WAIT_MS + 250).contains(&wait), "{wait}");
        // A quota 429 with an exposed window keeps the hop behaviour.
        let quota = classify_failure(
            &crate::Error::Provider(
                "provider error: OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"GoUsageLimitError\",\"message\":\"OpenCode Go usage limit reached (5-hour, resets in 48m)\"}}".into(),
            ),
            None,
            None,
            "go-1",
        );
        assert_eq!(quota.kind, FailureKind::Quota);
        let chain = vec!["go-1".to_string(), "go-2".to_string()];
        let decision = decide(&quota, &context("go-1", &chain, None, &[], 1_000_000));
        assert_eq!(decision.outcome, DecisionOutcome::RetrySameGroup);
        assert_eq!(decision.target.as_deref(), Some("go-2"), "a quota window hops");
    }

    /// Measured 2026-12-11: OpenCode answers a capped account with a 429 whose
    /// body names the exhausted window ("GoUsageLimitError ... usage limit
    /// reached (monthly, resets in 8d 8h)"). The engine retried that same row
    /// six or seven times before handing over, then ended "no configured
    /// route" while another account had quota. A 429 that names its own reset
    /// is a capacity fact and must hop on the first answer.
    #[test]
    fn a_429_that_names_its_reset_hops_at_once_instead_of_retrying() {
        let failure = classify_failure(
            &crate::Error::Provider(
                "provider error: OpenAI Chat 429 Too Many Requests: {\"type\":\"error\",\"error\":{\"type\":\"GoUsageLimitError\",\"message\":\"OpenCode Go usage limit reached (monthly, resets in 8d 8h)\"}}".into(),
            ),
            Some(429),
            None,
            "go-1",
        );
        assert_eq!(
            failure.kind,
            FailureKind::Quota,
            "an OpenCode usage-limit body is a quota fact, not a burst"
        );
        let chain = vec!["go-1".to_string(), "go-2".to_string()];
        // First attempt, no retries spent: it must already target the next row.
        let context = context("go-1", &chain, None, &[], 1_000_000);
        let decision = decide(&failure, &context);
        assert_eq!(decision.outcome, DecisionOutcome::RetrySameGroup);
        assert_eq!(
            decision.target.as_deref(),
            Some("go-2"),
            "a named reset hops on the first answer, never six retries on the same account"
        );
        assert_eq!(decision.wait_ms, None, "a hop is immediate; no burst backoff");
    }

    /// Measured 2026-12-11: every OpenCode account but one read "monthly 100%"
    /// from the meter, that one answered 200 on a live call, and the turn ended
    /// "no configured route". A metered row must be tried once before a turn
    /// fails; the provider's own answer replaces the cached reading.
    #[test]
    fn a_meter_blocked_row_is_probed_before_the_turn_ends() {
        let chain = vec!["go-1".to_string(), "go-2".to_string()];
        let now = 1_000_000u64;
        let cooldowns = |route: &str, now_ms: u64| {
            if route == "go-2" {
                RouteAvailability {
                    cooling_until_ms: Some(now_ms + 6 * 24 * 60 * 60_000),
                    probe_reserved_until_ms: None,
                    metered: true,
                }
            } else {
                RouteAvailability::AVAILABLE
            }
        };
        let attempts: Vec<String> = Vec::new();
        let context = DecisionContext {
            route_id: "go-1",
            chain: &chain,
            cursor: 0,
            cooldowns: &cooldowns,
            rescue: None,
            attempts: &attempts,
            now_ms: now,
            emitted: false,
            cancellation: false,
            on_fallback: false,
            rate_attempt: 0,
        };
        let quota = classify_failure(
            &crate::Error::Provider(
                "provider error: OpenAI Chat 429 Too Many Requests: usage limit reached (monthly, resets in 8d 8h)".into(),
            ),
            Some(429),
            None,
            "go-1",
        );
        let decision = decide(&quota, &context);
        assert_eq!(decision.outcome, DecisionOutcome::RetrySameGroup);
        assert_eq!(
            decision.target.as_deref(),
            Some("go-2"),
            "a metered-out row is tried once instead of ending the turn"
        );
        // Once it has been tried, the same state must not loop on it.
        let tried = vec!["go-2".to_string()];
        let after = DecisionContext { attempts: &tried, ..context };
        assert_ne!(
            decide(&quota, &after).target.as_deref(),
            Some("go-2"),
            "a row already tried this turn is not probed again"
        );
    }

    #[test]
    fn a_rate_limit_gives_up_on_the_row_after_its_retries() {
        let failure = classify_failure(
            &crate::Error::Provider(
                "provider error: OpenAI Chat 429 Too Many Requests: slow down".into(),
            ),
            None,
            None,
            "go-1",
        );
        let chain = vec!["go-1".to_string()];
        let mut context = context("go-1", &chain, None, &[], 1_000_000);
        context.rate_attempt = MAX_RATE_LIMIT_RETRIES;
        // No other row and no deadline: one honest terminal, never a hop loop.
        assert_eq!(decide(&failure, &context).outcome, DecisionOutcome::Terminal);
    }

    #[test]
    fn a_request_400_never_cools_a_route() {
        let message = "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"prompt is too long: 1002148 tokens > 1000000 maximum\"}}";
        let failure = classify_failure(
            &crate::Error::Provider(message.into()),
            Some(400),
            None,
            "go-1",
        );
        assert_eq!(failure.kind, FailureKind::Request);
        let health = crate::provider::RouteHealth::new();
        assert_eq!(health.refused("go-1", message, 1_000_000), None);
    }

    #[test]
    fn a_meter_403_entitlement_error_is_upstream_and_keeps_the_row_live() {
        let message = "OpenAI Chat 403 Forbidden: {\"error\":{\"type\":\"EntitlementError\",\"message\":\"no entitlement for usage endpoint\"}}";
        let failure = classify_failure(
            &crate::Error::Provider(message.into()),
            Some(403),
            None,
            "go-1",
        );
        assert_eq!(failure.kind, FailureKind::Upstream);
        let health = crate::provider::RouteHealth::new();
        assert_eq!(health.refused("go-1", message, 1_000_000), None);
    }

    #[test]
    fn an_unknown_answer_fails_closed_as_a_request_fault() {
        let failure = classify_failure(
            &crate::Error::Provider("unrecognised provider answer".into()),
            None,
            None,
            "go-1",
        );
        assert_eq!(failure.kind, FailureKind::Request);
        assert!(!failure.kind.cools_route());
    }

    #[test]
    fn a_reserved_row_is_held_not_called() {
        let chain = vec!["go-1".to_string(), "go-2".to_string()];
        let attempts = vec!["go-1".to_string()];
        let failure = classify_failure(
            &crate::Error::Provider("OpenAI Chat 402 Payment Required: insufficient balance".into()),
            Some(402),
            None,
            "go-1",
        );
        let mut context = context("go-1", &chain, None, &attempts, 1_000_000);
        let reserved = |_route: &str, _now: u64| RouteAvailability {
            cooling_until_ms: None,
            probe_reserved_until_ms: Some(1_030_000),
            metered: false,
        };
        context.cooldowns = &reserved;
        let decision = decide(&failure, &context);
        assert_eq!(decision.outcome, DecisionOutcome::Hold);
        assert_eq!(decision.hold_until_ms, Some(1_030_000));
    }

    #[test]
    fn an_exhausted_chain_diverts_once_to_the_configured_rescue() {
        let chain = vec!["go-1".to_string(), "go-2".to_string()];
        let attempts = vec!["go-1".to_string(), "go-2".to_string()];
        let failure = classify_failure(
            &crate::Error::Provider("no configured route".into()),
            None,
            None,
            "go-1",
        );
        let mut failure = failure;
        failure.kind = FailureKind::NoRoute;
        let mut context = context("go-1", &chain, Some("rescue"), &attempts, 1_000_000);
        let cooling = |_route: &str, _now: u64| RouteAvailability {
            cooling_until_ms: Some(1_500_000),
            probe_reserved_until_ms: None,
            metered: false,
        };
        let available = |route: &str, _now: u64| {
            if route == "rescue" {
                RouteAvailability::AVAILABLE
            } else {
                RouteAvailability {
                    cooling_until_ms: Some(1_500_000),
                    probe_reserved_until_ms: None,
                    metered: false,
                }
            }
        };
        context.cooldowns = &available;
        let decision = decide(&failure, &context);
        assert_eq!(decision.outcome, DecisionOutcome::Divert);
        assert_eq!(decision.target.as_deref(), Some("rescue"));
        let _ = cooling;
    }

    #[test]
    fn a_cooling_rescue_is_never_called() {
        let chain = vec!["go-1".to_string()];
        let attempts = vec!["go-1".to_string()];
        let mut failure = classify_failure(
            &crate::Error::Provider("x".into()),
            None,
            None,
            "go-1",
        );
        failure.kind = FailureKind::NoRoute;
        let mut context = context("go-1", &chain, Some("rescue"), &attempts, 1_000_000);
        let cooling = |_route: &str, _now: u64| RouteAvailability {
            cooling_until_ms: Some(1_200_000),
            probe_reserved_until_ms: None,
            metered: false,
        };
        context.cooldowns = &cooling;
        let decision = decide(&failure, &context);
        assert_eq!(decision.outcome, DecisionOutcome::Hold);
        assert_eq!(decision.hold_until_ms, Some(1_200_000));
    }

    #[test]
    fn an_exhaustion_hold_is_capped_at_fifteen_minutes() {
        let chain = vec!["go-1".to_string()];
        let attempts = vec!["go-1".to_string()];
        let mut failure = classify_failure(&crate::Error::Provider("x".into()), None, None, "go-1");
        failure.kind = FailureKind::NoRoute;
        let mut context = context("go-1", &chain, None, &attempts, 1_000_000);
        let far = |_route: &str, _now: u64| RouteAvailability {
            cooling_until_ms: Some(1_000_000 + 58 * 60 * 60 * 1000),
            probe_reserved_until_ms: None,
            metered: false,
        };
        context.cooldowns = &far;
        let decision = decide(&failure, &context);
        assert_eq!(decision.outcome, DecisionOutcome::Hold);
        assert_eq!(
            decision.hold_until_ms,
            Some(1_000_000 + EXHAUSTION_HOLD_CAP_MS)
        );
    }

    #[test]
    fn a_cancelled_turn_is_terminal() {
        let chain = vec!["go-1".to_string()];
        let failure = classify_failure(&transport_error(), None, None, "go-1");
        let mut context = context("go-1", &chain, None, &[], 1_000_000);
        context.cancellation = true;
        assert_eq!(
            decide(&failure, &context).outcome,
            DecisionOutcome::Terminal
        );
    }

    #[test]
    fn credentials_are_masked_before_a_log_line() {
        let text = "OpenAI Chat 401 Unauthorized: key oc_sk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA and sk-bbbbbbbbbbbbbbbbbbbbbb rejected";
        let redacted = redact_secrets(text);
        assert!(!redacted.contains("oc_sk_AAAA"), "{redacted}");
        assert!(!redacted.contains("bbbbbbbbbb"), "{redacted}");
        assert!(redacted.contains("oc_sk_…AA"), "{redacted}");
        assert!(redacted.contains("Chat 401"), "{redacted}");
    }

    fn transport_error() -> crate::Error {
        crate::Error::Provider(
            "provider stream transport failed while reading the response body: connection reset"
                .into(),
        )
    }
}
