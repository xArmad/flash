//! Tells a transport fault (the network) apart from a provider refusal (the
//! route), and describes how long a turn may be held open while the network is
//! gone.
//!
//! Measured 2026-11-18 17:12-17:13 local: the owner switched Wi-Fi from 5 GHz
//! to 6 GHz. In two minutes the engine recorded 46 calls ending
//! `http error: error sending request for url (https://opencode.ai/...)`, 8 more
//! on `api.deepseek.com`, and one `error decoding response body` (a stream cut
//! mid-answer), with zero completions. The old pre-event policy spent three
//! retries inside ~1.6 s, then walked the fallback chain - equally offline -
//! and ended the turn, which Cursor's resume guard turned into a dead chat and
//! dead subagents. An outage that outlives a few seconds is not a route
//! problem: every route is offline at once, and cooling or hopping away from a
//! route spends the turn without ever asking the network again.
//!
//! So a transport fault is classified here, before any policy runs, and a
//! holdable fault is answered by holding the invocation open (heartbeats keep
//! Cursor's RunInference open; no content frame is sent), retrying the *same*
//! request with exponential backoff, and probing the provider's own host with a
//! bounded TCP connect between attempts.

use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, OnceLock},
    time::Duration,
};

use crate::Error;

/// What kind of transport failure this was. The kind decides two things: the
/// log line, and whether waiting can plausibly help.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TransportFault {
    /// TCP RST on connect, or "network is unreachable".
    ConnectRefused,
    /// The SYN went out and nothing came back.
    ConnectTimeout,
    /// Name resolution failed (`dns error`, `EAI_AGAIN`).
    Dns,
    /// The connection died after it was established, before the first byte of
    /// an answer (reset, aborted, broken pipe, truncated body).
    Reset,
    /// The TLS handshake failed (certificate, protocol version).
    Tls,
    /// The route answered nothing at all within the stream idle timeout; the
    /// provider is reachable but this request produced no first event.
    NoAnswer,
    /// The whole request timed out. Already bounded by the request timeout, so
    /// waiting again would only spend another hour.
    RequestTimeout,
}

impl TransportFault {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::ConnectRefused => "connect refused",
            Self::ConnectTimeout => "connect timeout",
            Self::Dns => "dns failure",
            Self::Reset => "connection reset",
            Self::Tls => "tls handshake failure",
            Self::NoAnswer => "no answer",
            Self::RequestTimeout => "request timeout",
        }
    }

    /// Whether holding the turn open and retrying can plausibly help. A request
    /// that already burned the whole request timeout may not.
    pub(crate) fn holds(self) -> bool {
        !matches!(self, Self::RequestTimeout)
    }
}

/// `None` for a provider refusal (an HTTP status, a malformed body, a quota
/// error): those belong to the route and keep the hand-over policy. `Some` only
/// when the request never got an answer out of the network.
pub(crate) fn classify_transport(error: &Error) -> Option<TransportFault> {
    match error {
        Error::Http(source) => Some(http_fault(source)),
        Error::Provider(message) => provider_message_fault(message),
        _ => None,
    }
}

fn http_fault(source: &reqwest::Error) -> TransportFault {
    let text = error_chain(source);
    if let Some(fault) = text_fault(&text) {
        return fault;
    }
    if source.is_connect() && source.is_timeout() {
        return TransportFault::ConnectTimeout;
    }
    if source.is_connect() {
        return TransportFault::ConnectRefused;
    }
    if source.is_timeout() {
        return TransportFault::RequestTimeout;
    }
    TransportFault::Reset
}

/// The router normalizes a body failure and the request timeout into a
/// `Provider` message, so both shapes are read here as well.
fn provider_message_fault(message: &str) -> Option<TransportFault> {
    let lower = message.to_ascii_lowercase();
    // An HTTP status is an answer. Its body is not searched for network words:
    // a request id can spell "tls". The local bridge's own "fetch failed" is the
    // exception, because there the network behind the bridge is down.
    let answer = lower.trim_start_matches("provider error: ");
    let head = answer.split_once(": ").map_or(answer, |(head, _)| head);
    if let Some(status) = crate::provider::failure::status_in_head(head) {
        return (status == 502 && lower.contains("fetch failed")).then_some(TransportFault::NoAnswer);
    }
    if lower.contains("provider stream idle timeout") {
        return Some(TransportFault::NoAnswer);
    }
    if lower.contains("provider request timed out") {
        return Some(TransportFault::RequestTimeout);
    }
    if lower.contains("transport failed") || lower.contains("error decoding response body") {
        return Some(TransportFault::Reset);
    }
    // A more specific cause wins over the generic "error sending request": a
    // DNS or TLS failure carries its own name inside the same wrapper.
    if let Some(fault) = text_fault(&lower) {
        return Some(fault);
    }
    if lower.contains("error sending request") {
        return Some(TransportFault::NoAnswer);
    }
    None
}

fn text_fault(lower: &str) -> Option<TransportFault> {
    if lower.contains("dns error")
        || lower.contains("failed to lookup address")
        || lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
        || lower.contains("temporary failure in name resolution")
    {
        return Some(TransportFault::Dns);
    }
    if lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("ssl")
        || lower.contains("handshake")
    {
        return Some(TransportFault::Tls);
    }
    if lower.contains("connection refused") || lower.contains("network is unreachable") {
        return Some(TransportFault::ConnectRefused);
    }
    if lower.contains("connection reset")
        || lower.contains("connection aborted")
        || lower.contains("connection closed")
        || lower.contains("broken pipe")
        || lower.contains("unexpected eof")
        || lower.contains("socket hang up")
    {
        return Some(TransportFault::Reset);
    }
    None
}

fn error_chain(error: &(dyn std::error::Error + 'static)) -> String {
    let mut text = String::new();
    let mut current = error;
    loop {
        if !text.is_empty() {
            text.push_str(": ");
        }
        text.push_str(&current.to_string());
        match current.source() {
            Some(source) => current = source,
            None => break,
        }
    }
    text.to_ascii_lowercase()
}

type ProbeFuture = Pin<Box<dyn Future<Output = bool> + Send>>;
type ProbeFn = dyn Fn(String) -> ProbeFuture + Send + Sync;

/// A cheap "is the provider's host reachable right now" check, run between
/// retries. One TCP connect with its own timeout; no HTTP, no key, no body.
#[derive(Clone)]
pub(crate) struct Probe(Arc<ProbeFn>);

impl Probe {
    /// The production probe: a TCP connect to the request URL's host and port.
    pub(crate) fn tcp() -> Self {
        Self(Arc::new(|target: String| {
            Box::pin(async move { tcp_reachable(&target).await })
        }))
    }

    /// Test seam: a probe driven by a closure, so a proof never opens a socket.
    #[cfg(test)]
    pub(crate) fn from_fn<F, Fut>(probe: F) -> Self
    where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = bool> + Send + 'static,
    {
        Self(Arc::new(move |target| Box::pin(probe(target))))
    }

    async fn answers(&self, target: &str) -> bool {
        (self.0)(target.to_owned()).await
    }
}

async fn tcp_reachable(target: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(target) else {
        // Nothing to probe: let the request itself be the probe.
        return true;
    };
    let Some(host) = url.host_str().map(str::to_owned) else {
        return true;
    };
    let Some(port) = url.port_or_known_default() else {
        return true;
    };
    matches!(
        tokio::time::timeout(
            Duration::from_secs(3),
            tokio::net::TcpStream::connect((host.as_str(), port))
        )
        .await,
        Ok(Ok(_))
    )
}

/// How long one invocation may hold for the network, and with what delays.
#[derive(Clone)]
pub(crate) struct NetworkWait {
    /// Total time one invocation may stay open with no answer.
    pub(crate) cap: Duration,
    first_delay: Duration,
    max_delay: Duration,
    probe: Probe,
}

impl Default for NetworkWait {
    fn default() -> Self {
        Self::hold_and_probe()
    }
}

impl NetworkWait {
    /// The production policy: 15 minutes (the owner's "for a bounded time"),
    /// 1 s doubling to a 30 s cap, a TCP probe between attempts.
    pub(crate) fn hold_and_probe() -> Self {
        Self {
            cap: network_wait_cap(),
            first_delay: Duration::from_secs(1),
            max_delay: Duration::from_secs(30),
            probe: Probe::tcp(),
        }
    }

    /// Test seam: same delays, a driven probe, an explicit cap.
    #[cfg(test)]
    pub(crate) fn driven(cap: Duration, probe: Probe) -> Self {
        Self {
            cap,
            first_delay: Duration::from_secs(1),
            max_delay: Duration::from_secs(30),
            probe,
        }
    }

    /// Test seam: a held wait whose backoff is fast enough for a real-time
    /// test (the shape of the delay curve is `delay`'s own test).
    #[cfg(test)]
    pub(crate) fn with_delays(mut self, first: Duration, max: Duration) -> Self {
        self.first_delay = first;
        self.max_delay = max;
        self
    }

    /// Test seam: no waiting at all, for the refusal and mid-stream proofs that
    /// must not reach the network.
    #[cfg(test)]
    pub(crate) fn none() -> Self {
        Self {
            cap: Duration::ZERO,
            first_delay: Duration::from_millis(1),
            max_delay: Duration::from_millis(1),
            probe: Probe::from_fn(|_| async { true }),
        }
    }

    pub(crate) async fn reachable(&self, target: &str) -> bool {
        self.probe.answers(target).await
    }

    /// Exponential backoff 1 s -> 30 s with up to 250 ms of jitter derived from
    /// the call id, so a hundred held children do not retry in lockstep.
    pub(crate) fn delay(&self, attempt: u32, call_id: &str) -> Duration {
        let steps = attempt.saturating_sub(1).min(16);
        let base = self
            .first_delay
            .saturating_mul(1u32 << steps)
            .min(self.max_delay);
        let jitter_ms = call_id
            .bytes()
            .fold(0u64, |hash, byte| {
                hash.wrapping_mul(31).wrapping_add(u64::from(byte))
            })
            .wrapping_add(u64::from(attempt).wrapping_mul(7919))
            % 250;
        base + Duration::from_millis(jitter_ms)
    }

    /// The one error a held turn ends with when the network never came back.
    /// It names the outage and says the turn was not sent anywhere else.
    pub(crate) fn outage_error(&self, waited: Duration, last: &Error) -> Error {
        Error::Provider(format!(
            "the network was unreachable for {} ({}); this turn was held open and \
             not sent to another route, and the last transport error was: {last}",
            human_duration(waited),
            last_fault_label(last),
        ))
    }
}

fn last_fault_label(error: &Error) -> &'static str {
    classify_transport(error)
        .map(TransportFault::label)
        .unwrap_or("transport failure")
}

fn human_duration(waited: Duration) -> String {
    let seconds = waited.as_secs();
    if seconds >= 60 {
        format!("{}m {}s", seconds / 60, seconds % 60)
    } else {
        format!("{seconds}s")
    }
}

/// `CURSOR_BYOK_NETWORK_WAIT_SECONDS` bounds how long one turn holds for the
/// network. Read once: a turn must not change its own policy halfway.
fn network_wait_cap() -> Duration {
    static CAP: OnceLock<Duration> = OnceLock::new();
    *CAP.get_or_init(|| {
        // A unit test that does not ask for a hold must never wait fifteen
        // minutes or open a socket; the hold itself is driven by the tests in
        // `api::cursor::inference` with their own `NetworkWait`.
        #[cfg(test)]
        if std::env::var("CURSOR_BYOK_NETWORK_WAIT_SECONDS").is_err() {
            return Duration::ZERO;
        }
        parse_cap(std::env::var("CURSOR_BYOK_NETWORK_WAIT_SECONDS").ok().as_deref())
    })
}

const DEFAULT_NETWORK_WAIT_CAP: Duration = Duration::from_secs(15 * 60);

fn parse_cap(value: Option<&str>) -> Duration {
    value
        .map(str::trim)
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|seconds| *seconds > 0)
        .map(Duration::from_secs)
        .unwrap_or(DEFAULT_NETWORK_WAIT_CAP)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The exact text the engine recorded 46 times in the Wi-Fi switch.
    #[test]
    fn a_connect_failure_with_no_status_is_a_transport_fault() {
        let fault = provider_message_fault(
            "http error: error sending request for url (https://opencode.ai/inference/go/openai/v1/chat/completions)",
        );
        assert_eq!(fault, Some(TransportFault::NoAnswer));
        assert!(fault.unwrap().holds());
    }

    #[test]
    fn every_transport_shape_is_named() {
        let cases = [
            ("provider stream transport failed while reading the response body: connection reset", TransportFault::Reset),
            ("provider stream idle timeout: no events received for 300 seconds (5 minutes)", TransportFault::NoAnswer),
            ("provider request timed out after 3600 seconds (60 minutes)", TransportFault::RequestTimeout),
            ("error decoding response body", TransportFault::Reset),
            ("error sending request: dns error: failed to lookup address information", TransportFault::Dns),
            ("error sending request: tls handshake failure: certificate verify failed", TransportFault::Tls),
            ("error sending request: tcp connect error: connection refused (os error 111)", TransportFault::ConnectRefused),
        ];
        for (message, expected) in cases {
            assert_eq!(provider_message_fault(message), Some(expected), "{message}");
        }
    }

    /// A provider refusal is not a transport fault: it keeps the cooldown and
    /// the hand-over, and must never be held.
    #[test]
    fn refusals_are_never_transport_faults() {
        for message in [
            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}",
            "OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"GoUsageLimitError\"}}",
            "Anthropic 400 Bad Request: invalid_request_error",
            "Anthropic 529 Overloaded: request_id: req_011ChGtLs4",
            "OpenAI Chat 504 Gateway Timeout: ssl session id 7",
            "OpenAI Chat error: upstream request failed",
            "no configured route can serve this request: a (balance, back in 30m)",
        ] {
            assert_eq!(provider_message_fault(message), None, "{message}");
        }
    }

    #[test]
    fn a_reqwest_connect_error_is_holdable_and_a_total_timeout_is_not() {
        // Built from a real connect failure against a closed local port: no
        // network, and it is the same error type the live engine recorded.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let error = runtime.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            drop(listener);
            reqwest::Client::new()
                .get(format!("http://{address}"))
                .timeout(Duration::from_secs(5))
                .send()
                .await
                .unwrap_err()
        });
        let fault = classify_transport(&Error::Http(error)).expect("a connect error is transport");
        assert!(
            matches!(
                fault,
                TransportFault::ConnectRefused | TransportFault::Reset | TransportFault::ConnectTimeout
            ),
            "{fault:?}"
        );
        assert!(fault.holds());
        assert!(!TransportFault::RequestTimeout.holds());
    }

    #[test]
    fn backoff_starts_at_a_second_and_caps_at_thirty() {
        let wait = NetworkWait::hold_and_probe();
        let first = wait.delay(1, "call-1");
        assert!(first >= Duration::from_secs(1) && first < Duration::from_millis(1250), "{first:?}");
        let second = wait.delay(2, "call-1");
        assert!(second >= Duration::from_secs(2) && second < Duration::from_millis(2250), "{second:?}");
        for attempt in 6..40 {
            let delay = wait.delay(attempt, "call-1");
            assert!(delay <= Duration::from_millis(30_250), "attempt {attempt}: {delay:?}");
        }
    }

    #[test]
    fn the_outage_error_names_the_duration_and_the_fault() {
        let wait = NetworkWait::hold_and_probe();
        let error = wait.outage_error(
            Duration::from_secs(15 * 60 + 3),
            &Error::Provider(
                "provider stream transport failed while reading the response body: connection reset"
                    .into(),
            ),
        );
        let Error::Provider(message) = error else {
            panic!("an outage must surface as a provider error");
        };
        assert!(message.contains("unreachable for 15m 3s"), "{message}");
        assert!(message.contains("connection reset"), "{message}");
        assert!(message.contains("not sent to another route"), "{message}");
    }

    #[test]
    fn the_cap_defaults_to_fifteen_minutes_and_reads_the_environment() {
        // The default is the constant, not whatever a proof set earlier.
        assert_eq!(parse_cap(None), DEFAULT_NETWORK_WAIT_CAP);
        assert_eq!(parse_cap(Some("  ")), DEFAULT_NETWORK_WAIT_CAP);
        assert_eq!(parse_cap(Some("0")), DEFAULT_NETWORK_WAIT_CAP);
        assert_eq!(parse_cap(Some("nope")), DEFAULT_NETWORK_WAIT_CAP);
        assert_eq!(parse_cap(Some("90")), Duration::from_secs(90));
    }
}
