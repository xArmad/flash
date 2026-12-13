//! Per-route health: a model row that refused for a reason the route owns
//! (balance, quota window, privacy region, revoked key) is put in cooldown,
//! and the hand-over chain skips it instead of spending a round trip on the
//! same refusal on every turn.
//!
//! Measured 2026-11-18: the first Go account answered 402 "Insufficient
//! balance" 847 times in one hour, once per call, always immediately before
//! the hand-over; the second Go account answered 429 "resets in 48m" 392 times
//! in sixteen minutes; the direct route answered 402 371 times in one hour.
//! None of those refusals could succeed on a retry, and none of them changed
//! within the turn.
//!
//! The state is deliberately small and lives in the process: a route is either
//! live, cooling until an instant, or (once the instant passes) being probed by
//! exactly one turn. A route-fault refusal re-arms the cooldown; the first
//! successful event clears it. A request fault (a malformed field the provider
//! names, an oversized prompt) is not a route fault and never cools a row:
//! `[InvalidParameter] ... trace_id` hit a healthy Go route 45 times and the
//! route was serving 200s in between.

use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use crate::Error;

/// How long a single turn may hold the half-open probe. A probe that is
/// abandoned (client gone) must not keep every other turn out of the route.
const PROBE_LEASE: Duration = Duration::from_secs(30);
/// Bounds on every cooldown, parsed or defaulted. A provider that says
/// "resets in 3d" still gets retried the same day; a provider that says
/// "resets in 2s" still costs at most one refusal per ten seconds.
const MIN_COOLDOWN: Duration = Duration::from_secs(10);
const MAX_COOLDOWN: Duration = Duration::from_secs(6 * 60 * 60);

/// The prefix of the one message a turn returns when no configured route can
/// serve it. `run::model_cycle::is_rejected_request` reads it so this failure
/// is not retried eight times, five seconds apart.
pub(crate) const ALL_ROUTES_COOLING_PREFIX: &str = "no configured route can serve this request";

pub(crate) fn is_fail_fast(message: &str) -> bool {
    message.starts_with(ALL_ROUTES_COOLING_PREFIX)
}

/// The gateway's own upstream failed rather than refusing the request: the
/// same body can be served by another route. Measured 2026-11-18: a Go row
/// answered 400 `{"type":"server_error","message":"Upstream request failed:
/// [InvalidParameter] ... trace_id: <random>"}`, a value this engine never
/// sends, and the identical stored body answered 200 on a retry. The turn is
/// not the thing that failed, so it hops to the next route instead of ending.
pub(crate) fn is_upstream_fault(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    (lower.contains("\"type\":\"server_error\"") || lower.contains("upstream request failed"))
        && !lower.contains("hosted outside europe")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CooldownClass {
    /// 402 / "Insufficient balance": needs the owner to top up.
    Balance,
    /// 429 "usage limit reached (5-hour, resets in 48m)": the window reopens.
    Quota,
    /// The org's privacy region blocks the model: needs the owner's console.
    Region,
    /// 401/403: the key cannot serve this route until it is replaced.
    Auth,
    /// A plain 429 without a quota class: short, so a burst does not hammer.
    RateLimit,
}

impl CooldownClass {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Balance => "balance",
            Self::Quota => "quota",
            Self::Region => "region",
            Self::Auth => "auth",
            Self::RateLimit => "rate limit",
        }
    }

    /// The inverse of `label`, for a table read back from disk. An unknown
    /// label is `None`, so a stale schema cannot cool a healthy row.
    fn from_label(label: &str) -> Option<Self> {
        match label {
            "balance" => Some(Self::Balance),
            "quota" => Some(Self::Quota),
            "region" => Some(Self::Region),
            "auth" => Some(Self::Auth),
            "rate limit" => Some(Self::RateLimit),
            _ => None,
        }
    }

    /// Bounded default when the provider names no reset time.
    fn default_cooldown(self) -> Duration {
        match self {
            // A dry balance and a revoked key change only when the owner acts.
            Self::Balance => Duration::from_secs(30 * 60),
            Self::Auth => Duration::from_secs(30 * 60),
            // A Go quota window is five hours, but the provider normally
            // states the remainder; fifteen minutes is the floor.
            Self::Quota => Duration::from_secs(15 * 60),
            // A region block is an OWNER SETTING, not a capacity problem: it clears
            // the moment they save the console page, and nothing about the route
            // changes until then. An hour (the old value) meant a chat sat in
            // "Planning next moves" for up to 60 minutes AFTER the setting was
            // fixed - the owner's own words: "that's too fucking long, unstuck it
            // now". A short probe interval costs one refused request; a long one
            // costs the owner an hour of a dead product.
            Self::Region => Duration::from_secs(30),
            Self::RateLimit => Duration::from_secs(60),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Cooldown {
    pub(crate) class: CooldownClass,
    /// Unix ms at which the route may be probed again.
    pub(crate) until_ms: u64,
    /// The provider's own words, shortened for the fail-fast message and the
    /// route-health table.
    pub(crate) message: String,
    /// Where the instant came from: a refusal's reset text, the meter, or the
    /// class default. The meter outranks the default; explicit reset text in a
    /// refusal outranks both (it is the provider's answer to this exact call,
    /// not a forecast).
    pub(crate) source: CooldownSource,
    /// A meter-derived cooldown has no half-open probe: the meter names the
    /// exact instant a window reopens, and a probe before it is a guaranteed
    /// refusal (the owner, 2026-11-18: "if you already know the limits are
    /// exhausted and you know when it'll be back, why would you keep retrying
    /// Go 1?").
    pub(crate) probes: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CooldownSource {
    /// The provider's refusal carried its own reset ("resets in 48m").
    RefusalReset,
    /// The provider's refusal named no reset; the class default applied.
    Default,
    /// A free usage/balance meter said the row is out until then.
    Meter,
}

impl CooldownSource {
    /// The inverse of `label`, for a table read back from disk. An unknown
    /// label is treated as a refusal's instant — the conservative reading,
    /// which never clears on a forecast alone.
    pub(crate) fn from_label(label: &str) -> Self {
        match label {
            "default" => Self::Default,
            "meter" => Self::Meter,
            _ => Self::RefusalReset,
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::RefusalReset => "refusal",
            Self::Default => "default",
            Self::Meter => "meter",
        }
    }
}

#[derive(Clone, Debug, Default)]
struct RouteState {
    cooldown: Option<Cooldown>,
    /// Unix ms until which one turn owns the half-open probe.
    probe_until_ms: Option<u64>,
}

/// What a turn got when it asked for a route.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum RouteSlot {
    /// No cooldown: use it normally.
    Live,
    /// The cooldown expired and this turn owns the one probe.
    Probe,
    /// Still cooling; the turn must not call it.
    Cooling(Cooldown),
}

#[derive(Default)]
pub(crate) struct RouteHealth {
    routes: Mutex<HashMap<String, RouteState>>,
    /// The display label of every row this process has named. The owner table
    /// shows labels, never a bare 16-hex row id (D4); the label is read from
    /// `model_configs.display_name` by the turn that resolves a chain and is
    /// kept here only so the read-only route-health endpoint can show it.
    labels: Mutex<HashMap<String, String>>,
}

impl RouteHealth {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Adopts the on-disk cooldown table. Called once when a turn resolves its
    /// chain, so a fresh process (an engine swap, a restart) starts knowing
    /// which accounts are dry instead of spending a 402 to find out again.
    pub(crate) fn restore(&self, stored: &std::collections::BTreeMap<String, crate::store::PersistedCooldown>, now_ms: u64) {
        if stored.is_empty() {
            return;
        }
        let mut routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (route, saved) in stored {
            // An expired entry is not restored: the next real request decides.
            if saved.until_ms <= now_ms {
                continue;
            }
            let Some(class) = CooldownClass::from_label(&saved.class) else {
                continue;
            };
            routes.insert(
                route.clone(),
                RouteState {
                    cooldown: Some(Cooldown {
                        class,
                        until_ms: saved.until_ms,
                        message: saved.message.clone(),
                        // A restart keeps the instant and the source the
                        // refusal had: a meter entry that comes back as a
                        // refusal would never be cleared by a fresh reading.
                        source: CooldownSource::from_label(&saved.source),
                        probes: saved.probes,
                    }),
                    probe_until_ms: None,
                },
            );
        }
    }

    /// The subset of the in-memory table worth writing down: an entry whose
    /// cooldown has not expired.
    pub(crate) fn persistable(
        &self,
        now_ms: u64,
    ) -> std::collections::BTreeMap<String, crate::store::PersistedCooldown> {
        let routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        routes
            .iter()
            .filter_map(|(route, state)| {
                let cooldown = state.cooldown.as_ref()?;
                (cooldown.until_ms > now_ms).then(|| {
                    (
                        route.clone(),
                        crate::store::PersistedCooldown {
                            class: cooldown.class.label().to_owned(),
                            until_ms: cooldown.until_ms,
                            message: cooldown.message.clone(),
                            source: cooldown.source.label().to_owned(),
                            probes: cooldown.probes,
                        },
                    )
                })
            })
            .collect()
    }

    /// Takes the route if it is live or if this caller wins the half-open
    /// probe. A cooling route stays cooling for everyone else while the probe
    /// is in flight.
    pub(crate) fn acquire(&self, route: &str, now_ms: u64) -> RouteSlot {
        let mut routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = routes.entry(route.to_owned()).or_default();
        match state.cooldown.clone() {
            None => RouteSlot::Live,
            // Still cooling: this arm must come first, or a no-probe meter
            // cooldown would read as live from the moment it was armed.
            Some(cooldown) if now_ms < cooldown.until_ms => RouteSlot::Cooling(cooldown),
            Some(cooldown) if !cooldown.probes => {
                // A meter named this exact instant: nothing may probe before
                // it, because the meter already answered the question.
                state.cooldown = None;
                tracing::info!(
                    route = %route,
                    "meter cooldown expired; route is live again"
                );
                RouteSlot::Live
            }
            Some(cooldown) => {
                if state.probe_until_ms.is_some_and(|until| now_ms < until) {
                    return RouteSlot::Cooling(cooldown);
                }
                state.probe_until_ms = Some(now_ms.saturating_add(PROBE_LEASE.as_millis() as u64));
                tracing::info!(
                    route = %route,
                    "route cooldown expired; one turn probes it"
                );
                RouteSlot::Probe
            }
        }
    }

    /// A route-fault refusal arms the cooldown. Returns the cooldown it armed,
    /// or `None` when the refusal was the request's fault and the route stays
    /// live. Transport failures never reach here (they keep their retries).
    pub(crate) fn refused(&self, route: &str, message: &str, now_ms: u64) -> Option<Cooldown> {
        let failure = crate::provider::classify_failure(
            &crate::Error::Provider(message.to_owned()),
            None,
            None,
            route,
        );
        let class = failure.kind.cooldown_class()?;
        let named_reset = failure
            .retry_after_ms
            .map(|millis| Duration::from_millis(millis));
        let from_reset = named_reset.is_some();
        let wait = named_reset
            .unwrap_or_else(|| class.default_cooldown())
            .clamp(MIN_COOLDOWN, MAX_COOLDOWN);
        let cooldown = Cooldown {
            class,
            until_ms: now_ms.saturating_add(wait.as_millis() as u64),
            message: shorten(message),
            source: if from_reset {
                CooldownSource::RefusalReset
            } else {
                CooldownSource::Default
            },
            probes: true,
        };
        let mut routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = routes.entry(route.to_owned()).or_default();
        state.cooldown = Some(cooldown.clone());
        state.probe_until_ms = None;
        tracing::warn!(
            route = %route,
            class = class.label(),
            wait_s = wait.as_secs(),
            until_ms = cooldown.until_ms,
            error = %cooldown.message,
            "route refused for a reason it owns; skipping it until the cooldown ends"
        );
        Some(cooldown)
    }

    /// A meter says the row is out until an instant. Overwrites whatever is
    /// there, because the meter is the freshest fact about capacity; a
    /// refusal's own reset text is still applied afterwards when it arrives.
    /// Returns whether the table changed.
    pub(crate) fn cool_until(
        &self,
        route: &str,
        class: CooldownClass,
        until_ms: u64,
        message: &str,
    ) -> bool {
        let mut routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = routes.entry(route.to_owned()).or_default();
        let unchanged = state.cooldown.as_ref().is_some_and(|current| {
            current.until_ms == until_ms
                && current.class == class
                && current.source == CooldownSource::Meter
        });
        if unchanged {
            return false;
        }
        state.cooldown = Some(Cooldown {
            class,
            until_ms,
            message: shorten(message),
            source: CooldownSource::Meter,
            probes: false,
        });
        state.probe_until_ms = None;
        true
    }

    /// A meter says the row is fine again. Only a meter-armed cooldown is
    /// removed: a refusal's own instant is the provider's answer to a real
    /// call and outranks a forecast. Returns whether anything changed.
    pub(crate) fn clear_meter_cooldown(&self, route: &str) -> bool {
        let mut routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(state) = routes.get_mut(route) else {
            return false;
        };
        let was_meter = state
            .cooldown
            .as_ref()
            .is_some_and(|cooldown| cooldown.source == CooldownSource::Meter);
        if !was_meter {
            return false;
        }
        state.cooldown = None;
        state.probe_until_ms = None;
        tracing::info!(route = %route, "meter says the route is available; cooldown cleared");
        true
    }

    /// A successful first event clears the route's cooldown, probe and all.
    /// Returns whether there was anything to clear, so the caller writes the
    /// table only when the disk differs from it.
    pub(crate) fn served(&self, route: &str) -> bool {
        let mut routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(state) = routes.get_mut(route) else {
            return false;
        };
        let was_cooling = state.cooldown.take().is_some();
        let was_probing = state.probe_until_ms.take().is_some();
        if was_cooling || was_probing {
            tracing::info!(route = %route, "route served a request; cooldown cleared");
        }
        if !was_cooling && !was_probing {
            routes.remove(route);
        }
        was_cooling
    }

    /// What the policy needs to know about one row right now, in the shape
    /// `failure::decide` reads. A row whose cooldown expired but whose probe
    /// lease another turn holds is reported as reserved, not available: it is
    /// waited on, never re-probed (I2's probe-lease race).
    pub(crate) fn availability(
        &self,
        route: &str,
        now_ms: u64,
    ) -> crate::provider::failure::RouteAvailability {
        let routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(state) = routes.get(route) else {
            return crate::provider::failure::RouteAvailability::AVAILABLE;
        };
        let Some(cooldown) = state.cooldown.as_ref() else {
            return crate::provider::failure::RouteAvailability::AVAILABLE;
        };
        if now_ms < cooldown.until_ms {
            return crate::provider::failure::RouteAvailability {
                cooling_until_ms: Some(cooldown.until_ms),
                probe_reserved_until_ms: None,
                metered: cooldown.source == CooldownSource::Meter,
            };
        }
        let reserved = state.probe_until_ms.filter(|until| now_ms < *until);
        crate::provider::failure::RouteAvailability {
            cooling_until_ms: None,
            probe_reserved_until_ms: reserved,
            metered: false,
        }
    }

    /// The cooldown a route is under right now, for messages and the table.
    pub(crate) fn cooling(&self, route: &str, now_ms: u64) -> Option<Cooldown> {
        let routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = routes.get(route)?;
        let cooldown = state.cooldown.clone()?;
        let probing = state.probe_until_ms.is_some_and(|until| now_ms < until);
        (now_ms < cooldown.until_ms || probing).then_some(cooldown)
    }

    /// Every route with state, for `GET /__byok-api__/api/route-health`.
    ///
    /// D4: an owner surface names a row by its display label, never by its
    /// 16-hex hash. A row this process has no label for (a direct caller of
    /// the table in a test, a row removed from `model_configs`) still appears,
    /// but its `label` is the generic phrase rather than the hash.
    pub(crate) fn snapshot(&self, now_ms: u64) -> Vec<serde_json::Value> {
        let routes = self
            .routes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let labels = self
            .labels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rows = routes
            .iter()
            .filter_map(|(route, state)| {
                let cooldown = state.cooldown.as_ref()?;
                let probing = state.probe_until_ms.is_some_and(|until| now_ms < until);
                let cooling = now_ms < cooldown.until_ms;
                let label = labels
                    .get(route)
                    .map(|label| label.trim().to_owned())
                    .filter(|label| !label.is_empty())
                    .unwrap_or_else(|| UNLABELLED_ROW.to_owned());
                Some(serde_json::json!({
                    // The hash stays for correlation with the engine log; the
                    // owner surface renders `label` and `until_local`.
                    "route": route,
                    "label": label,
                    "state": if cooling { "cooling" } else if probing { "probing" } else { "expired" },
                    "class": cooldown.class.label(),
                    "source": cooldown.source.label(),
                    "until_ms": cooldown.until_ms,
                    "until_local": absolute_local(cooldown.until_ms),
                    "remaining_ms": cooldown.until_ms.saturating_sub(now_ms),
                    "message": cooldown.message,
                }))
            })
            .collect::<Vec<_>>();
        rows.sort_by(|left, right| left["label"].as_str().cmp(&right["label"].as_str()));
        rows
    }

    /// Remembers the display label of a row this process resolved, so the
    /// owner-facing route table names it. Called once per chain, never per
    /// event; a blank label is ignored so a row is never named with nothing.
    pub(crate) fn remember_labels(&self, labels: &BTreeMap<String, String>) {
        if labels.is_empty() {
            return;
        }
        let mut known = self
            .labels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (route, label) in labels {
            let label = label.trim();
            if !label.is_empty() {
                known.insert(route.clone(), label.to_owned());
            }
        }
    }
}

/// The phrase a row is called when this process has no display label for it.
/// Never a hash: an owner surface must not print a 16-hex row id (D4).
pub(crate) const UNLABELLED_ROW: &str = "a configured model";

/// Every owner-visible string names a configured display label and an absolute
/// local reset; never a 16-hex row id and never "(live)" (D4). A row this turn
/// could not use says why it could not: cooling until a named instant,
/// reserved by another turn's probe lease, or unprobed.
pub(crate) fn format_route_failure(
    chain: &[String],
    health: &RouteHealth,
    labels: &BTreeMap<String, String>,
    now_ms: u64,
) -> Error {
    let rows = chain
        .iter()
        .map(|route| {
            let label = label_for(route, labels);
            match health.availability(route, now_ms) {
                crate::provider::failure::RouteAvailability {
                    cooling_until_ms: Some(until),
                    ..
                } => format!(
                    "{label} cooling until {} ({})",
                    absolute_local(until),
                    relative(until, now_ms)
                ),
                crate::provider::failure::RouteAvailability {
                    probe_reserved_until_ms: Some(until),
                    ..
                } => format!(
                    "{label} reserved by another turn until {}",
                    absolute_local(until)
                ),
                _ => format!("{label} unprobed"),
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    Error::Provider(format!(
        "{ALL_ROUTES_COOLING_PREFIX}: {rows}. Nothing was charged. Choose a live model or retry after the reset."
    ))
}

/// The owner-visible name of a row: its `model_configs.display_name` when this
/// turn resolved one, otherwise the generic phrase. Never the hash (D4).
pub(crate) fn label_for(route: &str, labels: &BTreeMap<String, String>) -> String {
    labels
        .get(route)
        .map(|label| label.trim().to_owned())
        .filter(|label| !label.is_empty())
        .unwrap_or_else(|| UNLABELLED_ROW.to_owned())
}

/// An absolute timestamp in the host's own timezone, e.g. `11/22 03:25 local`,
/// so "back at 03:25" cannot be misread as another zone's 03:25. Reads the
/// host offset at render time, never a compile-time guess.
pub(crate) fn absolute_local(until_ms: u64) -> String {
    use chrono::{Local, TimeZone};
    let seconds = (until_ms / 1000).min(i64::MAX as u64) as i64;
    match Local.timestamp_opt(seconds, 0).single() {
        Some(at) => format!("{} local", at.format("%m/%d %H:%M")),
        None => "an unreadable local time".to_owned(),
    }
}

/// The relative remainder, e.g. `47h52m`, `12m`, `ready now`.
pub(crate) fn relative(until_ms: u64, now_ms: u64) -> String {
    let remaining = until_ms.saturating_sub(now_ms);
    if remaining == 0 {
        return "ready now".into();
    }
    let minutes = remaining.div_ceil(60_000);
    if minutes >= 60 {
        format!("{}h{:02}m", minutes / 60, minutes % 60)
    } else {
        format!("{minutes}m")
    }
}

/// The provider's reset hint: "resets in 40m", "resets in 5h 2m",
/// "retry after 30s". Bounded by the caller.
pub(crate) fn named_reset(message: &str) -> Option<Duration> {
    let lower = message.to_ascii_lowercase();
    let at = lower
        .find("resets in ")
        .map(|index| index + "resets in ".len())
        .or_else(|| {
            lower
                .find("retry after ")
                .map(|index| index + "retry after ".len())
        })?;
    let mut total = Duration::ZERO;
    let mut digits = String::new();
    let mut counted = false;
    for character in lower[at..].chars().take(32) {
        if character.is_ascii_digit() {
            digits.push(character);
            continue;
        }
        let unit = match character {
            's' => Duration::from_secs(1),
            'm' => Duration::from_secs(60),
            'h' => Duration::from_secs(60 * 60),
            'd' => Duration::from_secs(24 * 60 * 60),
            ' ' | ',' => {
                digits.clear();
                continue;
            }
            _ => break,
        };
        let Ok(value) = digits.parse::<u64>() else {
            break;
        };
        digits.clear();
        total = total.saturating_add(unit.saturating_mul(value.try_into().unwrap_or(u32::MAX)));
        counted = true;
    }
    counted.then_some(total).filter(|total| !total.is_zero())
}

/// A standalone 3-digit status code, so `[400002]` and a body's `402` are not
/// read as the response's status.
pub(crate) fn status_token(head: &str, code: &str) -> bool {
    let bytes = head.as_bytes();
    let mut from = 0;
    while let Some(offset) = head[from..].find(code) {
        let start = from + offset;
        let end = start + code.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_digit();
        let after_ok = end >= bytes.len() || !bytes[end].is_ascii_digit();
        if before_ok && after_ok {
            // Only a status-shaped occurrence: the code followed by a space and
            // a capitalised reason, or the end of the head.
            let rest = &head[end..];
            if rest.is_empty() || rest.starts_with(' ') {
                return true;
            }
        }
        from = end;
    }
    false
}

fn shorten(message: &str) -> String {
    message.trim().chars().take(200).collect()
}

pub(crate) fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60_000;

    fn health(entries: &[(&str, &str)]) -> RouteHealth {
        let health = RouteHealth::new();
        for (route, message) in entries {
            health.refused(route, message, 1_000_000);
        }
        health
    }

    #[test]
    fn a_balance_refusal_cools_the_route_and_the_chain_skips_it() {
        let health = health(&[(
            "row-a",
            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance. Top up at https://opencode.ai/console/x\"}}",
        )]);
        assert!(matches!(
            health.acquire("row-a", 1_000_000),
            RouteSlot::Cooling(Cooldown {
                class: CooldownClass::Balance,
                ..
            })
        ));
        // A different row is untouched.
        assert_eq!(health.acquire("row-b", 1_000_000), RouteSlot::Live);
    }

    #[test]
    fn a_named_reset_time_sets_the_cooldown_instead_of_the_default() {
        let health = health(&[(
            "row-go",
            "OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"GoUsageLimitError\",\"message\":\"OpenCode Go usage limit reached (5-hour, resets in 48m). To keep going now, turn on Extra Usage\"}}",
        )]);
        let RouteSlot::Cooling(cooldown) = health.acquire("row-go", 1_000_000) else {
            panic!("a quota window must cool the route");
        };
        assert_eq!(cooldown.class, CooldownClass::Quota);
        assert_eq!(cooldown.until_ms, 1_000_000 + 48 * MINUTE);
        // 47 minutes later it is still cooling; 49 minutes later it is probed.
        assert!(matches!(
            health.acquire("row-go", 1_000_000 + 47 * MINUTE),
            RouteSlot::Cooling(_)
        ));
        assert_eq!(
            health.acquire("row-go", 1_000_000 + 49 * MINUTE),
            RouteSlot::Probe
        );
    }

    #[test]
    fn an_expired_cooldown_admits_one_half_open_probe() {
        let health = health(&[(
            "row-go",
            "OpenAI Chat 402 Payment Required: insufficient balance",
        )]);
        let expired = 1_000_000 + 31 * MINUTE;
        assert_eq!(health.acquire("row-go", expired), RouteSlot::Probe);
        assert!(
            matches!(health.acquire("row-go", expired + 1), RouteSlot::Cooling(_)),
            "a second turn must not race the probe"
        );
    }

    #[test]
    fn a_served_probe_clears_the_cooldown() {
        let health = health(&[(
            "row-go",
            "OpenAI Chat 402 Payment Required: insufficient balance",
        )]);
        health.served("row-go");
        assert_eq!(health.acquire("row-go", 1_000_001), RouteSlot::Live);
    }

    #[test]
    fn a_region_block_and_a_revoked_key_are_route_faults() {
        let health = health(&[
            (
                "row-go2",
                "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"This OpenCode Go model is hosted outside Europe and the United States. Select Global at https://opencode.ai/console/org/settings/privacy#regions to use it.\"}}",
            ),
            ("row-auth", "OpenAI Chat 401 Unauthorized: invalid api key"),
            ("row-forbidden", "Anthropic 403 Forbidden: key disabled"),
        ]);
        for route in ["row-go2", "row-auth", "row-forbidden"] {
            assert!(
                matches!(health.acquire(route, 1_000_001), RouteSlot::Cooling(_)),
                "{route} must cool"
            );
        }
        let RouteSlot::Cooling(region) = health.acquire("row-go2", 1_000_000) else {
            panic!("region block must cool");
        };
        assert_eq!(region.class, CooldownClass::Region);
        // A region block is an OWNER SETTING, not capacity. It used to cool for a full
        // hour, so a chat stayed in "Planning next moves" for up to 60 minutes after
        // the owner had already saved the setting - a real report: "that's too fucking
        // long, unstuck it now". A short probe costs one refused request; the hour
        // cost the owner an hour of a dead product.
        assert_eq!(region.until_ms, 1_000_000 + 30_000);
        assert!(region.until_ms < 1_000_000 + MINUTE, "a region block must be re-probed within a minute, not parked");
    }

    #[test]
    fn a_request_fault_and_a_transport_failure_never_cool_a_route() {
        let health = RouteHealth::new();
        for message in [
            // 45 live refusals against a Go route that served 200s in between.
            "OpenAI Chat 400 Bad Request: {\"error\":{\"type\":\"server_error\",\"message\":\"Upstream request failed: [InvalidParameter] Invalid request: invalid or unsupported parameter value trace_id: a070eb21eb21123600bcddec5440f5cc\"}}",
            "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"The `reasoning_content` in the thinking mode must be passed back to the API.\"}}",
            "Anthropic 400 Bad Request: {\"type\":\"error\",\"error\":{\"message\":\"prompt is too long: 1002148 tokens > 1000000 maximum\"}}",
            "provider stream transport failed while reading the response body: connection reset",
        ] {
            assert_eq!(
                health.refused("row", message, 1_000_000),
                None,
                "must not cool: {message}"
            );
        }
        assert_eq!(health.acquire("row", 1_000_000), RouteSlot::Live);
    }

    #[test]
    fn a_status_code_inside_a_body_is_not_the_response_status() {        // The rejection is a 502 whose body mentions 402 and 400002: neither is
        // this response's status, so the route is not out of balance.
        let health = RouteHealth::new();
        assert_eq!(
            health.refused(
                "row",
                "Anthropic 502 Bad Gateway: upstream returned 402 for [400002]",
                1_000_000
            ),
            None,
            "a body's 402 is not this response's status"
        );
        assert!(status_token("openai chat 402 payment required", "402"));
        assert!(!status_token("openai chat [400002] invalid", "402"));
        assert!(!status_token("openai chat 4020 invalid", "402"));
    }

    /// Measured 2026-11-18: 45 refusals named `trace_id` — a value this engine
    /// never sends — carried `"type":"server_error"`, and the identical stored
    /// body answered 200 on a retry. That is the gateway's upstream, not this
    /// route's account, so it hops to the next route and does not park a route
    /// that was serving 200s between the failures.
    #[test]
    fn a_gateway_upstream_failure_hops_without_cooling_the_route() {
        let trace = "OpenAI Chat 400 Bad Request: {\"error\":{\"type\":\"server_error\",\"message\":\"Upstream request failed: [InvalidParameter] Invalid request: invalid or unsupported parameter value trace_id: a070eb21eb21123600bcddec5440f5cc\"}}";
        assert!(is_upstream_fault(trace));
        assert_eq!(RouteHealth::new().refused("row", trace, 1_000_000), None);
        // A real request fault is not an upstream fault.
        assert!(!is_upstream_fault(
            "Anthropic 400 Bad Request: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 1002148 tokens > 1000000 maximum\"}}"
        ));
    }

    #[test]
    fn reset_times_parse_in_minutes_hours_and_seconds() {        assert_eq!(
            named_reset("usage limit reached (5-hour, resets in 48m)"),
            Some(Duration::from_secs(48 * 60))
        );
        assert_eq!(
            named_reset("resets in 5h 2m"),
            Some(Duration::from_secs(5 * 3600 + 2 * 60))
        );
        assert_eq!(named_reset("resets in 30s"), Some(Duration::from_secs(30)));
        assert_eq!(named_reset("Insufficient balance"), None);
    }

    #[test]
    fn parsed_resets_are_bounded() {
        let health = health(&[(
            "row-go",
            "OpenAI Chat 429 Too Many Requests: OpenCode Go usage limit reached (5-hour, resets in 3d)",
        )]);
        let RouteSlot::Cooling(cooldown) = health.acquire("row-go", 1_000_000) else {
            panic!("must cool");
        };
        assert_eq!(
            cooldown.until_ms,
            1_000_000 + MAX_COOLDOWN.as_millis() as u64
        );

        let health = RouteHealth::new();
        health.refused(
            "row-go",
            "OpenAI Chat 429 Too Many Requests: OpenCode Go usage limit reached (resets in 2s)",
            1_000_000,
        );
        let RouteSlot::Cooling(cooldown) = health.acquire("row-go", 1_000_000) else {
            panic!("must cool");
        };
        assert_eq!(
            cooldown.until_ms,
            1_000_000 + MIN_COOLDOWN.as_millis() as u64
        );
    }

    /// D4 (contract `hold-or-divert.md`): the failure list names display
    /// labels, gives an absolute local reset plus a relative duration for a
    /// cooling row, calls a probe-leased row "reserved by another turn", and
    /// never prints a 16-hex row id or the word "(live)".
    ///
    /// Red on cd84d13: the formatter printed `2d8a5bfb585a2eb4 (balance, back
    /// in 30m)` and `12429f83f6a48379 (live)`.
    #[test]
    fn a_failure_list_names_display_labels_absolute_resets_and_never_says_live() {
        let health = health(&[
            (
                "2d8a5bfb585a2eb4",
                "OpenAI Chat 402 Payment Required: insufficient balance",
            ),
            (
                "b9211897b00b0c1a",
                "OpenAI Chat 429 Too Many Requests: GoUsageLimitError OpenCode Go usage limit reached (5-hour, resets in 48m)",
            ),
        ]);
        // The fifth row has an expired cooldown whose half-open probe another
        // turn holds: not live, not cooling, and never re-probed.
        health.refused(
            "3850b3d58cea8ab3",
            "OpenAI Chat 429 Too Many Requests: GoUsageLimitError usage limit reached, resets in 10s",
            960_000,
        );
        assert_eq!(
            health.acquire("3850b3d58cea8ab3", 1_000_000),
            RouteSlot::Probe,
            "the test must hold the row's probe lease"
        );
        let chain = vec![
            "2d8a5bfb585a2eb4".to_string(),
            "b9211897b00b0c1a".to_string(),
            "3850b3d58cea8ab3".to_string(),
            "bf2495819b974325".to_string(),
        ];
        let labels = BTreeMap::from([
            (
                "2d8a5bfb585a2eb4".to_string(),
                "DeepSeek V4.1 Flash (Go 1)".to_string(),
            ),
            (
                "b9211897b00b0c1a".to_string(),
                "DeepSeek V4.1 Flash (Go 2)".to_string(),
            ),
            (
                "3850b3d58cea8ab3".to_string(),
                "DeepSeek V4.1 Flash (Go 3)".to_string(),
            ),
            (
                "bf2495819b974325".to_string(),
                "DeepSeek V4.1 Flash (Go 4)".to_string(),
            ),
        ]);

        let Error::Provider(message) = format_route_failure(&chain, &health, &labels, 1_000_000)
        else {
            panic!("fail-fast is a provider error");
        };
        assert!(is_fail_fast(&message), "{message}");
        // (i) no 16-hex row id anywhere.
        for route in &chain {
            assert!(
                !message.contains(route.as_str()),
                "a failure list must not print the row hash {route}: {message}"
            );
        }
        // (ii) never "(live)", and no row is labelled "live" (the next-action
        // sentence may tell the owner to choose a live model; that is not a
        // route label).
        assert!(!message.contains("(live)"), "{message}");
        let rows_part = message
            .split_once(": ")
            .map(|(_, rest)| rest)
            .unwrap_or(message.as_str());
        let rows_part = rows_part.split_once(". Nothing was charged.").map_or(rows_part, |(rows, _)| rows);
        for row in rows_part.split("; ") {
            let tail = row.rsplit_once(") ").map_or(row, |(_, tail)| tail);
            assert!(
                !tail.to_ascii_lowercase().contains("live"),
                "no route may be labelled live in a failure list: {row}"
            );
        }
        // (iii) a probe-reserved row says so.
        assert!(
            message.contains("DeepSeek V4.1 Flash (Go 3) reserved by another turn until "),
            "{message}"
        );
        // (iv) every cooling row has the absolute local reset and the relative
        // duration, both rendered by the same helpers the message uses.
        let go1_until = 1_000_000 + 30 * MINUTE;
        assert!(
            message.contains(&format!(
                "DeepSeek V4.1 Flash (Go 1) cooling until {} ({})",
                absolute_local(go1_until),
                relative(go1_until, 1_000_000)
            )),
            "{message}"
        );
        assert!(absolute_local(go1_until).contains("local"), "{message}");
        let go2_until = 1_000_000 + 48 * MINUTE;
        assert!(
            message.contains(&format!(
                "DeepSeek V4.1 Flash (Go 2) cooling until {} ({})",
                absolute_local(go2_until),
                relative(go2_until, 1_000_000)
            )),
            "{message}"
        );
        // (v) one primary next action, and the promise that nothing was spent.
        assert!(message.contains("Nothing was charged."), "{message}");
        assert!(
            message.contains("retry after the reset"),
            "{message}"
        );
        // A row with no label at all is named generically, never by its hash.
        let unlabelled = format_route_failure(&["deadbeefdeadbeef".to_string()], &health, &BTreeMap::new(), 1_000_000);
        let Error::Provider(unlabelled) = unlabelled else {
            panic!("fail-fast is a provider error");
        };
        assert!(!unlabelled.contains("deadbeefdeadbeef"), "{unlabelled}");
        assert!(unlabelled.contains(UNLABELLED_ROW), "{unlabelled}");
    }

    /// D4: the owner route table shows a display label and an absolute local
    /// reset per row; a row the process has resolved a label for is never
    /// identified to the owner by its hash alone.
    #[test]
    fn the_owner_route_table_names_rows_by_label() {
        let health = health(&[(
            "2d8a5bfb585a2eb4",
            "OpenAI Chat 402 Payment Required: insufficient balance",
        )]);
        health.remember_labels(&BTreeMap::from([(
            "2d8a5bfb585a2eb4".to_string(),
            "DeepSeek V4.1 Flash (Go 1)".to_string(),
        )]));
        let rows = health.snapshot(1_000_000);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["label"], "DeepSeek V4.1 Flash (Go 1)");
        assert_eq!(rows[0]["state"], "cooling");
        assert_eq!(
            rows[0]["until_local"],
            absolute_local(1_000_000 + 30 * MINUTE)
        );
        // The hash stays for log correlation, but a caller that renders `label`
        // never shows it.
        assert_eq!(rows[0]["route"], "2d8a5bfb585a2eb4");
    }

    #[test]
    fn the_table_reports_cooling_probing_and_expired_rows() {
        let health = health(&[(
            "row-a",
            "OpenAI Chat 402 Payment Required: insufficient balance",
        )]);
        let rows = health.snapshot(1_000_000);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["route"], "row-a");
        assert_eq!(rows[0]["label"], UNLABELLED_ROW);
        assert_eq!(rows[0]["state"], "cooling");
        assert_eq!(rows[0]["class"], "balance");
        assert_eq!(rows[0]["remaining_ms"], 30 * MINUTE);

        assert_eq!(
            health.acquire("row-a", 1_000_000 + 31 * MINUTE),
            RouteSlot::Probe
        );
        assert_eq!(
            health.snapshot(1_000_000 + 31 * MINUTE)[0]["state"],
            "probing"
        );
        assert_eq!(
            health.snapshot(1_000_000 + 40 * MINUTE)[0]["state"],
            "expired"
        );
    }
}
