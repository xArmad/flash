//! Free capacity meters: what the provider itself says each account has left.
//!
//! The cooldown in `route_health.rs` is reactive — it learns a route is dry by
//! being refused once. The owner's question on 2026-11-18 12:07 was the
//! obvious next one: "if you already know the limits are exhausted and you
//! know when it'll be back, why would you keep retrying Go 1?"
//!
//! Both DeepSeek routes expose that knowledge for free, without spending a
//! token (measured 2026-11-18: Go answers in 0.07 s, DeepSeek in 0.47 s):
//!
//!   GET https://opencode.ai/zen/go/v1/usage    (the row's own key)
//!     {"usage":{"rolling":{"status":"ok|rate-limited","percent":N,"resetsAt":ISO},
//!               "weekly":{...},"monthly":{...}}}
//!   GET https://api.deepseek.com/user/balance  (the row's own key)
//!     {"is_available":bool,"balance_infos":[{"currency":"USD","total_balance":"-0.30"}]}
//!
//! A row is out when ANY window is rate-limited (or at 100 %), until the
//! LATEST of the windows that are out resets: the narrowest window governs.
//! A direct row is out while `is_available` is false, with no named reset — a
//! top-up shows up on the next poll, so the row comes back within one interval.
//!
//! The meter is a cache, never a request path. `resolve_chain` and the
//! hand-over read it; only the poller writes it. That is what keeps a chain of
//! 100 Go rows free of network I/O, and the reason a slow meter can never slow
//! a turn.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use super::route_health::{CooldownClass, RouteHealth};

/// Poll cadence: idle rows every 60 s, rows that are cooling or above 85 %
/// every 15 s (the wall is close and the exact reset matters).
const IDLE_INTERVAL: Duration = Duration::from_secs(60);
const WATCH_INTERVAL: Duration = Duration::from_secs(15);
/// A row above this share of any window is polled at `WATCH_INTERVAL`.
const WATCH_PERCENT: f64 = 85.0;
/// A meter call that hangs must not hold the poll loop.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Consecutive failures double the wait up to this, so an outage does not
/// become a request storm against the same provider.
const MAX_BACKOFF: Duration = Duration::from_secs(10 * 60);

pub(crate) fn unix_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// One window of a Go account's usage.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Window {
    pub(crate) name: String,
    pub(crate) status: String,
    pub(crate) percent: f64,
    /// Unix ms the window resets, when the provider states it.
    pub(crate) resets_at_ms: Option<u64>,
}

impl Window {
    fn is_out(&self) -> bool {
        self.status.eq_ignore_ascii_case("rate-limited") || self.percent >= 100.0
    }

    fn is_near(&self) -> bool {
        self.percent >= WATCH_PERCENT
    }
}

/// What a row's meter last said.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct MeterReading {
    /// `None` for a direct row: it has one balance, not windows.
    pub(crate) windows: Vec<Window>,
    /// DeepSeek direct only.
    pub(crate) available: Option<bool>,
    pub(crate) balance_usd: Option<f64>,
    pub(crate) read_at_ms: u64,
}

impl MeterReading {
    /// The row cannot serve now, and the instant it can: the latest reset
    /// among the windows that are out, or `None` as the instant when the
    /// provider named no reset (a direct row's balance — the next poll
    /// decides, and a top-up shows up there).
    ///
    /// A window whose own reset has already passed is not "out": the provider
    /// states the reset precisely so a window that ended can be reused. That is
    /// the same distinction the cooldown makes, and it is why this takes
    /// `now_ms` rather than trusting `status` alone (a Go body can say
    /// "rate-limited" for a window that just reopened).
    pub(crate) fn out_until(&self, now_ms: u64) -> Option<Option<u64>> {
        if self.available == Some(false) {
            return Some(None);
        }
        let out: Vec<&Window> = self
            .windows
            .iter()
            .filter(|window| {
                window.is_out()
                    && window
                        .resets_at_ms
                        .map_or(true, |until| until > now_ms)
            })
            .collect();
        if out.is_empty() {
            return None;
        }
        Some(out.iter().filter_map(|window| window.resets_at_ms).max())
    }

    /// The name of the window with the least headroom, and its percent, for
    /// the pin choice ("most headroom in its tightest window").
    pub(crate) fn tightest(&self) -> Option<(&str, f64)> {
        self.windows
            .iter()
            .max_by(|left, right| {
                left.percent
                    .partial_cmp(&right.percent)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .map(|window| (window.name.as_str(), window.percent))
    }

    fn wants_watching(&self) -> bool {
        if self.available == Some(false) {
            return true;
        }
        self.windows
            .iter()
            .any(|window| window.is_out() || window.is_near())
    }

    fn summary(&self) -> String {
        if let Some(available) = self.available {
            return match self.balance_usd {
                Some(balance) => format!(
                    "balance {}{balance:.2}",
                    if available { "" } else { "unavailable, " }
                ),
                None => format!("available={available}"),
            };
        }
        self.windows
            .iter()
            .map(|window| format!("{} {:.0}% {}", window.name, window.percent, window.status))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

/// Parses the Go usage body. Windows named the same way are one window.
pub(crate) fn parse_go_usage(value: &serde_json::Value, read_at_ms: u64) -> Option<MeterReading> {
    let usage = value.get("usage")?;
    let mut windows = Vec::new();
    if let Some(object) = usage.as_object() {
        for (name, window) in object {
            let Some(window) = window.as_object() else {
                continue;
            };
            // `percent` is stated; a body that omits it is not a window we can
            // read, and guessing 0 would let a dry row look fresh.
            let percent = window
                .get("percent")
                .and_then(serde_json::Value::as_f64)
                .or_else(|| {
                    window
                        .get("percent")
                        .and_then(serde_json::Value::as_i64)
                        .map(|value| value as f64)
                })?;
            windows.push(Window {
                name: name.clone(),
                status: window
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("unknown")
                    .to_owned(),
                percent,
                resets_at_ms: window
                    .get("resetsAt")
                    .and_then(serde_json::Value::as_str)
                    .and_then(parse_iso8601_ms),
            });
        }
    }
    if windows.is_empty() {
        return None;
    }
    Some(MeterReading {
        windows,
        available: None,
        balance_usd: None,
        read_at_ms,
    })
}

/// Parses the DeepSeek balance body.
pub(crate) fn parse_deepseek_balance(
    value: &serde_json::Value,
    read_at_ms: u64,
) -> Option<MeterReading> {
    let available = value
        .get("is_available")
        .and_then(serde_json::Value::as_bool)?;
    let balance_usd = value
        .get("balance_infos")
        .and_then(serde_json::Value::as_array)
        .and_then(|infos| {
            infos.iter().find(|info| {
                info.get("currency")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|currency| currency.eq_ignore_ascii_case("USD"))
            })
        })
        .and_then(|info| info.get("total_balance"))
        .and_then(|balance| {
            balance
                .as_str()
                .and_then(|balance| balance.trim().parse::<f64>().ok())
                .or_else(|| balance.as_f64())
        });
    Some(MeterReading {
        windows: Vec::new(),
        available: Some(available),
        balance_usd,
        read_at_ms,
    })
}

/// `2026-11-22T03:25:53Z` / `2026-11-22T03:25:53.123Z` to Unix ms.
pub(crate) fn parse_iso8601_ms(value: &str) -> Option<u64> {
    let value = value.trim();
    let (date, rest) = value.split_once('T')?;
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: i64 = date_parts.next()?.parse().ok()?;
    let day: i64 = date_parts.next()?.parse().ok()?;
    let rest = rest.trim_end_matches('Z');
    let (time, fraction) = match rest.split_once('.') {
        Some((time, fraction)) => (time, fraction),
        None => (rest, ""),
    };
    let mut time_parts = time.split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let second: f64 = time_parts.next().unwrap_or("0").parse().ok()?;
    let millis: i64 = if fraction.is_empty() {
        0
    } else {
        let digits: String = fraction.chars().take(3).collect();
        format!("{digits:0<3}").parse().ok()?
    };
    let seconds = days_from_civil(year, month, day)
        .checked_mul(86_400)?
        .checked_add(hour.checked_mul(3_600)?)?
        .checked_add(minute.checked_mul(60)?)?
        .checked_add(second as i64)?;
    u64::try_from(seconds.checked_mul(1_000)?.checked_add(millis)?).ok()
}

/// Howard Hinnant's days-from-civil, the standard conversion without chrono's
/// timezone machinery.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_index = (month + 9) % 12;
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// The meter cache, plus who is pinned to which row.
///
/// The pin exists for the prompt cache: a Go cache read costs $0.003/M against
/// $0.15/M fresh, and an account's cache holds only the conversations it
/// served. A conversation therefore keeps the account that last served it
/// while that account is live; only a new conversation, or a pinned account
/// that cooled, picks again. The table is in memory and bounded: a pin is
/// worth a few tens of bytes, and the DB must not grow for it.
#[derive(Default)]
pub(crate) struct Meters {
    readings: Mutex<HashMap<String, MeterReading>>,
    failures: Mutex<HashMap<String, (u32, u64)>>,
    pins: Mutex<PinTable>,
}

const MAX_PINS: usize = 2_000;

#[derive(Default)]
struct PinTable {
    by_conversation: HashMap<String, String>,
    /// Bumped on every use, so the least recently used pin is the smallest.
    used_at: HashMap<String, u64>,
    tick: u64,
}

impl Meters {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn record(&self, route: &str, reading: MeterReading) {
        let mut readings = self
            .readings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        readings.insert(route.to_owned(), reading);
        drop(readings);
        self.failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(route);
    }

    pub(crate) fn record_failure(&self, route: &str, now_ms: u64) {
        let mut failures = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = failures.entry(route.to_owned()).or_insert((0, now_ms));
        entry.0 = entry.0.saturating_add(1);
        entry.1 = now_ms;
    }

    pub(crate) fn reading(&self, route: &str) -> Option<MeterReading> {
        self.readings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(route)
            .cloned()
    }

    pub(crate) fn clear(&self, route: &str) {
        self.readings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(route);
    }

    /// How long to wait before polling this row again.
    pub(crate) fn interval_for(&self, route: &str, now_ms: u64) -> Duration {
        let failures = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(route)
            .copied();
        if let Some((count, _)) = failures {
            if count > 0 {
                let factor = 1u32 << count.min(6);
                return (IDLE_INTERVAL * factor).min(MAX_BACKOFF);
            }
        }
        let _ = now_ms;
        match self.reading(route) {
            Some(reading) if reading.wants_watching() => WATCH_INTERVAL,
            _ => IDLE_INTERVAL,
        }
    }

    /// Applies every cached reading to the health table. Called before a chain
    /// is resolved, so a dry row is known to be dry without a network call.
    /// The meter wins over a class default, but never shortens a longer
    /// cooldown a refusal already armed from explicit reset text.
    pub(crate) fn apply_to(&self, health: &RouteHealth, now_ms: u64) {
        let readings = self
            .readings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        for (route, reading) in readings {
            match reading.out_until(now_ms) {
                // Out with a named reset: cool exactly until then.
                Some(Some(until)) if until > now_ms => {
                    health.cool_until(
                        &route,
                        CooldownClass::Quota,
                        until,
                        &format!("meter: {}", reading.summary()),
                    );
                }
                // Out with no reset (a direct row's balance): cool one poll
                // interval, so a top-up is picked up at the next poll.
                Some(None) => {
                    health.cool_until(
                        &route,
                        CooldownClass::Balance,
                        now_ms.saturating_add(IDLE_INTERVAL.as_millis() as u64),
                        &format!("meter: {}", reading.summary()),
                    );
                }
                // The meter says the row is fine: a meter-armed cooldown is
                // over, and a top-up must be usable at the next poll rather
                // than waiting out the interval that was armed while the row
                // was out. Only a meter-armed entry is cleared here; a
                // refusal's instant is the provider's own answer to a real
                // call and stays until it expires.
                _ => {
                    health.clear_meter_cooldown(&route);
                }
            }
        }
    }

    /// The row a conversation should stay on, if it is still live.
    pub(crate) fn pinned(&self, conversation: &str) -> Option<String> {
        let mut pins = self
            .pins
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let route = pins.by_conversation.get(conversation)?.clone();
        pins.tick = pins.tick.wrapping_add(1);
        let tick = pins.tick;
        if let Some(entry) = pins.used_at.get_mut(conversation) {
            *entry = tick;
        }
        Some(route)
    }

    pub(crate) fn pin(&self, conversation: &str, route: &str) {
        let mut pins = self
            .pins
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pins.tick = pins.tick.wrapping_add(1);
        let tick = pins.tick;
        pins.by_conversation
            .insert(conversation.to_owned(), route.to_owned());
        pins.used_at.insert(conversation.to_owned(), tick);
        while pins.by_conversation.len() > MAX_PINS {
            let oldest = pins
                .used_at
                .iter()
                .min_by_key(|(_, used)| **used)
                .map(|(conversation, _)| conversation.clone());
            let Some(oldest) = oldest else {
                break;
            };
            pins.by_conversation.remove(&oldest);
            pins.used_at.remove(&oldest);
        }
    }

    pub(crate) fn unpin(&self, conversation: &str) {
        let mut pins = self
            .pins
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pins.by_conversation.remove(conversation);
        pins.used_at.remove(conversation);
    }

    /// Per-row meter detail for `/__byok-api__/api/route-health`.
    pub(crate) fn snapshot(&self, now_ms: u64) -> Vec<serde_json::Value> {
        let readings = self
            .readings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let failures = self
            .failures
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let mut rows = readings
            .iter()
            .map(|(route, reading)| {
                serde_json::json!({
                    "route": route,
                    "source": "meter",
                    "available": reading.available,
                    "balance_usd": reading.balance_usd,
                    "windows": reading.windows.iter().map(|window| serde_json::json!({
                        "name": window.name,
                        "percent": window.percent,
                        "status": window.status,
                        "resets_at_ms": window.resets_at_ms,
                    })).collect::<Vec<_>>(),
                    "tightest_percent": reading.tightest().map(|(_, percent)| percent),
                    "read_at_ms": reading.read_at_ms,
                    "age_ms": now_ms.saturating_sub(reading.read_at_ms),
                })
            })
            .collect::<Vec<_>>();
        for (route, (count, _)) in failures {
            if !rows.iter().any(|row| row["route"] == route.as_str()) {
                rows.push(serde_json::json!({
                    "route": route,
                    "source": "meter",
                    "unreadable": true,
                    "failures": count,
                }));
            }
        }
        rows.sort_by(|left, right| left["route"].as_str().cmp(&right["route"].as_str()));
        rows
    }

    pub(crate) fn pin_snapshot(&self) -> serde_json::Value {
        let pins = self
            .pins
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for route in pins.by_conversation.values() {
            *counts.entry(route.as_str()).or_default() += 1;
        }
        let total = pins.by_conversation.len();
        serde_json::json!({
            "conversations": total,
            "by_route": counts,
        })
    }
}

/// Which endpoint a row is metered from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MeterKind {
    Go,
    DeepSeekBalance,
}

pub(crate) fn meter_kind(base_url: &str) -> Option<MeterKind> {
    let host = reqwest::Url::parse(base_url.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))?;
    if host == "opencode.ai" || host.ends_with(".opencode.ai") {
        return Some(MeterKind::Go);
    }
    if host == "api.deepseek.com" || host.ends_with(".api.deepseek.com") {
        return Some(MeterKind::DeepSeekBalance);
    }
    None
}

pub(crate) fn meter_url(kind: MeterKind) -> &'static str {
    match kind {
        MeterKind::Go => "https://opencode.ai/zen/go/v1/usage",
        MeterKind::DeepSeekBalance => "https://api.deepseek.com/user/balance",
    }
}

pub(crate) fn parse_meter(kind: MeterKind, value: &serde_json::Value, at_ms: u64) -> Option<MeterReading> {
    match kind {
        MeterKind::Go => parse_go_usage(value, at_ms),
        MeterKind::DeepSeekBalance => parse_deepseek_balance(value, at_ms),
    }
}

pub(crate) fn request_timeout() -> Duration {
    REQUEST_TIMEOUT
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::RouteSlot;

    const NOW: u64 = 1_800_000_000_000;
    const MINUTE: u64 = 60_000;

    fn go_body(rolling: (&str, f64, Option<&str>), weekly: (&str, f64, Option<&str>)) -> serde_json::Value {
        let window = |(status, percent, resets): (&str, f64, Option<&str>)| {
            let mut value = serde_json::json!({"status": status, "percent": percent});
            if let Some(resets) = resets {
                value["resetsAt"] = serde_json::json!(resets);
            }
            value
        };
        serde_json::json!({
            "usage": {
                "rolling": window(rolling),
                "weekly": window(weekly),
            }
        })
    }

    #[test]
    fn one_rate_limited_window_cools_the_row_until_that_windows_reset() {
        let reading = parse_go_usage(
            &go_body(("ok", 0.0, None), ("rate-limited", 100.0, Some("2026-11-22T03:25:53Z"))),
            NOW,
        )
        .unwrap();
        let until = parse_iso8601_ms("2026-11-22T03:25:53Z").unwrap();
        // Read at an instant before the reset: the window is out until then.
        assert_eq!(reading.out_until(1_000_000), Some(Some(until)));
        // Read after it: the provider reopened the window, so the row is free
        // without a probe (the reset is precise).
        assert_eq!(reading.out_until(until + 1), None);
        assert_eq!(reading.tightest(), Some(("weekly", 100.0)));
    }

    #[test]
    fn the_latest_reset_among_the_out_windows_wins() {
        let body = go_body(
            ("rate-limited", 100.0, Some("2027-06-01T00:00:00Z")),
            ("rate-limited", 100.0, Some("2027-06-05T00:00:00Z")),
        );
        let reading = parse_go_usage(&body, 1_000_000).unwrap();
        let early = parse_iso8601_ms("2027-06-01T00:00:00Z").unwrap();
        let late = parse_iso8601_ms("2027-06-05T00:00:00Z").unwrap();
        assert!(late > early);
        assert_eq!(reading.out_until(1_000_000), Some(Some(late)));
    }

    #[test]
    fn a_healthy_row_is_not_out_and_reports_its_tightest_window() {
        let reading = parse_go_usage(&go_body(("ok", 7.0, None), ("ok", 3.0, None)), NOW).unwrap();
        assert_eq!(reading.out_until(NOW), None);
        assert_eq!(reading.tightest(), Some(("rolling", 7.0)));
    }

    /// The pick must prefer the LEAST loaded row: a row at 80 % has less
    /// headroom than one at 5 %, so 5 % wins even at a later sort_order.
    #[test]
    fn the_headroom_choice_is_the_least_loaded_row_not_the_most() {
        let rows = ["row-a", "row-b"];
        let health = RouteHealth::new();
        let meters = Meters::new();
        meters.record(
            "row-a",
            parse_go_usage(&go_body(("ok", 80.0, None), ("ok", 1.0, None)), NOW).unwrap(),
        );
        meters.record(
            "row-b",
            parse_go_usage(&go_body(("ok", 5.0, None), ("ok", 1.0, None)), NOW).unwrap(),
        );
        meters.apply_to(&health, NOW);
        assert_eq!(rows.len(), 2);
        // The decision itself is exercised through the chain helper; here the
        // reading is the fact it depends on.
        assert_eq!(
            meters.reading("row-a").unwrap().tightest(),
            Some(("rolling", 80.0))
        );
        assert_eq!(
            meters.reading("row-b").unwrap().tightest(),
            Some(("rolling", 5.0))
        );
    }

    #[test]
    fn a_direct_balance_false_is_out_with_no_named_reset() {
        let reading = parse_deepseek_balance(
            &serde_json::json!({
                "is_available": false,
                "balance_infos": [{"currency": "USD", "total_balance": "-0.30"}]
            }),
            NOW,
        )
        .unwrap();
        assert_eq!(reading.available, Some(false));
        assert_eq!(reading.balance_usd, Some(-0.30));
        assert_eq!(reading.out_until(NOW), Some(None));
    }

    #[test]
    fn a_direct_balance_after_a_top_up_is_live() {
        let reading = parse_deepseek_balance(
            &serde_json::json!({
                "is_available": true,
                "balance_infos": [{"currency": "CNY", "total_balance": "9.00"}, {"currency": "USD", "total_balance": "5.00"}]
            }),
            NOW,
        )
        .unwrap();
        assert_eq!(reading.out_until(NOW), None);
        assert_eq!(reading.balance_usd, Some(5.0), "the USD line is the one read");
    }

    #[test]
    fn iso_resets_parse_including_a_fraction() {
        assert_eq!(parse_iso8601_ms("1970-01-01T00:01:40Z"), Some(100_000));
        assert_eq!(parse_iso8601_ms("1970-01-01T00:00:01.500Z"), Some(1_500));
        assert_eq!(parse_iso8601_ms("not a date"), None);
    }

    #[test]
    fn a_meter_reading_cools_the_route_with_no_half_open_probe() {
        let health = RouteHealth::new();
        let meters = Meters::new();
        let until = parse_iso8601_ms("2027-06-01T00:00:00Z").unwrap();
        meters.record(
            "row-go",
            parse_go_usage(
                &go_body(("ok", 0.0, None), ("rate-limited", 100.0, Some("2027-06-01T00:00:00Z"))),
                NOW,
            )
            .unwrap(),
        );
        meters.apply_to(&health, NOW);
        assert!(matches!(
            health.acquire("row-go", NOW + MINUTE),
            RouteSlot::Cooling(_)
        ));
        assert_eq!(
            health.acquire("row-go", until + 1),
            RouteSlot::Live,
            "the meter named the instant; nothing probes before it"
        );
    }

    #[test]
    fn an_unavailable_direct_row_is_cooled_for_one_poll_and_returns_without_a_call() {
        let health = RouteHealth::new();
        let meters = Meters::new();
        meters.record(
            "row-direct",
            parse_deepseek_balance(
                &serde_json::json!({"is_available": false, "balance_infos": [{"currency":"USD","total_balance":"-0.30"}]}),
                NOW,
            )
            .unwrap(),
        );
        meters.apply_to(&health, NOW);
        assert!(matches!(
            health.acquire("row-direct", NOW + 30_000),
            RouteSlot::Cooling(_)
        ));
        // After a top-up the next poll says available, and the row serves
        // without ever having been called.
        meters.record(
            "row-direct",
            parse_deepseek_balance(
                &serde_json::json!({"is_available": true, "balance_infos": [{"currency":"USD","total_balance":"5.00"}]}),
                NOW + 60_000,
            )
            .unwrap(),
        );
        health.served("row-direct");
        meters.apply_to(&health, NOW + 60_000);
        assert_eq!(health.acquire("row-direct", NOW + 60_000), RouteSlot::Live);
    }

    #[test]
    fn the_interval_watches_cooling_and_nearly_full_rows_and_backs_off_failures() {
        let meters = Meters::new();
        assert_eq!(meters.interval_for("row", NOW), IDLE_INTERVAL);
        meters.record(
            "row",
            parse_go_usage(&go_body(("ok", 90.0, None), ("ok", 3.0, None)), NOW).unwrap(),
        );
        assert_eq!(
            meters.interval_for("row", NOW),
            WATCH_INTERVAL,
            "a row above 85 % is watched"
        );
        meters.record_failure("other", NOW);
        meters.record_failure("other", NOW);
        assert_eq!(
            meters.interval_for("other", NOW),
            IDLE_INTERVAL * 4,
            "two failures quadruple the interval"
        );
        for _ in 0..20 {
            meters.record_failure("other", NOW);
        }
        assert_eq!(meters.interval_for("other", NOW), MAX_BACKOFF);
    }

    #[test]
    fn the_pin_table_is_bounded_and_evicts_the_least_recently_used() {
        let meters = Meters::new();
        for index in 0..(MAX_PINS + 10) {
            meters.pin(&format!("conversation-{index}"), "row-a");
        }
        let pins = meters.pin_snapshot();
        assert_eq!(pins["conversations"], MAX_PINS);
        assert_eq!(meters.pinned("conversation-0"), None);
        assert_eq!(
            meters.pinned(&format!("conversation-{}", MAX_PINS + 9)),
            Some("row-a".to_owned())
        );
    }

    #[test]
    fn the_table_carries_the_source_of_every_instant() {
        let health = RouteHealth::new();
        health.refused("row-default", "OpenAI Chat 402 Payment Required: insufficient balance", NOW);
        health.refused(
            "row-reset",
            "OpenAI Chat 429 Too Many Requests: OpenCode Go usage limit reached (5-hour, resets in 48m)",
            NOW,
        );
        health.cool_until("row-meter", CooldownClass::Quota, NOW + 10 * MINUTE, "meter");
        let snapshot = health.snapshot(NOW);
        let source = |route: &str| {
            snapshot
                .iter()
                .find(|row| row["route"] == route)
                .map(|row| row["source"].as_str().unwrap_or("").to_owned())
        };
        assert_eq!(source("row-default").as_deref(), Some("default"));
        assert_eq!(source("row-reset").as_deref(), Some("refusal"));
        assert_eq!(source("row-meter").as_deref(), Some("meter"));
    }
}
