//! Cursor 3.30.8 local-loop inference bridge.
//!
//! Unlike the legacy `AgentService/Run` transport, Cursor 3.30.8 opens
//! `InferenceService/RunInferenceSSE`, sends `RunInferenceRunRequest` and
//! `RunInferenceInvokeModel` frames through `BidiAppend`, and expects raw
//! `InferenceStreamResponse` deltas (text, thinking and tool-call parts).
//! The proxy answers this endpoint from the same configured provider models.
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Body,
    http::{header, HeaderValue, Response, StatusCode},
};
use async_stream::try_stream;
use base64::Engine;
use bytes::Bytes;
use futures_util::StreamExt;
use prost::Message;
use tokio::sync::{broadcast, Mutex, Notify};
use tokio_util::sync::CancellationToken;

use crate::{
    api::cursor::handlers::{local_model_selection, resolve_local_model_hash},
    cursor::protocol::{
        connect,
        proto::{
            agent::v1 as agent,
            aiserver::v1 as ai,
            inference::v1 as inf,
        },
    },
    model::{
        configured_task_models, estimate_context_tokens, estimate_context_tokens_at,
        estimate_projected_messages_tokens_at,
        ContentPart, ModelInvocation, ModelRequest, ModelSpec, ModelType, ProjectedContent,
        ProjectedMessage, PromptSpec, Role, TaskModel, ToolCallContent, ToolDefinition,
        ToolResultContent, Usage,
    },
    provider::{ModelEvent, Provider, ProviderStream, RouteSlot},
    run::model_cycle::is_rejected_request,
    store::Store,
    Error, Result,
};

const READY_TIMEOUT: Duration = Duration::from_secs(60);
/// A configured model normally declares its window. This fallback keeps a
/// RunInference call bounded when Cursor selects a model the bridge cannot
/// resolve to a configuration row.
const DEFAULT_CONTEXT_WINDOW_TOKENS: u64 = 128_000;
/// Cursor always streams an answer, so the window cannot be spent entirely on
/// history. Models that declare a completion allowance use that value instead.
const DEFAULT_OUTPUT_TOKEN_RESERVE: u64 = 16_384;
/// The provider tokenizer and this estimate drift apart; compaction reserves
/// the same 10% so trimming does not land one call over the real limit.
const CONTEXT_RESERVE_DIVISOR: u64 = 10;
/// How long a RunInference session may cook with no Cursor stream, append,
/// heartbeat or `FinishRun`. Cursor sends a client heartbeat only while its
/// stream is open (the harness keeps one every few seconds), and a busy turn
/// appends tool results continuously, so a silence longer than this means the
/// listener is gone: a window reload tore down the extension host, or the tab
/// was closed. §168 cancels the invocation that was streaming when the
/// response is dropped, but a reload also drops the *next* invocation's fresh
/// token, and that one cooks with nothing reading it. Measured 2026-11-17
/// 04:47:44Z: sixteen children spent 548 calls / 66.6M input tokens after the
/// reload, with no client. Two minutes is longer than any gap a live turn
/// shows between a tool result and its next invocation (measured p99 20 s,
/// max 23095 s only for turns whose client was already gone).
const CLIENT_LEASE: Duration = Duration::from_secs(120);
/// A session no stream has read for this long is dropped. Cursor can vanish
/// without a `FinishRun` (266 times in two weeks of logs), and nothing else
/// would ever remove that session and its frame buffer.
const ABANDONED_AFTER: Duration = Duration::from_secs(60 * 60);

#[derive(Clone)]
pub struct InferenceRegistry {
    inner: Arc<Inner>,
}

/// What `InferenceRegistry::ask` answered, and which row answered it.
#[derive(Debug, serde::Serialize)]
pub struct RoutedAnswer {
    pub text: String,
    pub route: Option<String>,
    pub label: Option<String>,
    pub usage: Usage,
}

struct Inner {
    store: Store,
    provider: Arc<dyn Provider>,
    /// The adapter router underneath the route policy, so `ask` can run the
    /// policy itself (with its own hold cap) instead of wrapping it twice.
    raw_provider: Arc<dyn Provider>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    route_health: Arc<crate::provider::RouteHealth>,
    /// Free usage/balance readings and the per-conversation pin (see
    /// `provider::meter`); one cache for the whole process.
    meters: Arc<crate::provider::Meters>,
    /// Provider invocations currently streaming. The engine swap reads this:
    /// killing the process with one in flight kills the turn (and every
    /// subagent waiting on it), which is what happened eight times on
    /// 2026-11-17 while binaries were swapped mid-traffic.
    turns_in_flight: Arc<std::sync::atomic::AtomicU64>,
    /// Phase marker for the runtime-liveness beacon. Read from a thread
    /// outside the runtime, so a stall can say where it stopped.
    beacon: crate::api::cursor::beacon::RuntimeBeacon,
    /// The provider's last count for each conversation (see
    /// `undercount_permille`). Shared because Cursor opens a new
    /// session for every run of the same chat.
    measured: ContextMeasurements,
}

/// Provider-confirmed context sizes, by conversation id.
type ContextMeasurements = Arc<std::sync::Mutex<HashMap<String, MeasuredContext>>>;

struct Session {
    request_id: String,
    store: Store,
    provider: Arc<dyn Provider>,
    state: Mutex<SessionState>,
    ready: Notify,
    events: broadcast::Sender<SessionEvent>,
    invoke_gate: Mutex<()>,
    /// One token per invocation, stored before its task starts, so a Stop
    /// reaches the call it names even when it arrives first.
    cancellation: Mutex<HashMap<String, CancellationToken>>,
    /// Open response streams. After a reconnect the old one may close last.
    readers: Arc<std::sync::atomic::AtomicUsize>,
    /// Cursor can abort the local RunInference response without sending a
    /// `CancelInvocation` append. Dropping this response is then the only
    /// signal; the stream guard cancels this token so `invoke` stops the
    /// provider call instead of letting Claude generate into the void.
    client_gone: Mutex<CancellationToken>,
    /// Unix ms of the last proof that a Cursor stream is still reading this
    /// session: an SSE subscription, a `BidiAppend` frame, a client heartbeat,
    /// or a `FinishRun`. A Cursor window reload tears down the extension host
    /// and its RunInference streams without sending anything; the dropped
    /// response cancels only the invocation that was streaming at that instant,
    /// and the *next* one starts a fresh token and cooks with no listener.
    /// Measured 2026-11-17 04:47:44Z: sixteen children, 548 calls, 66.6M input
    /// tokens spent with no client after the reload. `invoke` reads this.
    client_seen_at_ms: Arc<std::sync::atomic::AtomicU64>,
    heartbeat_stop: CancellationToken,
    /// Phase marker for the runtime-liveness beacon (`api::cursor::beacon`).
    beacon: crate::api::cursor::beacon::RuntimeBeacon,
    measured: ContextMeasurements,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PromptFamily {
    vendor: &'static str,
    prompt_version: &'static str,
}

impl PromptFamily {
    fn for_model(model_type: ModelType, model_id: &str) -> Self {
        // `haiku` is the Claude Haiku harness, not a generic Anthropic one.
        // Sonnet/Opus use the universal `latest` harness with the Anthropic
        // vendor so Cursor still selects Anthropic-specific behavior.
        let prompt_version = if model_type == ModelType::Anthropic
            && model_id.to_ascii_lowercase().contains("haiku")
        {
            "haiku"
        } else {
            "latest"
        };
        Self {
            vendor: model_type.as_str(),
            prompt_version,
        }
    }
}

impl Default for PromptFamily {
    fn default() -> Self {
        // An unresolved row (for example a plugin adapter) must still give the
        // client a pair it recognizes; do not claim a provider we did not read.
        Self {
            vendor: "unknown",
            prompt_version: "latest",
        }
    }
}

struct SessionState {
    run: Option<inf::RunInferenceRunRequest>,
    resolved: Option<inf::InferenceRequestedModel>,
    display_name: Option<String>,
    prompt_family: Option<PromptFamily>,
    context_window_tokens: Option<u64>,
    next_call: u64,
}

/// One provider-confirmed size of a conversation's context.
#[derive(Clone, Copy, Debug, PartialEq)]
struct MeasuredContext {
    /// Tokens the provider says the request held (input + cache read + write).
    tokens: u64,
    /// The engine's own estimate for that same request, at the density it used.
    estimated: u64,
}

#[derive(Clone)]
enum SessionEvent {
    Message(inf::RunInferenceServerMessage),
    Close,
}

/// Cursor's RunInference path consumes one provider stream and ends the
/// invocation on its first error. A transport failure before the first event
/// has produced no text or tool call, so retrying it cannot duplicate an
/// answer. Each retry gets a new call id because `llm_calls.call_id` is a
/// primary key and the first attempt has already recorded its failure.
///
/// A transport failure is **not** a route problem. Measured 2026-11-18
/// 17:12-17:13 local, when the owner switched Wi-Fi: 46 calls ended
/// `http error: error sending request for url (https://opencode.ai/...)`, 8 the
/// same on `api.deepseek.com`, one `error decoding response body`, and no call
/// completed. The old policy spent three retries inside ~1.6 s and then walked
/// the fallback chain, which was equally offline, ending every chat and every
/// subagent. An outage is offline for every route, so this provider now holds
/// the invocation open instead: no hand-over, no cooldown, no content frame
/// (Cursor's resume guard therefore spends no strike), the same request retried
/// with exponential backoff 1 s -> 30 s plus jitter, a bounded TCP probe of the
/// provider's own host between attempts, and at most `NetworkWait::cap` of
/// waiting (default 15 min). The heartbeats `Session` already sends every 10 s
/// keep Cursor's RunInference open for the whole wait; the stream is driven by
/// the same `Session::invoke` loop, so Stop and the client lease still cancel
/// it at once.
///
/// A quota refusal takes the same seam for a different reason: it repeats
/// identically, so the invocation is re-issued on the configured fallback row
/// with its whole history intact and the chat continues without the owner
/// typing anything. A fallback row may have a fallback of its own, so one turn
/// walks the whole configured chain (OpenCode account 1 → account 2 → the
/// direct route); a row is never tried twice in the same turn.
///
/// `pub(crate)` so the live end-to-end proof
/// (`api::cursor::live_two_go_accounts`) can wrap the real adapter; it is not
/// exported outside this crate.
pub(crate) struct PreEventRetryProvider {
    inner: Arc<dyn Provider>,
    store: Store,
    health: Arc<crate::provider::RouteHealth>,
    /// Free usage/balance readings and the per-conversation pin. Read by the
    /// chain and written only by the poller, so a turn never waits on a meter.
    meters: Arc<crate::provider::Meters>,
    in_flight: Arc<std::sync::atomic::AtomicU64>,
    /// How long a transport outage may hold one invocation open, and how.
    network: crate::provider::NetworkWait,
    /// The bounds of an exhaustion hold (every row of the request's chain
    /// cooling, no row to call). Production is the contract's 15 min / 30 s.
    hold: HoldTiming,
}

/// Holds one count in the engine's in-flight provider-call counter for as long
/// as a stream exists.
struct InFlightGuard(Arc<std::sync::atomic::AtomicU64>);

impl InFlightGuard {
    fn new(counter: Arc<std::sync::atomic::AtomicU64>) -> Self {
        counter.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Self(counter)
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.0
            .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

impl PreEventRetryProvider {
    pub(crate) fn new(inner: Arc<dyn Provider>, store: Store) -> Self {
        Self::with_health(
            inner,
            store,
            Arc::new(crate::provider::RouteHealth::new()),
        )
    }

    fn with_health(
        inner: Arc<dyn Provider>,
        store: Store,
        health: Arc<crate::provider::RouteHealth>,
    ) -> Self {
        Self {
            inner,
            store,
            health,
            meters: Arc::new(crate::provider::Meters::new()),
            in_flight: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            network: crate::provider::NetworkWait::hold_and_probe(),
            hold: HoldTiming::PRODUCTION,
        }
    }

    fn with_meters(mut self, meters: Arc<crate::provider::Meters>) -> Self {
        self.meters = meters;
        self
    }

    fn with_in_flight(mut self, in_flight: Arc<std::sync::atomic::AtomicU64>) -> Self {
        self.in_flight = in_flight;
        self
    }

    /// Test seam: how long a transport outage may hold the turn, and how the
    /// reachability probe answers.
    #[cfg(test)]
    fn with_network(mut self, network: crate::provider::NetworkWait) -> Self {
        self.network = network;
        self
    }

    /// Test seam: the exhaustion hold's cap and recheck window. Production is
    /// fifteen minutes; a driven proof uses milliseconds so the cap is proved
    /// without a fifteen-minute test.
    #[cfg(test)]
    fn with_hold_timing(mut self, hold: HoldTiming) -> Self {
        self.hold = hold;
        self
    }
}

impl Provider for PreEventRetryProvider {
    fn stream(
        &self,
        invocation: ModelInvocation,
        cancellation: CancellationToken,
    ) -> ProviderStream {
        let provider = self.inner.clone();
        let store = self.store.clone();
        let health = self.health.clone();
        let meters = self.meters.clone();
        let network = self.network.clone();
        let meter_client = meter_client();
        // The engine-swap gate reads this counter: a provider call in flight
        // is a turn a binary swap would cut. The guard decrements on drop, so
        // a cancelled, errored or finished stream all release it.
        let in_flight = self.in_flight.clone();
        // Bind before the stream starts so a turn is never invisible to the
        // engine swap between the counter read and the provider call.
        let _in_flight_guard = InFlightGuard::new(in_flight);
        // The route policy (refusal cooldown + hand-over) and the network hold
        // are separate streams: the policy owns the chain, the hold owns the
        // wait. A transport fault is caught by the hold *around* the policy, so
        // the policy never sees one and its `try_stream` keeps its shape.
        route_policy_stream(
            provider,
            store,
            health,
            meters,
            network,
            meter_client,
            invocation,
            cancellation,
            _in_flight_guard,
            self.hold,
        )
    }
}

/// The route policy, with the network hold inside it.
///
/// Two failures look alike on the wire and are nothing alike in meaning: a
/// **provider refusal** belongs to one row and is answered by cooling it and
/// hopping; a **transport fault** belongs to the network and is answered by
/// holding the selected row's request open while it comes back. The hold used
/// to wrap this stream from the outside and re-issue the *original* invocation,
/// so a provider answer after the hold (the 402 in every F13 call) escaped the
/// policy with no cooldown and no hop. The hold now lives inside, one per
/// attempt, on the row the policy actually chose; whatever the provider says
/// after the hold returns into this loop and is classified like any answer.
fn route_policy_stream(
    provider: Arc<dyn Provider>,
    store: Store,
    health: Arc<crate::provider::RouteHealth>,
    meters: Arc<crate::provider::Meters>,
    network: crate::provider::NetworkWait,
    meter_client: Option<reqwest::Client>,
    invocation: ModelInvocation,
    cancellation: CancellationToken,
    in_flight: InFlightGuard,
    hold: HoldTiming,
) -> ProviderStream {
    let policy = policy_only_stream(
        provider,
        store,
        health,
        meters,
        network,
        meter_client,
        invocation,
        cancellation,
        hold,
    );
    Box::pin(GuardedProviderStream {
        inner: policy,
        _guard: in_flight,
    })
}

/// Keeps the engine's in-flight counter held for as long as the turn's stream
/// exists, including across a hold: the engine swap treats a held turn as busy.
struct GuardedProviderStream {
    inner: ProviderStream,
    _guard: InFlightGuard,
}

impl futures_util::Stream for GuardedProviderStream {
    type Item = crate::Result<ModelEvent>;

    fn poll_next(
        self: std::pin::Pin<&mut Self>,
        context: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.get_mut().inner.as_mut().poll_next(context)
    }
}

/// One row's attempt: the provider stream for exactly this invocation with the
/// network hold around it. A transport fault before any output holds *this*
/// row's request open (bounded, Stop-aware, one hold per attempt); the answer
/// that follows a hold is returned unchanged so the policy loop can classify,
/// cool and hop it. After output, a fault is never held: a retry could repeat
/// a streamed tool call.
///
/// The row is asked through `attempt`, the policy's own builder, so the retry
/// after a hold is the same request on the same row the policy selected. It
/// must never be a second, ad-hoc provider call: that is how F13's retries
/// landed back on the original (dry) row while the verdict escaped the policy.
fn route_attempt_stream(
    attempt: AttemptBuilder,
    store: Store,
    invocation: ModelInvocation,
    network: crate::provider::NetworkWait,
    cancellation: CancellationToken,
) -> ProviderStream {
    let mut inner = attempt(invocation.clone(), cancellation.clone());
    let mut held: Option<ProviderStream> = None;
    let mut emitted = false;
    // One hold per attempt. The hold's own give-up error quotes the last
    // transport failure, which `classify_transport` would read as a fresh
    // fault; without this flag the turn would be held again and again.
    let mut held_once = false;
    Box::pin(futures_util::stream::poll_fn(move |context| loop {
        let active: &mut ProviderStream = held.as_mut().unwrap_or(&mut inner);
        match active.poll_next_unpin(context) {
            std::task::Poll::Pending => return std::task::Poll::Pending,
            std::task::Poll::Ready(Some(Ok(event))) => {
                // `Start` only says the request was accepted.
                emitted |= !matches!(event, ModelEvent::Start { .. });
                return std::task::Poll::Ready(Some(Ok(event)));
            }
            std::task::Poll::Ready(Some(Err(error))) => {
                if emitted || held_once {
                    return std::task::Poll::Ready(Some(Err(error)));
                }
                let Some(fault) = crate::provider::classify_transport(&error) else {
                    return std::task::Poll::Ready(Some(Err(error)));
                };
                if !fault.holds() || network.cap.is_zero() {
                    tracing::warn!(
                        call_id = %invocation.call_id,
                        route = %invocation.request.model.model_id,
                        fault = fault.label(),
                        "transport failure before any output; not cooling or changing route"
                    );
                    return std::task::Poll::Ready(Some(Err(error)));
                }
                tracing::warn!(
                    call_id = %invocation.call_id,
                    route = %invocation.request.model.model_id,
                    fault = fault.label(),
                    cap_s = network.cap.as_secs(),
                    error = %error,
                    "transport failure before any output; holding this row open (no cooldown, no hop)"
                );
                held = Some(Box::pin(hold_stream_for_network(
                    attempt.clone(),
                    store.clone(),
                    invocation.clone(),
                    error,
                    network.clone(),
                    cancellation.clone(),
                    fault,
                )));
                held_once = true;
            }
            std::task::Poll::Ready(None) => return std::task::Poll::Ready(None),
        }
    }))
}

/// The policy's own per-row attempt builder: an invocation and the turn's
/// cancellation token in, that row's provider stream out. The network hold
/// re-issues through this, so a retry is the same request on the row the turn
/// was already on.
type AttemptBuilder =
    Arc<dyn Fn(ModelInvocation, CancellationToken) -> ProviderStream + Send + Sync>;

/// Builds the stream the hold hands back once the network answers (or once the
/// wait gives up). It owns everything that waits, so the policy stream stays a
/// plain `try_stream`.
fn hold_stream_for_network(
    attempt: AttemptBuilder,
    store: Store,
    invocation: ModelInvocation,
    first: crate::Error,
    network: crate::provider::NetworkWait,
    cancellation: CancellationToken,
    fault: crate::provider::TransportFault,
) -> impl futures_util::Stream<Item = crate::Result<ModelEvent>> + Send {
    futures_util::stream::once(async move {
        hold_for_network(
            attempt,
            invocation,
            &first,
            &network,
            &store,
            &cancellation,
            fault,
        )
        .await
    })
    .then(|stream| futures_util::future::ready(stream))
    .flatten()
}

/// Holds one invocation open while the network is gone, then returns the stream
/// that serves it.
///
/// Owner, 2026-11-18 17:14: *"I just changed my wifi from 5g to the 6g version
/// and the subagents and main chats completely flopped. OBVIOUSLY, they should
/// continue when the signal is back, why tf are they just dying?"* A transport
/// outage is the one failure another route cannot fix, and the one failure a
/// retry seconds later usually can. So nothing is sent to the client, nothing
/// is cooled, and nothing is handed over: the same request is re-issued after
/// an exponential backoff (1 s doubling to 30 s, with jitter), the provider's
/// host is probed with a bounded TCP connect between attempts, and the wait
/// ends at `network.cap` with one error naming the outage. Stop cancels on the
/// same token `Session::invoke` uses, so a held turn is as stoppable as a
/// streaming one. One log line starts the hold, one per minute reports it, and
/// one says the network is back.
async fn hold_for_network(
    attempt: AttemptBuilder,
    invocation: ModelInvocation,
    first: &crate::Error,
    network: &crate::provider::NetworkWait,
    store: &Store,
    cancellation: &CancellationToken,
    fault: crate::provider::TransportFault,
) -> ProviderStream {
    let base_call_id = invocation.call_id.clone();
    let target = provider_target(store, &invocation.request.model.model_id).await;
    let row = invocation.request.model.model_id.clone();
    let started = tokio::time::Instant::now();
    tracing::warn!(
        call_id = %base_call_id,
        route = %invocation.request.model.model_id,
        fault = fault.label(),
        cap_s = network.cap.as_secs(),
        target = target.as_deref().unwrap_or(""),
        error = %first,
        "network unreachable; holding this turn open until it is back (no route change, no cooldown)"
    );
    let mut tries = 0u32;
    let mut last_error = first.to_string();
    let mut next_report = Duration::from_secs(60);
    loop {
        tries = tries.saturating_add(1);
        let delay = network.delay(tries, &base_call_id);
        let remaining = network.cap.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            tracing::error!(
                call_id = %base_call_id,
                waited_s = started.elapsed().as_secs(),
                attempts = tries.saturating_sub(1),
                "the network did not come back within the configured wait; ending the turn"
            );
            let outage = network.outage_error(
                started.elapsed(),
                &crate::Error::Provider(last_error),
            );
            return Box::pin(futures_util::stream::once(async move { Err(outage) }));
        }
        tokio::select! {
            _ = cancellation.cancelled() => {
                tracing::info!(
                    call_id = %base_call_id,
                    waited_s = started.elapsed().as_secs(),
                    "cancelled while waiting for the network"
                );
                return Box::pin(futures_util::stream::empty());
            }
            _ = tokio::time::sleep(delay.min(remaining)) => {}
        }
        // The probe is the cheap question ("is the host answering TCP?"); the
        // request is the real one. A probe that says "no" saves a full request
        // timeout on every attempt; a probe that says "yes" is not trusted on
        // its own, because a captive portal answers TCP and nothing else.
        if let Some(target) = target.as_deref() {
            if !network.reachable(target).await {
                if started.elapsed() >= next_report {
                    tracing::info!(
                        call_id = %base_call_id,
                        waited_s = started.elapsed().as_secs(),
                        attempts = tries,
                        "still holding: the network is down"
                    );
                    next_report += Duration::from_secs(60);
                }
                continue;
            }
        }
        let mut retry = invocation.clone();
        retry.call_id = format!("{base_call_id}:net-wait-{tries}");
        let mut resumed = attempt(retry, cancellation.clone());
        let next = tokio::select! {
            _ = cancellation.cancelled() => {
                tracing::info!(
                    call_id = %base_call_id,
                    waited_s = started.elapsed().as_secs(),
                    "cancelled while retrying after the network returned"
                );
                return Box::pin(futures_util::stream::empty());
            }
            next = resumed.next() => next,
        };
        match next {
            Some(Ok(event)) => {
                tracing::info!(
                    call_id = %base_call_id,
                    route = %row,
                    waited_s = started.elapsed().as_secs(),
                    attempts = tries,
                    fault = fault.label(),
                    "the network is back; resuming the same request"
                );
                let first_event = futures_util::stream::once(async move { Ok(event) });
                return Box::pin(first_event.chain(resumed));
            }
            Some(Err(error)) => {
                if crate::provider::classify_transport(&error).is_none() {
                    // The network answered with a provider refusal (a 402, a
                    // 400): that belongs to the route, so it goes back through
                    // the policy rather than being held here.
                    tracing::info!(
                        call_id = %base_call_id,
                        route = %row,
                        waited_s = started.elapsed().as_secs(),
                        attempts = tries,
                        "the network is back; the provider answered"
                    );
                    return Box::pin(futures_util::stream::once(async move { Err(error) }));
                }
                last_error = error.to_string();
                if started.elapsed() >= next_report {
                    tracing::info!(
                        call_id = %base_call_id,
                        waited_s = started.elapsed().as_secs(),
                        attempts = tries,
                        error = %last_error,
                        "still holding: the network is still down"
                    );
                    next_report += Duration::from_secs(60);
                }
            }
            None => {
                // An empty stream is a transport failure of its own shape.
                last_error = "the provider stream ended with no event".into();
            }
        }
    }
}

/// What the route policy does when no chain row can serve this turn: hold the
/// turn open until the earliest reset of the chat's own model (capped), else
/// end with the named, labelled message. There is no switch to another model
/// (owner, 2026-12-16). The caller owns the stream rebuild; this owns only the
/// decision and the wait.
enum Survive {
    /// A chain row is available again: walk the chain from the cursor.
    Live,
    /// The client stopped; the stream ends with no frame and no error.
    Cancelled,
    /// End the turn with this message (already named and redacted).
    Terminal(String),
}

/// How long a turn waits for a reset before it ends with the named reason.
/// Same class as the network hold: a 58 h reset is never held to its end.
const EXHAUSTION_HOLD_CAP_MS: u64 = 900_000;
/// How often an exhaustion hold re-reads the cooldown table. A cooldown names
/// an exact instant, so re-reading more often than this spends nothing.
const HOLD_PROBE_RECHECK_MS: u64 = 30_000;

/// The two bounds an exhaustion hold runs on. Production uses the constants
/// above; a driven test passes millisecond-scale values so a proof does not
/// sit for fifteen minutes.
#[derive(Clone, Copy)]
struct HoldTiming {
    cap: Duration,
    recheck: Duration,
}

impl HoldTiming {
    const PRODUCTION: Self = Self {
        cap: Duration::from_millis(EXHAUSTION_HOLD_CAP_MS),
        recheck: Duration::from_millis(HOLD_PROBE_RECHECK_MS),
    };
}

/// How an exhaustion hold ended.
enum HoldEnd {
    /// Some row from the cursor on can serve now.
    Available,
    /// The cap was reached with every row still out.
    Capped,
    /// The client stopped the turn.
    Cancelled,
}

/// Owner, 2026-11-19: a model whose every account is out holds the turn with
/// a countdown; it never ends instantly with "no configured route can serve
/// this request" (F8's 17 dead turns). Owner, 2026-12-16: it is never answered
/// by another model either.
///
/// Nothing here calls a cooling row, and nothing
/// here sends a frame: Cursor's two-strike resume guard only spends a strike
/// on a non-heartbeat frame (the `CLIENT_LEASE`/`emitted` path in this file).
async fn when_no_row_can_serve(
    health: &crate::provider::RouteHealth,
    chain: &[String],
    cursor: usize,
    route_id: &str,
    cancellation: &CancellationToken,
    base_call_id: &str,
    labels: &std::collections::BTreeMap<String, String>,
    timing: HoldTiming,
) -> Survive {
    let now_ms = crate::provider::unix_now_ms();
    // A client Stop is not a route verdict: `decide` reports it as Terminal,
    // which would otherwise turn into a named error frame. Stop ends the
    // stream with no frame at all, as a streaming turn does.
    if cancellation.is_cancelled() {
        return Survive::Cancelled;
    }
    // `cursor` is where the walk stood when it found no row. When the walk
    // passed the end of the chain, every row is out, so the earliest reset is
    // the earliest of the whole chain: the cursor cannot name a row past the
    // end, and a cursor at the end must not hide every deadline (the bug that
    // turned a hold into an instant terminal).
    let reset_from = if cursor >= chain.len() { 0 } else { cursor };
    let failure = crate::provider::Failure {
        route_id: route_id.to_owned(),
        kind: crate::provider::FailureKind::NoRoute,
        status: None,
        code: Some("all_routes_cooling".into()),
        retry_after_ms: None,
        message: "chain has no available row".into(),
    };
    let decision = crate::provider::decide(
        &failure,
        &crate::provider::DecisionContext {
            route_id,
            chain,
            cursor: reset_from,
            cooldowns: &|route, now| health.availability(route, now),
            // Every row counts as tried: this function never calls one.
            attempts: chain,
            now_ms,
            emitted: false,
            cancellation: cancellation.is_cancelled(),
            on_fallback: false,
            rate_attempt: 0,
        },
    );
    match decision.outcome {
        crate::provider::DecisionOutcome::Hold => {
            let deadline = decision
                .hold_until_ms
                .unwrap_or_else(|| now_ms.saturating_add(EXHAUSTION_HOLD_CAP_MS));
            let budget = Duration::from_millis(deadline.saturating_sub(now_ms));
            tracing::warn!(
                call_id = %base_call_id,
                route = %route_id,
                until_ms = deadline,
                cap_ms = EXHAUSTION_HOLD_CAP_MS,
                until_local = %crate::provider::absolute_local(deadline),
                "every row of the chain is cooling; holding this turn until the reset with no content frame"
            );
            match hold_until_row_available(
                health,
                chain,
                budget,
                timing,
                cancellation,
                base_call_id,
            )
            .await
            {
                HoldEnd::Available => {
                    tracing::info!(
                        call_id = %base_call_id,
                        "a chain row's cooldown ended; resuming the chain"
                    );
                    Survive::Live
                }
                HoldEnd::Capped => {
                    tracing::warn!(
                        call_id = %base_call_id,
                        "the exhaustion hold reached its cap; ending with the named reset"
                    );
                    Survive::Terminal(exhaustion_message(
                        chain,
                        health,
                        labels,
                        crate::provider::unix_now_ms(),
                    ))
                }
                HoldEnd::Cancelled => Survive::Cancelled,
            }
        }
        crate::provider::DecisionOutcome::RetrySameGroup
        | crate::provider::DecisionOutcome::Terminal => {
            Survive::Terminal(exhaustion_message(chain, health, labels, now_ms))
        }
    }
}

/// Keeps the turn open, with no content frame, until a row of the chain can
/// serve, the budget runs out, or the client stops.
///
/// Asked of the whole chain, never from the walk's cursor: the cursor stands
/// at the end of the chain once the walk found no row, and a deadline keyed to
/// it would see no row at all and end the hold at once. The budget is measured
/// on tokio's monotonic clock, never on wall time, so a system clock change
/// cannot extend a hold. A row that comes back early is used at once; a cooling
/// row is never called.
async fn hold_until_row_available(
    health: &crate::provider::RouteHealth,
    chain: &[String],
    budget: Duration,
    timing: HoldTiming,
    cancellation: &CancellationToken,
    base_call_id: &str,
) -> HoldEnd {
    let started = tokio::time::Instant::now();
    let budget = budget.min(timing.cap);
    let mut next_report = Duration::ZERO;
    loop {
        if cancellation.is_cancelled() {
            return HoldEnd::Cancelled;
        }
        let now = crate::provider::unix_now_ms();
        if chain_has_available(health, chain, 0, now) {
            return HoldEnd::Available;
        }
        let elapsed = started.elapsed();
        if elapsed >= budget {
            return HoldEnd::Capped;
        }
        // One line per recheck window, so a long hold is visible in the engine
        // log without a line a second. The status heartbeat the owner sees is
        // P2's event plane (contract `hold-or-divert.md`).
        if elapsed >= next_report {
            tracing::info!(
                call_id = %base_call_id,
                held_ms = elapsed.as_millis() as u64,
                cap_ms = budget.as_millis() as u64,
                "still holding: no row of the chain can serve yet",
            );
            next_report = elapsed.saturating_add(timing.recheck);
        }
        let tick = budget.saturating_sub(elapsed).min(timing.recheck);
        tokio::select! {
            _ = cancellation.cancelled() => return HoldEnd::Cancelled,
            _ = tokio::time::sleep(tick.max(Duration::from_millis(1))) => {}
        }
    }
}

/// Whether any row from the cursor on can serve right now. A row whose
/// cooldown ended but whose probe lease another turn holds is **not**
/// available: it is waited on, never re-probed (I2's probe-lease race).
fn chain_has_available(
    health: &crate::provider::RouteHealth,
    chain: &[String],
    cursor: usize,
    now_ms: u64,
) -> bool {
    chain
        .iter()
        .skip(cursor)
        .any(|route| health.availability(route, now_ms).at_ms(now_ms).is_none())
}

/// The one terminal a bounded exhaustion hold ends with: every row named by
/// display label with its absolute local reset, and the promise that nothing
/// was called and nothing was sent (cools).
fn exhaustion_message(
    chain: &[String],
    health: &crate::provider::RouteHealth,
    labels: &std::collections::BTreeMap<String, String>,
    now_ms: u64,
) -> String {
    match crate::provider::format_route_failure(chain, health, labels, now_ms) {
        crate::Error::Provider(message) => message,
        other => other.to_string(),
    }
}

/// Owner labels for the rows this turn can name: a model row's `display_name`
/// keyed by its hash. Only rows the owner configured appear; a hash with no
/// row stays nameless rather than printing the hash.
pub(crate) async fn route_labels(
    store: &Store,
    routes: &[String],
) -> std::collections::BTreeMap<String, String> {
    let Ok(rows) = store.models().await else {
        return std::collections::BTreeMap::new();
    };
    let mut labels = std::collections::BTreeMap::new();
    for row in rows {
        if routes.iter().any(|route| *route == row.model_hash) {
            let label = row.display_name.trim();
            if !label.is_empty() {
                labels.insert(row.model_hash.clone(), label.to_owned());
            }
        }
    }
    labels
}

/// One chain, one turn: pick the first live row, hop on a refusal, keep the
/// cooldown table current. Every attempt runs through `route_attempt_stream`,
/// so a transport fault holds *that* row and whatever the provider answers
/// after the hold comes back here and is classified like any other answer.
fn policy_only_stream(
    provider: Arc<dyn Provider>,
    store: Store,
    health: Arc<crate::provider::RouteHealth>,
    meters: Arc<crate::provider::Meters>,
    network: crate::provider::NetworkWait,
    meter_client: Option<reqwest::Client>,
    invocation: ModelInvocation,
    cancellation: CancellationToken,
    hold: HoldTiming,
) -> ProviderStream {
    Box::pin(try_stream! {
            let base_call_id = invocation.call_id.clone();
            // The invocation actually in flight. A hand-over rewrites it, so a
            // retry after one stays on the row serving the turn instead of
            // returning to the row that already refused.
            let mut current = invocation;
            // Which rows an earlier process saw refused, so a restart does not
            // spend a 402 on the dry account again (2026-11-18: 13,149 of
            // them). Before the meters: a fresh reading beats a saved one.
            restore_route_cooldowns(&store, &health).await;
            // The free meter is applied before any ordering decision: a row it
            // calls exhausted is skipped without a provider call, which is the
            // owner's 12:07 point ("if you already know ... why would you keep
            // retrying Go 1?"). The reading is a cache; nothing here waits.
            meters.apply_to(&health, crate::provider::unix_now_ms());
            // Every row this turn may serve on, in chain order, so a turn that
            // finds them all cooling can say which and until when instead of
            // calling them. A row with no configured fallback ends the chain.
            let pinned = meters.pinned(&current.conversation_id);
            let chain = resolve_chain(
                &store,
                &current,
                pinned.as_deref(),
                &meters,
                crate::provider::unix_now_ms(),
            )
            .await?;
            // Every owner-visible string names a row by its configured display
            // label, never its hash (D4). Read once per chain; the table also
            // keeps them so `GET /__byok-api__/api/route-health` can show a
            // name instead of a row id.
            let labels = route_labels(&store, &chain).await;
            health.remember_labels(&labels);
            // The policy's own attempt: one provider call for one invocation on
            // one row. The network hold re-issues through this, so a retry
            // after an outage is the same request on the row this turn was on
            // (D3), never a second ad-hoc call that escapes the policy.
            let attempt: AttemptBuilder = {
                let provider = provider.clone();
                Arc::new(move |invocation: ModelInvocation, cancellation: CancellationToken| {
                    provider.stream(invocation, cancellation)
                })
            };
            // The row the owner's model pick names. The hold and the failure
            // list are about this row, not about whichever row the walk stood
            // on when the chain ran out.
            let requested = current.request.model.model_id.clone();
            // `cursor` is where the chain walk stands: every row before it is
            // either cooling or already tried this turn, so a refused row is
            // never asked twice.
            let mut cursor = 0usize;
            let mut used = vec![chain[0].clone()];
            let mut switches = 0u32;
            let mut rate_retries = 0u32;
            let mut walks = 0u32;
            let mut emitted = false;
            'walk: loop {
            if !spend_route(&health, &chain, &mut current, &mut cursor, &base_call_id) {
                // Owner, 2026-11-19: "if you already know the limits are
                // exhausted and you know when it'll be back, why would you
                // keep retrying Go 1?" Every row is out, so not one of them is
                // called; the turn waits for the earliest reset of its own
                // model (capped), or ends with one named, labelled reason. It
                // never switches to another model (owner, 2026-12-16).
                match when_no_row_can_serve(
                    &health,
                    &chain,
                    cursor,
                    &requested,
                    &cancellation,
                    &base_call_id,
                    &labels,
                    hold,
                )
                .await
                {
                    Survive::Live => {
                        cursor = 0;
                        continue 'walk;
                    }
                    Survive::Cancelled => return,
                    Survive::Terminal(message) => {
                        crate::provider::log_terminal(
                            "all_routes_cooling",
                            &base_call_id,
                            &crate::Error::Provider(message.clone()),
                        );
                        Err(crate::Error::Provider(message))?;
                    }
                }
            }
            let mut stream = route_attempt_stream(
                attempt.clone(),
                store.clone(),
                current.clone(),
                network.clone(),
                cancellation.clone(),
            );
            loop {
                let next = tokio::select! {
                    _ = cancellation.cancelled() => return,
                    next = stream.next() => next,
                };
                let Some(event) = next else { return; };
                match event {
                    // Accepted, but nothing shown: another row can still answer.
                    Ok(event @ ModelEvent::Start { .. }) => yield event,
                    Ok(event) => {
                        if !emitted {
                            // The first event proves the route serves this
                            // turn; a cooldown armed by an earlier refusal is
                            // over, and the table on disk must forget it so
                            // the next process does not skip a live account.
                            if health.served(&current.request.model.model_id) {
                                persist_route_cooldowns(&store, &health).await;
                            }
                            // The conversation's cache now lives on this row,
                            // so the next turn may keep it there.
                            meters.pin(&current.conversation_id, &current.request.model.model_id);
                            // One line per invocation that names the row that
                            // answered, the row the owner picked and the
                            // answering row's label, so the log alone says who
                            // served a turn (an account hop shows up here).
                            tracing::info!(
                                call_id = %base_call_id,
                                requested = %requested,
                                served = %current.request.model.model_id,
                                served_label = %crate::provider::label_for(&current.request.model.model_id, &labels),
                                "turn served"
                            );
                        }
                        emitted = true;
                        yield event;
                    }
                    Err(error) if !emitted => {
                        // The row whose stream just failed, captured before a
                        // hand-over rewrites `current`, for the log line.
                        let previous = current.request.model.model_id.clone();
                        let now_ms = crate::provider::unix_now_ms();
                        if crate::provider::classify_transport(&error).is_some() {
                            crate::provider::log_terminal("network_hold_cap", &base_call_id, &error);
                            Err(crate::Error::Provider(error.to_string()))?;
                        }
                        let failure =
                            crate::provider::classify_failure(&error, None, None, &previous);
                        if failure.kind.cools_route() {
                            health.refused(&previous, &error.to_string(), now_ms);
                            persist_route_cooldowns(&store, &health).await;
                            // A 402/429 is the second-best source of the reset;
                            // the free meter is the first. Ask it now so a
                            // default cooldown is replaced by the exact instant.
                            if let Some(client) = &meter_client {
                                refresh_meter_now(&store, &health, &meters, &previous, client)
                                    .await;
                            }
                        } else {
                            tracing::warn!(
                                call_id = %base_call_id,
                                route = %previous,
                                kind = ?failure.kind,
                                error = %error,
                                "provider answer does not park the row"
                            );
                        }
                        let decision = crate::provider::decide(
                            &failure,
                            &crate::provider::DecisionContext {
                                route_id: &previous,
                                chain: &chain,
                                cursor,
                                cooldowns: &|route, now| health.availability(route, now),
                                attempts: &used,
                                now_ms,
                                emitted,
                                cancellation: cancellation.is_cancelled(),
                                on_fallback: switches > 0,
                                rate_attempt: rate_retries,
                            },
                        );
                        match decision.outcome {
                            crate::provider::DecisionOutcome::RetrySameGroup
                                if decision.target.as_deref() == Some(previous.as_str()) =>
                            {
                                // The same row after the wait the provider named
                                // (or jittered backoff): a burst on a live row is
                                // waited out here, never cooled and never hopped
                                // away from (F15/F16).
                                rate_retries += 1;
                                let wait = Duration::from_millis(decision.wait_ms.unwrap_or(0));
                                tracing::warn!(
                                    call_id = %base_call_id,
                                    route = %previous,
                                    wait_ms = wait.as_millis() as u64,
                                    attempt = rate_retries,
                                    error = %error,
                                    "the provider asked this row to slow down; retrying the same row"
                                );
                                tokio::select! {
                                    _ = cancellation.cancelled() => return,
                                    _ = tokio::time::sleep(wait) => {}
                                }
                                drop(stream);
                                current.call_id =
                                    format!("{base_call_id}:rate-wait-{rate_retries}");
                                stream = route_attempt_stream(
                                    attempt.clone(),
                                    store.clone(),
                                    current.clone(),
                                    network.clone(),
                                    cancellation.clone(),
                                );
                                continue;
                            }
                            crate::provider::DecisionOutcome::RetrySameGroup => {}
                            crate::provider::DecisionOutcome::Hold
                            | crate::provider::DecisionOutcome::Terminal => {}
                        }
                        // A quota refusal switches route at once; a rejected
                        // request on a row that was itself a hand-over hops at
                        // once too. A route that cannot be reached never
                        // reaches this line: the transport branch above owns it.
                        // The next row is the next *live* one in the derived
                        // chain (Go rows first, Direct last); the configured
                        // override is already part of that chain, so it cannot
                        // steer this turn to Direct ahead of an untried Go
                        // account. A refused row is never revisited.
                        if decision.outcome == crate::provider::DecisionOutcome::RetrySameGroup
                        {
                            // From the cursor: the row just refused sits
                            // before it, and every cooling row the walk passes
                            // is stepped over by `spend_route`. The configured
                            // override is already part of the chain, so it
                            // cannot steer the turn to Direct ahead of an
                            // untried Go account.
                            let live = spend_route(
                                &health,
                                &chain,
                                &mut current,
                                &mut cursor,
                                &base_call_id,
                            );
                            if live {
                                let fallback = current.request.model.model_id.clone();
                                used.push(fallback.clone());
                                switches += 1;
                                tracing::warn!(
                                    call_id = %base_call_id,
                                    from = %previous,
                                    to = %fallback,
                                    hop = switches,
                                    error = %error,
                                    "provider refused the request for this route; continuing on the next route"
                                );
                                drop(stream);
                                current.call_id = fallback_call_id(&base_call_id, switches);
                                stream = route_attempt_stream(
                                    attempt.clone(),
                                    store.clone(),
                                    current.clone(),
                                    network.clone(),
                                    cancellation.clone(),
                                );
                                continue;
                            }
                        }
                        // A request fault, or an auth/region refusal with no
                        // usable successor, is the turn's own end: return the
                        // provider's answer (logged, redacted) instead of a
                        // cooling list it has nothing to do with.
                        if decision.outcome == crate::provider::DecisionOutcome::Terminal {
                            crate::provider::log_terminal(
                                match failure.kind {
                                    crate::provider::FailureKind::Auth => "auth_fault",
                                    crate::provider::FailureKind::Region => "region_fault",
                                    _ => "request_fault",
                                },
                                &base_call_id,
                                &error,
                            );
                            Err(crate::Error::Provider(error.to_string()))?;
                        }
                        // A rate limit that outlived every retry on the only
                        // usable row is not "no route cooling": the row is live
                        // and asking us to slow down. Say that, and never print
                        // the contradictory cooling list.
                        if failure.kind == crate::provider::FailureKind::RateLimit {
                            let message = format!(
                                "the provider is rate limiting this request (429); {} retries over about {}s did not clear it. Nothing was charged; try again in a few seconds.",
                                rate_retries,
                                (rate_retries as u64).saturating_mul(5),
                            );
                            crate::provider::log_terminal(
                                "provider_rate_limited",
                                &base_call_id,
                                &error,
                            );
                            Err(crate::Error::Provider(message))?;
                        }
                        // Every row of the chain is cooling: wait for the
                        // earliest reset of this model (capped), or end with
                        // one named, labelled reason. Never another model.
                        // The provider's own answer is logged first, so the
                        // cause is never replaced by a cooling list again.
                        crate::provider::log_terminal("all_routes_cooling", &base_call_id, &error);
                        match when_no_row_can_serve(
                            &health,
                            &chain,
                            cursor,
                            &requested,
                            &cancellation,
                            &base_call_id,
                            &labels,
                            hold,
                        )
                        .await
                        {
                            Survive::Live => {
                                cursor = 0;
                                walks += 1;
                                current.call_id = format!("{base_call_id}:walk-{walks}");
                                drop(stream);
                                continue 'walk;
                            }
                            Survive::Cancelled => return,
                            Survive::Terminal(message) => {
                                Err(crate::Error::Provider(message))?;
                            }
                        }
                    }
                    Err(error) => {
                        // Output has already reached the client. A retry could
                        // duplicate a streamed tool call, so the invocation
                        // ends here with the error; Cursor resumes the turn
                        // from its last checkpoint, which is what turns a cut
                        // mid-answer into a resumed answer instead of a half
                        // one that looks final. The error names the fault so
                        // the resume log and the wire log show what happened.
                        if let Some(fault) = crate::provider::classify_transport(&error) {
                            tracing::warn!(
                                call_id = %base_call_id,
                                route = %current.request.model.model_id,
                                fault = fault.label(),
                                error = %error,
                                "provider stream cut after output; ending the invocation so Cursor resumes from its checkpoint"
                            );
                            Err(crate::Error::Provider(format!(
                                "the response was cut mid-answer ({}); Cursor resumes this turn from its last checkpoint: {error}",
                                fault.label()
                            )))?
                        }
                        Err(error)?
                    }
                }
            }
            } // 'walk
        })
}

/// The rows this turn may serve on, in priority order.
///
/// Owner, 2026-11-18: "The priority order should be this: OpenCode Go Key ->
/// Direct DeepSeek API key. So if there's another OpenCode Go Key, it has
/// higher priority over the direct deepseek api." The order is therefore
/// **derived from the rows**, never hand-kept in `model_fallbacks`, which had
/// hand-wired Go 1 → Go 2 → Direct and could never reach a third Go account:
/// Go 2's next hop came from the host entry `opencode.ai` → Direct, and
/// `sort_order` put Direct (99) ahead of Go 2 (100).
///
///  1. the account picked in the panel, else the row this turn started on;
///  2. every other Go row serving the same model (`same_model`, base_url on
///     opencode.ai), by sort_order then hash — so a newly added Go account
///     joins with no settings change;
///  3. the direct DeepSeek row(s) last, by sort_order then hash.
///
/// `model_fallbacks` stays an explicit override, but only where it cannot
/// break the rule: a hash entry naming a row not already in the chain appends
/// it *after* every Go row (it can add a hop, never put Direct ahead of an
/// untried Go account), and its targets are visited after the derived ones.
/// A row whose row is gone is skipped, as before.
///
/// The prompt cache pins a conversation to the account that last served it
/// (a Go cache read is $0.003/M against $0.15/M fresh, and the cache lives on
/// one account). When `pinned` names a row in the Go block, that row moves to
/// the front of the chain after the chat's own pick, so a live pinned account
/// keeps serving; a cooled pin is simply not chosen. The choice is taken from
/// the meter cache only: resolving a chain never touches the network, so a
/// hundred Go rows cost nothing to order.
async fn resolve_chain(
    store: &Store,
    invocation: &ModelInvocation,
    pinned: Option<&str>,
    meters: &crate::provider::Meters,
    now_ms: u64,
) -> Result<Vec<String>> {
    let primary = invocation.request.model.model_id.clone();
    let rows = store.models().await?;
    let Some(primary_row) = rows.iter().find(|row| row.model_hash == primary) else {
        // A plugin row or an id with no local config: the configured mapping is
        // the only thing that can answer.
        return Ok(vec![primary]);
    };
    // The picker lists one row per model, so a chat cannot name an account. The
    // one picked in the panel answers, whichever row the chat names.
    let routing = store.go_routing().await.unwrap_or_default();
    let on_go = is_go_row(primary_row);
    let first = rows
        .iter()
        .filter(|row| on_go && routing.picked.contains(&row.model_hash))
        .find(|row| same_go_family(primary_row, row) && !is_retired_row(row))
        .map_or(&primary, |row| &row.model_hash)
        .clone();
    if on_go && routing.mode == "off" {
        return Ok(vec![first]);
    }
    let go_rows: Vec<&crate::model::ModelConfig> = rows
        .iter()
        .filter(|row| row.model_hash != first && same_go_family(primary_row, row))
        .filter(|row| !is_retired_row(row))
        .collect();
    // DeepSeek Direct is a fallback for a DeepSeek model only. A Claude row
    // (or any other model) never borrows it: on 2026-11-20 Opus 5.5's chain was
    // [Opus, DeepSeek Direct], the hold waited for Direct's 60 s balance re-poll
    // instead of Opus's own reset, and 29 Opus turns ended "no configured route"
    // while Opus was seconds from coming back.
    let primary_is_deepseek = is_deepseek_model(primary_row);
    let direct_rows: Vec<&crate::model::ModelConfig> = rows
        .iter()
        .filter(|_| primary_is_deepseek)
        .filter(|row| row.model_hash != primary && !same_go_family(primary_row, row))
        .filter(|row| is_direct_deepseek(row))
        .collect();

    // The pin: the account that already holds this conversation's cache. It
    // is honoured only while the meter says it has room. When the pin is the
    // chat's own row it is already first; otherwise it moves right behind it,
    // and it never displaces the chat's own pick (that pick is the owner's
    // explicit choice).
    let pinned_live = pinned
        .filter(|route| {
            go_rows.iter().any(|row| row.model_hash == *route)
                && meters
                    .reading(route)
                    .and_then(|reading| reading.out_until(now_ms))
                    .is_none()
        })
        .map(str::to_owned);

    let mut chain = vec![first];
    // Which Go row follows: the pinned account while it is live (its cache
    // holds this conversation), then the panel's order, or in any other mode
    // the row with the most headroom.
    let lead_go = pinned_live.or_else(|| {
        if routing.mode == "order" {
            return None;
        }
        most_headroom(&go_rows, meters, now_ms).map(|row| row.model_hash.clone())
    });
    chain.extend(lead_go);
    for row in ordered(&go_rows) {
        if !chain.contains(&row.model_hash) {
            chain.push(row.model_hash.clone());
        }
    }
    let go_len = chain.len();
    for row in ordered(&direct_rows) {
        if !chain.contains(&row.model_hash) {
            chain.push(row.model_hash.clone());
        }
    }

    // The explicit override may add hops. It is applied after the derived
    // order, so it can never place Direct ahead of an untried Go row, and a
    // row it names that is already present keeps its derived position. It may
    // only name another account of the SAME model (owner, 2026-12-16: a chat
    // is never answered by another model). The host-wide `opencode.ai` entry
    // otherwise sent SubQ Savant chats to DeepSeek Direct.
    let overrides = store.model_fallbacks().await.unwrap_or_default();
    let host = host_of(primary_row);
    let mut extra: Vec<String> = Vec::new();
    for target in [overrides.get(&primary), overrides.get(&host)].into_iter().flatten() {
        let target = target.trim();
        if target.is_empty() || chain.iter().any(|row| row == target) || extra.iter().any(|row| row == target)
        {
            continue;
        }
        let same_model = |row: &crate::model::ModelConfig| {
            same_go_family(primary_row, row)
                || (primary_is_deepseek && is_deepseek_model(row))
        };
        if rows
            .iter()
            .any(|row| row.model_hash == target && !is_retired_row(row) && same_model(row))
        {
            extra.push(target.to_owned());
        }
    }
    chain.extend(extra);
    // `go_len` documents where the Go block ends; the direct rows follow it.
    debug_assert!(chain.len() >= go_len);
    Ok(chain)
}

/// The live Go row with the most headroom in its tightest window, by
/// sort_order then hash. A row the meter does not know yet counts as full
/// headroom (0 %): it has served nothing this process has seen, and the first
/// real call decides. Used only for a new conversation, or when a pin cooled;
/// a conversation that already has a live pin keeps it.
fn most_headroom<'a>(
    go_rows: &[&'a crate::model::ModelConfig],
    meters: &crate::provider::Meters,
    now_ms: u64,
) -> Option<&'a crate::model::ModelConfig> {
    // The row with the least-loaded tightest window has the most headroom.
    // `ordered` is sort_order then hash, and a strict comparison keeps the
    // earliest row on a tie, so the choice is stable.
    let mut best: Option<(&crate::model::ModelConfig, f64)> = None;
    for row in ordered(go_rows) {
        if meters
            .reading(&row.model_hash)
            .and_then(|reading| reading.out_until(now_ms))
            .is_some()
        {
            continue;
        }
        let percent = meters
            .reading(&row.model_hash)
            .and_then(|reading| reading.tightest().map(|(_, percent)| percent))
            .unwrap_or(0.0);
        if best.is_none_or(|(_, current)| percent < current) {
            best = Some((row, percent));
        }
    }
    best.map(|(row, _)| row)
}

/// Two rows are one Go family when both are OpenCode Go rows for the same
/// model id. `deepseek-v4.1-flash` on both accounts is one family; a
/// hypothetical second Go model is another.
fn same_go_family(primary: &crate::model::ModelConfig, candidate: &crate::model::ModelConfig) -> bool {
    is_go_row(candidate) && candidate.model_id == primary.model_id
}

fn is_go_row(row: &crate::model::ModelConfig) -> bool {
    reqwest::Url::parse(row.base_url.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| host == "opencode.ai" || host.ends_with(".opencode.ai"))
}

/// A row whose key is gone. The bridge HIDES a row instead of deleting it when
/// its OpenCode key is forgotten or signed out, so an open chat that names it
/// can finish (owner, 2026-11-29). Such a row still resolves by hash and is
/// still a legitimate `primary` when a chat picks it, but it must never be a
/// hop in another row's chain: it can only ever answer "no key", and it would
/// spend a fallback slot that a live account needed.
///
/// Do not confuse this with a hidden CARRIER. Since 2026-12-08 the picker shows
/// one row per model and every other saved account is a hidden row with a real
/// key, which MUST stay in the chain; that is what gives automatic routing
/// between accounts. Only an empty key marks a retired row.
fn is_retired_row(row: &crate::model::ModelConfig) -> bool {
    row.api_key.trim().is_empty()
}

fn is_direct_deepseek(row: &crate::model::ModelConfig) -> bool {
    reqwest::Url::parse(row.base_url.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .is_some_and(|host| host == "api.deepseek.com" || host.ends_with(".api.deepseek.com"))
}

/// A row that serves the stock DeepSeek model: the direct API, or a Go row
/// whose model id names DeepSeek. Only these may fall back to DeepSeek Direct.
/// Another provider's DeepSeek (Oathbreaker's abliterated 1214) is a different
/// model under a name the owner chose to tell them apart, so a refusal there
/// must never be answered by Direct.
fn is_deepseek_model(row: &crate::model::ModelConfig) -> bool {
    is_direct_deepseek(row) || (is_go_row(row) && row.model_id.to_ascii_lowercase().contains("deepseek"))
}

fn host_of(row: &crate::model::ModelConfig) -> String {
    reqwest::Url::parse(row.base_url.trim())
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_default()
}

/// Stable order inside a class: `sort_order`, then hash, so two runs over the
/// same rows always try them in the same order.
fn ordered<'a>(rows: &[&'a crate::model::ModelConfig]) -> Vec<&'a crate::model::ModelConfig> {
    let mut rows = rows.to_vec();
    rows.sort_by(|left, right| {
        left.sort_order
            .cmp(&right.sort_order)
            .then_with(|| left.model_hash.cmp(&right.model_hash))
    });
    rows
}

/// Loads the on-disk cooldown table into this turn's health table. A read
/// failure is not allowed to fail the turn: the protocol still works, it just
/// costs the one wasted refusal this table exists to prevent.
async fn restore_route_cooldowns(store: &Store, health: &crate::provider::RouteHealth) {
    match store.route_cooldowns().await {
        Ok(mut stored) => {
            // A paid-account meter entry must never outlive the rule change for
            // a free row: a `-free` row was cooled for a Go monthly reset
            // (58 h) while the same key still answered it 200. Drop those
            // entries here and write the cleaned table once, so the next turn
            // and the next process start without them.
            let routes = stored.keys().cloned().collect::<Vec<_>>();
            let mut dropped = false;
            for route in routes {
                let Ok(Some(row)) = store.model(&route).await else {
                    continue;
                };
                if crate::model::is_free_model(&row.model_id)
                    && stored.get(&route).is_some_and(|cooldown| cooldown.source == "meter")
                {
                    stored.remove(&route);
                    dropped = true;
                }
            }
            health.restore(&stored, crate::provider::unix_now_ms());
            if dropped {
                if let Err(error) = store.set_route_cooldowns(stored).await {
                    tracing::warn!(%error, "could not remove a free row's meter cooldown");
                }
            }
        }
        Err(error) => tracing::warn!(%error, "could not read the route cooldown table"),
    }
}

/// The client for the free usage meters, the only outbound calls here that are
/// not model calls. None in unit tests: their rows name real providers, and one
/// test run tried 41 usage requests with made-up keys.
fn meter_client() -> Option<reqwest::Client> {
    if cfg!(test) {
        return None;
    }
    reqwest::Client::builder()
        .timeout(crate::provider::meter_timeout())
        .build()
        .ok()
}

/// Reads one row's free meter right now and feeds the result in. Called when a
/// route refuses: the refusal already told us the row is out, and the meter is
/// the cheapest way to learn *until when* instead of leaving the class default
/// (30 min for a dry balance, 15 for a quota window) in place.
///
/// A meter failure leaves the refusal's cooldown untouched — the turn must not
/// be affected by a capacity probe.
async fn refresh_meter_now(
    store: &Store,
    health: &crate::provider::RouteHealth,
    meters: &crate::provider::Meters,
    route: &str,
    client: &reqwest::Client,
) {
    let Ok(Some(row)) = store.model(route).await else {
        return;
    };
    if crate::model::is_free_model(&row.model_id) {
        meters.clear(route);
        health.clear_meter_cooldown(route);
        return;
    }
    let Some(kind) = crate::provider::meter_kind(&row.base_url) else {
        return;
    };
    // The row's own key, sent only to its own provider's usage endpoint.
    let key = row.api_key.clone();
    if key.trim().is_empty() {
        return;
    }
    let now = crate::provider::unix_now_ms();
    let request = client
        .get(crate::provider::meter_url(kind))
        .bearer_auth(&key)
        .timeout(crate::provider::meter_timeout());
    let body = match request.send().await {
        Ok(response) if response.status().is_success() => response.json::<serde_json::Value>().await.ok(),
        Ok(response) => {
            tracing::debug!(route = %route, status = %response.status(), "meter answered non-success");
            None
        }
        Err(error) => {
            tracing::debug!(route = %route, %error, "meter request failed");
            None
        }
    };
    let Some(body) = body else {
        meters.record_failure(route, now);
        return;
    };
    let Some(reading) = crate::provider::parse_meter(kind, &body, now) else {
        meters.record_failure(route, now);
        return;
    };
    log_meter_summary(route, &reading);
    meters.record(route, reading);
    meters.apply_to(health, now);
}

/// One line per changed reading, not per poll: the go/nogo is visible in the
/// log without a meter call per line.
fn log_meter_summary(route: &str, reading: &crate::provider::MeterReading) {
    if reading.available == Some(false) {
        tracing::info!(
            route = %route,
            balance_usd = reading.balance_usd,
            "meter: direct route has no balance"
        );
    } else if let Some((window, percent)) = reading.tightest() {
        tracing::debug!(route = %route, window, percent, "meter reading");
    }
}

/// One background pass over every configured Go and direct row. The engine
/// spawns this once; each iteration reads what is due from the cache's own
/// intervals, so a cooling row is re-read every 15 s and a healthy one every
/// 60 s, with backoff after failures. Keys never leave this function except in
/// the Authorization header of the row's own provider.
pub(crate) async fn poll_meters_once(
    store: &Store,
    health: &crate::provider::RouteHealth,
    meters: &crate::provider::Meters,
    client: &reqwest::Client,
) {
    let Ok(rows) = store.models().await else {
        return;
    };
    let now = crate::provider::unix_now_ms();
    let mut cleared = false;
    for row in rows {
        let Some(kind) = crate::provider::meter_kind(&row.base_url) else {
            continue;
        };
        let route = row.model_hash.clone();
        // The Go meter measures the paid allowance; a free row does not spend
        // it, so its reading must not cool the row. Clear a reading left by an
        // older process and keep the cooldown table honest.
        if crate::model::is_free_model(&row.model_id) {
            meters.clear(&route);
            cleared |= health.clear_meter_cooldown(&route);
            continue;
        }
        // Skip a row whose last reading is younger than its own interval.
        let last = meters.reading(&route).map(|reading| reading.read_at_ms).unwrap_or(0);
        let interval = meters.interval_for(&route, now);
        if now.saturating_sub(last) < interval.as_millis() as u64 {
            continue;
        }
        if row.api_key.trim().is_empty() {
            continue;
        }
        let request = client
            .get(crate::provider::meter_url(kind))
            .bearer_auth(&row.api_key)
            .timeout(crate::provider::meter_timeout());
        let body = match request.send().await {
            Ok(response) if response.status().is_success() => {
                response.json::<serde_json::Value>().await.ok()
            }
            Ok(_) | Err(_) => None,
        };
        match body.and_then(|body| crate::provider::parse_meter(kind, &body, crate::provider::unix_now_ms())) {
            Some(reading) => {
                meters.record(&route, reading);
            }
            None => meters.record_failure(&route, crate::provider::unix_now_ms()),
        }
    }
    meters.apply_to(health, crate::provider::unix_now_ms());
    if cleared {
        persist_route_cooldowns(store, health).await;
    }
}

/// Writes the live cooldown table back, so the next turn (and the next
/// process) starts on a row that serves. Best effort for the same reason as
/// `restore_route_cooldowns`: a store write must not end a turn that a
/// provider is serving.
async fn persist_route_cooldowns(store: &Store, health: &crate::provider::RouteHealth) {
    let table = health.persistable(crate::provider::unix_now_ms());
    if let Err(error) = store.set_route_cooldowns(table).await {
        tracing::warn!(%error, "could not write the route cooldown table");
    }
}

/// Moves `current` to the row at or after `from` in the chain that is live (or
/// whose half-open probe this turn wins). Returns `false` when every row from
/// there on is cooling, in which case `current` is left on the last one so the
/// caller's message can name it. `cursor` advances past every row this walks,
/// cooling or taken, so the row the turn actually attempted is never retried
/// later in the same turn.
fn spend_route(
    health: &crate::provider::RouteHealth,
    chain: &[String],
    current: &mut ModelInvocation,
    cursor: &mut usize,
    call_id: &str,
) -> bool {
    let now = crate::provider::unix_now_ms();
    let mut index = *cursor;
    while index < chain.len() {
        let route = &chain[index];
        match health.acquire(route, now) {
            RouteSlot::Live | RouteSlot::Probe => {
                current.request.model.model_id = route.clone();
                *cursor = index + 1;
                return true;
            }
            RouteSlot::Cooling(cooldown) => {
                tracing::info!(
                    call_id = %call_id,
                    route = %route,
                    class = cooldown.class.label(),
                    until_ms = cooldown.until_ms,
                    "route is cooling; skipping it"
                );
                index += 1;
            }
        }
    }
    *cursor = index;
    false
}

/// The call id of a hand-over. The first hop keeps the bare `:fallback`
/// suffix so its recorded calls stay recognisable; later hops number
/// themselves, because `llm_calls.call_id` is a primary key and every attempt
/// needs its own id.
fn fallback_call_id(base_call_id: &str, hop: u32) -> String {
    if hop <= 1 {
        format!("{base_call_id}:fallback")
    } else {
        format!("{base_call_id}:fallback-{hop}")
    }
}

/// Where a reachability probe should knock for this row: the provider host and
/// port the request would go to. `None` when the row is gone or its URL cannot
/// be read, in which case the request itself is the probe.
async fn provider_target(store: &Store, route: &str) -> Option<String> {
    store.model(route).await.ok().flatten().and_then(|row| row.request_url().ok())
}

impl InferenceRegistry {
    pub fn new(
        store: Store,
        provider: Arc<dyn Provider>,
        beacon: crate::api::cursor::beacon::RuntimeBeacon,
    ) -> Self {
        let route_health = Arc::new(crate::provider::RouteHealth::new());
        let turns_in_flight = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let meters = Arc::new(crate::provider::Meters::new());
        let raw_provider = provider.clone();
        let provider: Arc<dyn Provider> = Arc::new(
            PreEventRetryProvider::with_health(provider, store.clone(), route_health.clone())
                .with_in_flight(turns_in_flight.clone())
                .with_meters(meters.clone()),
        );
        let registry = Self {
            inner: Arc::new(Inner {
                store,
                provider,
                raw_provider,
                sessions: Mutex::new(HashMap::new()),
                route_health,
                meters,
                turns_in_flight,
                beacon,
                measured: Arc::new(std::sync::Mutex::new(HashMap::new())),
            }),
        };
        registry.spawn_meter_poller();
        registry
    }

    /// One background task reading every row's free meter on its own interval.
    /// It is a cache writer: a slow or failed poll never reaches a turn.
    fn spawn_meter_poller(&self) {
        let store = self.inner.store.clone();
        let health = self.inner.route_health.clone();
        let meters = self.inner.meters.clone();
        tokio::spawn(async move {
            let Some(client) = meter_client() else { return };
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(5));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                poll_meters_once(&store, &health, &meters, &client).await;
            }
        });
    }

    /// The cooldown table, for `GET /__byok-api__/api/route-health`.
    pub fn route_health(&self) -> serde_json::Value {
        let now = crate::provider::unix_now_ms();
        serde_json::json!({
            "now_ms": now,
            "routes": self.inner.route_health.snapshot(now),
            "meters": self.inner.meters.snapshot(now),
            "pins": self.inner.meters.pin_snapshot(),
        })
    }

    /// Whether a provider call is streaming right now, for the idle-gated
    /// engine swap (`bridge/_swap_engine_idle.mjs`). Counted per invocation,
    /// so a chat between two model turns and a compaction both read as idle;
    /// a streaming reply, a tool-call argument stream and a subagent's call
    /// all read as busy.
    pub async fn idle(&self) -> serde_json::Value {
        let in_flight = self
            .inner
            .turns_in_flight
            .load(std::sync::atomic::Ordering::Acquire);
        let sessions = self.inner.sessions.lock().await.len();
        serde_json::json!({
            "idle": in_flight == 0,
            "provider_calls_in_flight": in_flight,
            "open_sessions": sessions,
            "pid": std::process::id(),
        })
    }

    pub async fn contains(&self, request_id: &str) -> bool {
        self.inner.sessions.lock().await.contains_key(request_id)
    }

    /// One prompt through the SAME route policy a chat turn uses: the derived
    /// account chain, the shared cooldown table and meters, the hand-over on a
    /// quota refusal, the exhaustion hold. Owner, 2026-12-14: "Why doesn't it
    /// just use the same system as reversecursor/flash, that way if we make a
    /// change in 1 thing, they all get the same update". The goal judge used to
    /// keep its own copy of the account loop and its own quota memory; it now
    /// asks here, so a routing fix lands for chats and the judge at once.
    ///
    /// `hold_cap` bounds the exhaustion hold (a chat may wait up to fifteen
    /// minutes for an account to reset; a caller with its own deadline must
    /// not). Returns the answer text, the row that answered (by its picker
    /// name), and that row's id.
    pub async fn ask(
        &self,
        model_hash: &str,
        prompt: String,
        effort: Option<String>,
        max_output_tokens: Option<u64>,
        hold_cap: Duration,
    ) -> Result<RoutedAnswer> {
        let call_id = format!("routed-ask:{}", uuid::Uuid::new_v4());
        let mut model = ModelSpec::new(model_hash);
        model.max_output_tokens = max_output_tokens;
        if let Some(effort) = effort.filter(|effort| !effort.trim().is_empty()) {
            model.reasoning.effort = Some(effort.trim().to_ascii_lowercase());
            model.reasoning.enabled = true;
        }
        let invocation = ModelInvocation {
            call_id: call_id.clone(),
            run_id: call_id.clone(),
            conversation_id: call_id.clone(),
            provider_call_index: 0,
            request: ModelRequest {
                prompt: PromptSpec { instructions: String::new(), tools: Vec::new() },
                model,
                history: vec![ProjectedMessage {
                    message_id: "routed-ask:0".into(),
                    role: Role::User,
                    content: ProjectedContent::Parts(vec![ContentPart::Text { text: prompt }]),
                }],
            },
        };
        let cancellation = CancellationToken::new();
        let _cancel_on_drop = cancellation.clone().drop_guard();
        let hold = HoldTiming { cap: hold_cap.min(HoldTiming::PRODUCTION.cap), recheck: HoldTiming::PRODUCTION.recheck };
        let in_flight = InFlightGuard::new(self.inner.turns_in_flight.clone());
        let meter_client = meter_client();
        let mut stream = route_policy_stream(
            self.inner.raw_provider.clone(),
            self.inner.store.clone(),
            self.inner.route_health.clone(),
            self.inner.meters.clone(),
            crate::provider::NetworkWait::hold_and_probe(),
            meter_client,
            invocation,
            cancellation,
            in_flight,
            hold,
        );
        let mut text = String::new();
        let mut usage = Usage::default();
        let mut done = false;
        while let Some(event) = stream.next().await {
            match event? {
                ModelEvent::TextDelta(delta) => text.push_str(&delta),
                ModelEvent::Usage(more) => usage += more,
                ModelEvent::Done(_) => done = true,
                _ => {}
            }
        }
        if !done {
            return Err(Error::Provider("model stream ended without completion".into()));
        }
        let served = self.inner.store.answered_route(&call_id).await?;
        let label = match &served {
            Some(hash) => self.inner.store.model(hash).await?.map(|row| row.display_name),
            None => None,
        };
        Ok(RoutedAnswer { text, route: served, label, usage })
    }

    /// Test seam: a subscription to an existing session's event stream.
    #[cfg(test)]
    pub async fn events_for_test(
        &self,
        request_id: &str,
    ) -> broadcast::Receiver<SessionEvent> {
        self.inner
            .sessions
            .lock()
            .await
            .get(request_id)
            .expect("session")
            .events
            .subscribe()
    }

    /// A background Task completion reaches BYOK as a legacy
    /// `ConversationAction` append, not as another RunInference invocation.
    /// When the parent has already finished its model turn, no provider work
    /// remains; leaving the SSE and its heartbeat open keeps Cursor's subagent
    /// tab on "Planning next moves" indefinitely. Close the idle session so
    /// the client observes the completed run. An active invocation is left
    /// alone: its own result round owns the session.
    pub async fn finish_idle_after_subagent_completion(&self, request_id: &str) -> bool {
        let session = {
            self.inner
                .sessions
                .lock()
                .await
                .get(request_id)
                .cloned()
        };
        let Some(session) = session else {
            return false;
        };
        if !session.cancellation.lock().await.is_empty() {
            return false;
        }
        session.finish().await;
        true
    }

    async fn get_or_create(&self, request_id: &str) -> Arc<Session> {
        let mut sessions = self.inner.sessions.lock().await;
        if let Some(session) = sessions.get(request_id) {
            return session.clone();
        }
        sessions.retain(|_, session| !session.abandoned());
        let (events, _) = broadcast::channel(1024);
        let session = Arc::new(Session {
            request_id: request_id.into(),
            store: self.inner.store.clone(),
            provider: self.inner.provider.clone(),
            state: Mutex::new(SessionState {
                run: None,
                resolved: None,
                display_name: None,
                prompt_family: None,
                context_window_tokens: None,
                next_call: 0,
            }),
            ready: Notify::new(),
            events,
            invoke_gate: Mutex::new(()),
            cancellation: Mutex::new(HashMap::new()),
            readers: Default::default(),
            client_gone: Mutex::new(CancellationToken::new()),
            client_seen_at_ms: Arc::new(std::sync::atomic::AtomicU64::new(
                crate::provider::unix_now_ms(),
            )),
            heartbeat_stop: CancellationToken::new(),
            beacon: self.inner.beacon.clone(),
            measured: self.inner.measured.clone(),
        });
        sessions.insert(request_id.into(), session.clone());
        session
    }

    async fn remove(&self, request_id: &str, session: &Arc<Session>) {
        let mut sessions = self.inner.sessions.lock().await;
        if sessions
            .get(request_id)
            .is_some_and(|candidate| Arc::ptr_eq(candidate, session))
        {
            sessions.remove(request_id);
        }
    }

    /// `append` creates a session for any request id it has not seen, because
    /// the first `RunRequest` arrives that way. Every later frame for the same
    /// id then finds itself `known` — including a `FinishRun` that arrives after
    /// Cursor already closed the SSE and the `stream` body removed the session
    /// (§172's exact case). Creating a session for it and keeping it is a leak:
    /// on 2026-11-18 the registry held every request id of the day, each with a
    /// 1024-frame broadcast buffer, and no path ever dropped them. A frame that
    /// had nothing to close is dropped here; a run request or an invocation
    /// keeps its session.
    fn keeps_a_session_after(message: &inf::RunInferenceClientMessage, existed: bool) -> bool {
        use inf::run_inference_client_message::Message;
        match message.message.as_ref() {
            Some(Message::RunRequest(_)) | Some(Message::InvokeModel(_)) => true,
            // An existing session's FinishRun is its own close path.
            Some(Message::FinishRun(_)) => existed,
            _ => existed,
        }
    }

    pub async fn append(
        &self,
        request_id: &str,
        message: inf::RunInferenceClientMessage,
    ) -> Result<()> {
        let existed = self.contains(request_id).await;
        let keeps = Self::keeps_a_session_after(&message, existed);
        let session = self.get_or_create(request_id).await;
        // Any append is the client talking to this session; refresh its lease
        // before the frame is handled (a FinishRun is the last one it sends).
        session.client_seen();
        match message.message {
            Some(inf::run_inference_client_message::Message::RunRequest(run)) => {
                session.accept_run(run).await;
            }
            Some(inf::run_inference_client_message::Message::InvokeModel(invoke)) => {
                let session = session.clone();
                let cancellation = CancellationToken::new();
                session.cancellation.lock().await.insert(invoke.invocation_id.clone(), cancellation.clone());
                tokio::spawn(async move {
                    let invocation_id = invoke.invocation_id.clone();
                    let result = session.invoke(invoke, cancellation).await;
                    session.cancellation.lock().await.remove(&invocation_id);
                    if let Err(error) = result {
                        tracing::warn!(
                            request_id = session.request_id,
                            error = %error,
                            "Cursor RunInference invoke failed"
                        );
                        // Every `?` inside `invoke` lands here. Logging it alone
                        // left Cursor waiting for an InvocationEnd that never
                        // came: eight chats sat on "Planning next moves" for an
                        // hour after a burst of store errors (2026-12-20).
                        session.end_error(&invocation_id, &error.to_string());
                    }
                });
            }
            Some(inf::run_inference_client_message::Message::CancelInvocation(cancel)) => {
                session.cancel(&cancel.invocation_id).await;
            }
            Some(inf::run_inference_client_message::Message::FinishRun(finish)) => {
                session.finish_run(&finish).await;
                if session.heartbeat_stop.is_cancelled() && session.events.receiver_count() == 0 {
                    self.remove(request_id, &session).await;
                }
            }
            Some(inf::run_inference_client_message::Message::ClientHeartbeat(_)) => {}
            Some(inf::run_inference_client_message::Message::AgentEvent(event)) => {
                tracing::debug!(
                    request_id = session.request_id,
                    method = event.method_name,
                    "Cursor RunInference agent event"
                );
            }
            None => {}
        }
        if !keeps {
            self.remove(request_id, &session).await;
        }
        Ok(())
    }
}

impl Session {
    async fn accept_run(&self, run: inf::RunInferenceRunRequest) {
        let requested = run.requested_model.clone();
        let requested_id = requested
            .as_ref()
            .map(|model| model.model_id.as_str())
            .filter(|id| !id.is_empty());
        let mut resolved = requested.clone();
        let mut display_name = None;
        let mut prompt_family = None;
        let mut context_window_tokens = None;
        if let Some(requested_id) = requested_id {
            match resolve_local_model_hash(&self.store, requested_id).await {
                Ok(Some(hash)) => {
                    if let Ok(Some(config)) = self.store.model(&hash).await {
                        prompt_family = Some(PromptFamily::for_model(config.model_type, &config.model_id));
                        display_name = Some(config.display_name);
                        context_window_tokens = config.context_window_tokens;
                    }
                    if let Some(model) = resolved.as_mut() {
                        // Keep the level a Task child's slug names
                        // (`<hash>-<context>-max`): the RunReady reply and the later
                        // InvokeModel both read this string, and it is the only
                        // place the child's chosen effort survives. Rewriting it
                        // to the bare hash ran every child at its row default.
                        model.model_id = local_model_selection(requested_id, &hash);
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(
                        request_id = self.request_id,
                        error = %error,
                        "Cursor RunInference model lookup failed"
                    );
                }
            }
        }
        let mut state = self.state.lock().await;
        state.run = Some(run.clone());
        state.resolved = resolved;
        state.display_name = display_name;
        state.prompt_family = prompt_family;
        state.context_window_tokens = context_window_tokens;
        drop(state);
        tracing::info!(
            request_id = self.request_id,
            conversation_id = run.conversation_id,
            model = run
                .requested_model
                .as_ref()
                .map(|model| model.model_id.as_str())
                .unwrap_or(""),
            agent_mode = run.agent_mode.as_deref().unwrap_or(""),
            "Cursor RunInference run accepted"
        );
        self.ready.notify_waiters();
    }

    /// A FinishRun with `turn_completed=false` is not the end of the run: Cursor
    /// sends it between model turns and follows with `turn_completed=true`.
    /// Closing on the first one removed the session, so the completion append
    /// later looked like an unreadable ConversationAction and the UI stayed on
    /// "Planning next moves".
    async fn finish_run(&self, finish: &inf::RunInferenceFinishRun) {
        if !finish.aborted && finish.turn_completed == Some(false) {
            tracing::info!(
                request_id = self.request_id,
                "deferring FinishRun because the turn is not complete"
            );
            return;
        }
        self.finish().await;
    }

    async fn finish(&self) {
        self.heartbeat_stop.cancel();
        for (_, cancellation) in self.cancellation.lock().await.drain() {
            cancellation.cancel();
        }
        let _ = self.events.send(SessionEvent::Close);
    }

    async fn fresh_client_gone(&self) -> ClientGoneGuard {
        self.client_seen();
        let mut token = self.client_gone.lock().await;
        if token.is_cancelled() {
            *token = CancellationToken::new();
        }
        self.readers.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        ClientGoneGuard { token: token.clone(), readers: self.readers.clone() }
    }

    /// Records that a Cursor stream (or an append from one) is alive.
    fn client_seen(&self) {
        self.client_seen_at_ms
            .store(crate::provider::unix_now_ms(), std::sync::atomic::Ordering::Release);
    }

    /// How long the session has had no listener. `None` when a client was seen
    /// within the lease.
    fn client_absent_for(&self) -> Option<Duration> {
        let seen = self
            .client_seen_at_ms
            .load(std::sync::atomic::Ordering::Acquire);
        let now = crate::provider::unix_now_ms();
        let idle = now.saturating_sub(seen);
        (idle > CLIENT_LEASE.as_millis() as u64).then(|| Duration::from_millis(idle))
    }

    fn abandoned(&self) -> bool {
        self.events.receiver_count() == 0
            && self.client_absent_for().is_some_and(|absent| absent > ABANDONED_AFTER)
    }

    fn start_heartbeat(self: &Arc<Self>, stop: CancellationToken) {
        let session = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {
                        // The heartbeat is also the lease's clock: Cursor's own
                        // client heartbeats arrive through `append`, and this
                        // outbound ping is what a reading client answers. A
                        // session with no client therefore lets its lease lapse.
                        session.send_server(
                            inf::run_inference_server_message::Message::Heartbeat(
                                inf::RunInferenceHeartbeat::default(),
                            ),
                        );
                    }
                }
            }
        });
    }

    fn send_finished_tool_call(&self, invocation_id: &str, index: usize, call: &ToolCallState) {
        let args = if call.args.is_empty() { "{}" } else { &call.args };
        self.send_tool_call_part(invocation_id, index, &call.call_id, &call.name, args, true);
    }

    async fn cancel(&self, invocation_id: &str) {
        if let Some(cancellation) = self.cancellation.lock().await.get(invocation_id) {
            cancellation.cancel();
        }
        tracing::info!(
            request_id = self.request_id,
            invocation_id,
            "Cursor RunInference invocation cancelled"
        );
    }

    async fn invoke(&self, invoke: inf::RunInferenceInvokeModel, cancellation: CancellationToken) -> Result<()> {
        self.beacon.set_invoke();
        let _gate = self.invoke_gate.lock().await;
        let client_gone = self.client_gone.lock().await.clone();
        let invocation_id = invoke.invocation_id.clone();
        let Some(request) = invoke.request.clone() else {
            self.end_error(&invocation_id, "RunInference invoke_model has no request");
            return Ok(());
        };
        let (run, fallback_model, context_window_tokens) = {
            let state = self.state.lock().await;
            (
                state.run.clone(),
                state.resolved.clone(),
                state.context_window_tokens,
            )
        };
        let requested = request
            .requested_model
            .clone()
            .or_else(|| run.as_ref().and_then(|run| run.requested_model.clone()))
            .or(fallback_model);
        let requested_id = request
            .requested_model
            .as_ref()
            .map(|model| model.model_id.clone())
            .or_else(|| request.model_id.clone())
            .or_else(|| requested.as_ref().map(|model| model.model_id.clone()))
            .or_else(|| {
                run.as_ref()
                    .and_then(|run| run.requested_model.clone())
                    .map(|model| model.model_id)
            })
            .filter(|id| !id.is_empty());
        let Some(requested_id) = requested_id else {
            self.end_error(&invocation_id, "RunInference invoke_model has no model");
            return Ok(());
        };
        let Some(hash) = resolve_local_model_hash(&self.store, &requested_id).await? else {
            self.end_error(
                &invocation_id,
                &format!("no local model configured for {requested_id}"),
            );
            return Ok(());
        };
        let conversation_id = run
            .as_ref()
            .map(|run| run.conversation_id.clone())
            .filter(|id| !id.is_empty())
            .or_else(|| request.conversation_id.clone())
            .unwrap_or_else(|| self.request_id.clone());
        let measured_conversation = conversation_id.clone();
        // The row's own model id decides the token density of the history trim.
        let row_model_id = self
            .store
            .model(&hash)
            .await
            .ok()
            .flatten()
            .map(|config| config.model_id);
        // Non-Claude rows are measured at DENSE_CHARS_PER_TOKEN. Anthropic rows
        // keep four: their API takes the prompt and the output separately, and a
        // denser estimate there would trim more history than needed.
        let base_chars_per_token = match row_model_id.as_deref() {
            Some(id) if id.starts_with("claude-") => 4,
            Some(_) => crate::model::DENSE_CHARS_PER_TOKEN,
            None => 4,
        };
        // The provider's own count beats the default: if this conversation's
        // last answered request held more tokens than the estimate said, measure
        // at the density it really has (2026-12-18: an Opus chat estimated under
        // its 772K budget held 991,548 real tokens, then 1,006,335, and every
        // retry was refused "prompt is too long" for 135 turns).
        let measured = self.measured.lock().ok().and_then(|table| table.get(&conversation_id).copied());
        let chars_per_token = base_chars_per_token;
        let permille = undercount_permille(measured);
        let trim_window = calibrated_window(context_window_tokens, permille);
        if permille > 1_000 {
            tracing::info!(
                request_id = self.request_id,
                undercount_permille = permille,
                window = ?context_window_tokens,
                trim_window = ?trim_window,
                measured_tokens = measured.map(|m| m.tokens),
                estimated_tokens = measured.map(|m| m.estimated),
                "this conversation runs larger than its estimate; trimming to its measured size"
            );
        }
        let model_request = build_model_request_at(
            &request,
            &hash,
            &requested,
            trim_window,
            run.as_ref()
                .and_then(|run| run.subagent_type_name.as_deref())
                .is_some_and(|name| !name.is_empty()),
            row_model_id.as_deref(),
            chars_per_token,
        )?;
        // The base-density estimate of exactly what goes out, paired later with
        // the provider's count for it. Always at the base density, so the
        // correction never compounds on itself.
        let estimated_at_base = estimate_context_tokens_at(
            &model_request.prompt,
            &model_request.history,
            base_chars_per_token,
        );
        let provider_call_index = {
            let mut state = self.state.lock().await;
            let index = state.next_call;
            state.next_call = state.next_call.saturating_add(1);
            index
        };
        let model = ModelInvocation {
            call_id: invocation_id.clone(),
            run_id: self.request_id.clone(),
            conversation_id,
            provider_call_index,
            request: model_request,
        };
        tracing::info!(
            request_id = self.request_id,
            invocation_id,
            model = hash,
            messages = model.request.history.len(),
            tools = model.request.prompt.tools.len(),
            image_bytes = history_image_bytes(&model.request.history),
            "Cursor RunInference invocation started"
        );
        if client_gone.is_cancelled() || cancellation.is_cancelled() {
            tracing::info!(
                request_id = self.request_id,
                invocation_id,
                "Cursor RunInference client gone before provider call"
            );
            return Ok(());
        }
        // The listener that will read this stream may have died after the last
        // invocation: §168 only cancels the invocation whose response was
        // dropped, and every later invocation starts a fresh token. Cooking
        // here bills a turn nobody can see (66.6M input tokens on 2026-11-17).
        if let Some(absent) = self.client_absent_for() {
            tracing::warn!(
                request_id = self.request_id,
                invocation_id,
                absent_s = absent.as_secs(),
                "no Cursor stream, append or heartbeat for this session; not starting the provider call"
            );
            self.end_error(
                &invocation_id,
                "the Cursor client that owns this run is gone",
            );
            return Ok(());
        }
        self.send_response(
            &invocation_id,
            inf::inference_stream_response::Response::InvocationId(
                inf::InferenceInvocationIdInfo {
                    invocation_id: invocation_id.clone(),
                },
            ),
        );
        // The beacon's phase markers are how a stall names itself. The 20:12:04Z
        // incident froze on the line after this one (invocation `-126-hbm4`
        // logged its start and no `llm_calls` row ever appeared), so a wedged
        // engine now reports "provider" instead of staying silent.
        self.beacon.set_provider();
        let mut stream = self.provider.stream(model, cancellation.clone());
        let mut tool_calls = HashMap::<usize, ToolCallState>::new();
        let mut unparsed = Vec::new();
        let mut provider_error = None;
        // Anything the model actually streamed. Cursor counts these frames as
        // progress for its resume guard, so a turn with none must not claim any.
        let mut produced_output = false;
        let mut text_chars: usize = 0;
        let mut thinking_chars: usize = 0;
        let mut full_text = String::new();
        let mut replay_state = None;
        loop {
            let event = tokio::select! {
                _ = client_gone.cancelled() => {
                    tracing::info!(
                        request_id = self.request_id,
                        invocation_id,
                        "Cursor RunInference client gone; cancelling provider call"
                    );
                    cancellation.cancel();
                    break;
                }
                event = stream.next() => event,
            };
            let Some(event) = event else { break; };
            // A long generation can outlive the listener that started it: a
            // reload drops the SSE but the provider keeps streaming, and the
            // dropped-response guard only covers the invocation that was in
            // flight when it happened. Check the lease as events arrive, so a
            // child with nobody reading it stops instead of spending quota.
            if let Some(absent) = self.client_absent_for() {
                tracing::warn!(
                    request_id = self.request_id,
                    invocation_id,
                    absent_s = absent.as_secs(),
                    "no Cursor stream, append or heartbeat for this session; cancelling the provider call"
                );
                cancellation.cancel();
                break;
            }
            match event {
                Ok(ModelEvent::TextDelta(text)) => {
                    produced_output = true;
                    text_chars += text.len();
                    full_text.push_str(&text);
                    self.send_text(&invocation_id, text, false);
                }
                Ok(ModelEvent::TextEnd) => {}
                Ok(ModelEvent::ThinkingDelta(text)) => {
                    produced_output = true;
                    thinking_chars += text.len();
                    self.send_thinking(&invocation_id, text, false);
                }
                Ok(ModelEvent::ThinkingEnd) => {}
                Ok(ModelEvent::ToolCallStart {
                    index,
                    call_id,
                    name,
                }) => {
                    produced_output = true;
                    let state = tool_calls.entry(index).or_default();
                    state.call_id = call_id;
                    state.name = name;
                    self.send_tool_call_part(
                        &invocation_id,
                        index,
                        &state.call_id,
                        &state.name,
                        "",
                        false,
                    );
                }
                Ok(ModelEvent::ToolCallArgumentsDelta { index, delta }) => {
                    let state = tool_calls.entry(index).or_default();
                    state.args.push_str(&delta);
                    // Cursor emits a tool-call delta only when the name is empty;
                    // a named part is a streaming-start signal.
                    self.send_tool_call_part(
                        &invocation_id,
                        index,
                        &state.call_id,
                        "",
                        &delta,
                        false,
                    );
                }
                Ok(ModelEvent::ToolCallEnd { index }) => {
                    // Cut arguments and malformed ones look the same here; how
                    // the reply ends tells them apart.
                    match tool_calls.get(&index) {
                        Some(state) if state.args_parse() => {
                            self.send_finished_tool_call(&invocation_id, index, state);
                        }
                        Some(_) => unparsed.push(index),
                        None => {}
                    }
                }
                Ok(ModelEvent::Usage(usage)) => {
                    if let Some(tokens) = usage.context_input_tokens.or(usage.input_tokens).filter(|t| *t > 0) {
                        if let Ok(mut table) = self.measured.lock() {
                            table.insert(
                                measured_conversation.clone(),
                                MeasuredContext { tokens, estimated: estimated_at_base },
                            );
                        }
                    }
                    self.send_usage(&invocation_id, usage);
                }
                Ok(ModelEvent::ProviderReplayState(state)) => replay_state = Some(state),
                // Cursor answers this flag by telling the model to continue
                // in smaller pieces (runWithMaxTokensRetry, Cursor 3.33).
                Ok(ModelEvent::Done(crate::provider::FinishReason::Length)) => {
                    let message = "the answer reached the model's output limit and is incomplete";
                    self.send_response(
                        &invocation_id,
                        inf::inference_stream_response::Response::Error(inf::InferenceStreamError {
                            message: message.into(),
                            is_output_token_limit_error: true,
                            ..Default::default()
                        }),
                    );
                    provider_error = Some(Error::Provider(message.into()));
                    break;
                }
                Ok(ModelEvent::Done(_)) => break,
                Ok(_) => {}
                Err(error) => {
                    // A "prompt is too long: N tokens" refusal is the provider's
                    // own count of this exact request: record it, so the next
                    // try trims at this conversation's real density instead of
                    // re-sending the same over-limit prompt.
                    if let Some(tokens) = refused_prompt_tokens(&error.to_string()) {
                        if let Ok(mut table) = self.measured.lock() {
                            table.insert(
                                measured_conversation.clone(),
                                MeasuredContext { tokens, estimated: estimated_at_base },
                            );
                        }
                    }
                    provider_error = Some(error);
                    break;
                }
            }
        }
        // The reply was not cut, so the model really wrote these arguments:
        // Cursor must get the call, and tells the model what is wrong with it.
        if provider_error.is_none() {
            for index in unparsed {
                self.send_finished_tool_call(&invocation_id, index, &tool_calls[&index]);
            }
        }
        // The final text marker is the client's finish signal. Send it after all
        // tool calls so a tool round is not interpreted as a completed turn.
        //
        // Only a turn that produced something may claim the finish signal.
        // Cursor's resume guard counts any frame that is not a heartbeat as
        // application progress (`cursor-local-agent-runtime/dist/main.js`
        // lYe: progress = textDelta|thinkingDelta|partialToolCall|…;
        // "turn-runner.ts" `Vqh = 2`): two consecutive resume attempts that
        // showed progress and saved no checkpoint stop the turn with "Agent
        // turn stopped after repeated resume attempts made no progress". An
        // invocation whose provider failed before its first event has produced
        // nothing, and by definition saved no checkpoint, so this marker alone
        // would spend one of those two strikes — which is how 20 of the 22
        // guard deaths happened while every route in the chain refused. A
        // failed turn therefore sends no content frame at all, only the error.
        let failed_before_output = provider_error.is_some() && !produced_output;
        if !failed_before_output {
            self.send_text(&invocation_id, String::new(), true);
        }
        // Cursor's subagent/Task runner waits for each child RunInference run to
        // close. A terminal invocation with no tool calls has no further model
        // turn to serve; leaving the session open until the client sends
        // FinishRun kept every child SSE alive and the parent Task pending
        // forever. A tool call (or a failed provider stream) keeps the session
        // open for the result round. A parent that backgrounded a Task has no
        // tool call in *this* invocation either, but its child still owns the
        // run: closing here made the later completion action arrive on a dead
        // session and the parent stayed on "Planning next moves" (§170). Keep
        // the session open while any tool call lacks its result.
        let pending_tool_calls = pending_tool_call_count(&request.messages);
        let summarization = is_summarization_request(&request);
        // One line per invocation with what was actually sent to Cursor, so a
        // summarizer that reports "empty text" can be checked against the
        // frames the engine emitted (2026-11-22).
        tracing::info!(
            request_id = self.request_id,
            invocation_id,
            text_chars,
            thinking_chars,
            tool_calls = tool_calls.len(),
            summarization,
            provider_error = provider_error.is_some(),
            "Cursor RunInference invocation finished"
        );
        let terminal = !summarization
            && invocation_finishes_run(
                provider_error.is_some(),
                tool_calls.len(),
                pending_tool_calls,
            );
        if let Some(error) = provider_error {
            self.end_error(&invocation_id, &error.to_string());
        } else {
            // The finished message, the way Cursor's own backend ends a
            // response. Sent last, after the final text marker and every tool
            // part, so it describes exactly what streamed.
            let calls = tool_calls
                .values()
                .map(|call| (call.call_id.clone(), call.name.clone(), call.args.clone()))
                .collect::<Vec<_>>();
            let thinking = replay_state
                .filter(|_| !summarization)
                .zip(row_model_id.as_deref())
                .map(|(state, model_id)| stored_thinking(&state, model_id))
                .unwrap_or_default();
            self.send_response(
                &invocation_id,
                inf::inference_stream_response::Response::ResponseInfo(response_info_frame(
                    &invocation_id,
                    &hash,
                    &full_text,
                    &calls,
                    thinking,
                )),
            );
            self.send_server(inf::run_inference_server_message::Message::InvocationEnd(
                inf::RunInferenceInvocationEnd {
                    invocation_id,
                    error: None,
                    delta_refused: None,
                },
            ));
        }
        if terminal {
            close_terminal_session(&self.events, &self.heartbeat_stop);
        }
        Ok(())
    }

    fn send_response(
        &self,
        invocation_id: &str,
        response: inf::inference_stream_response::Response,
    ) {
        self.send_server(
            inf::run_inference_server_message::Message::InvocationResponse(
                inf::RunInferenceInvocationResponse {
                    invocation_id: invocation_id.into(),
                    response: Some(inf::InferenceStreamResponse {
                        response: Some(response),
                    }),
                },
            ),
        );
    }

    fn send_text(&self, invocation_id: &str, text: String, is_final: bool) {
        self.send_response(
            invocation_id,
            inf::inference_stream_response::Response::TextPart(inf::InferenceTextStreamPart {
                text,
                is_final,
            }),
        );
    }

    fn send_thinking(&self, invocation_id: &str, text: String, is_final: bool) {
        self.send_response(
            invocation_id,
            inf::inference_stream_response::Response::ThinkingPart(
                inf::InferenceThinkingStreamPart {
                    text,
                    signature: None,
                    is_final,
                    is_already_summarized: None,
                    model_name: None,
                    redacted_data: None,
                },
            ),
        );
    }

    fn send_tool_call_part(
        &self,
        invocation_id: &str,
        index: usize,
        call_id: &str,
        name: &str,
        args: &str,
        is_complete: bool,
    ) {
        self.send_response(
            invocation_id,
            inf::inference_stream_response::Response::ToolCallPart(
                inf::InferenceToolCallStreamPart {
                    tool_call_id: call_id.into(),
                    tool_name: name.into(),
                    args: args.into(),
                    is_complete,
                    tool_index: i32::try_from(index).ok(),
                    call_signature: None,
                },
            ),
        );
    }

    fn send_usage(&self, invocation_id: &str, usage: Usage) {
        let prompt_tokens = usage_prompt_tokens(&usage);
        let completion_tokens = usage.output_tokens.unwrap_or_default().min(i32::MAX as u64) as i32;
        let total_tokens = usage
            .total_tokens
            .unwrap_or_else(|| (prompt_tokens.max(0) + completion_tokens.max(0)) as u64)
            .min(i32::MAX as u64) as i32;
        self.send_response(
            invocation_id,
            inf::inference_stream_response::Response::Usage(inf::InferenceUsageInfo {
                prompt_tokens,
                completion_tokens,
                total_tokens: Some(total_tokens),
            }),
        );
    }

    fn end_error(&self, invocation_id: &str, message: &str) {
        tracing::warn!(
            request_id = self.request_id,
            invocation_id,
            error = message,
            "Cursor RunInference invocation ended with error"
        );
        self.send_server(inf::run_inference_server_message::Message::InvocationEnd(
            inf::RunInferenceInvocationEnd {
                invocation_id: invocation_id.into(),
                error: Some(inf::RunInferenceInvocationError {
                    code: 13,
                    message: message.into(),
                    details: Vec::new(),
                    refusal: None,
                }),
                delta_refused: None,
            },
        ));
    }

    fn send_server(&self, message: inf::run_inference_server_message::Message) {
        let _ = self.events.send(SessionEvent::Message(
            inf::RunInferenceServerMessage {
                message: Some(message),
            },
        ));
    }

    async fn wait_run_ready(&self) -> Option<inf::RunInferenceServerMessage> {
        let deadline = tokio::time::Instant::now() + READY_TIMEOUT;
        loop {
            let state = self.state.lock().await;
            if let Some(run) = state.run.clone() {
                let resolved = state
                    .resolved
                    .clone()
                    .or_else(|| run.requested_model.clone());
                let display_name = state.display_name.clone();
                let prompt_family = state.prompt_family.unwrap_or_default();
                let reasoning_effort = run
                    .requested_model
                    .as_ref()
                    .and_then(|model| {
                        model.parameters.iter().find_map(|parameter| {
                            matches!(parameter.id.as_str(), "reasoning" | "effort")
                                .then(|| parameter.value.clone())
                                .filter(|value| !value.is_empty())
                        })
                    })
                    // A native Task child names its level in the model slug,
                    // because the Task args have no effort field. RunReady is
                    // what Cursor shows and routes on, so the slug's level has
                    // to be reported here too; otherwise the parent's card says
                    // the child is at the row default while it runs at max.
                    .or_else(|| {
                        run.requested_model
                            .as_ref()
                            .and_then(|model| {
                                crate::model::split_task_variant(&model.model_id).1
                            })
                    });
                drop(state);
                let subagent_model_config = self
                    .run_ready_subagent_model_config(resolved.as_ref())
                    .await;
                return Some(inf::RunInferenceServerMessage {
                    message: Some(inf::run_inference_server_message::Message::RunReady(
                        inf::RunInferenceRunReady {
                            resolved_model: resolved,
                            supports_self_summary: false,
                            routed_model_display_name: display_name,
                            prompt_model_metadata: Some(inf::RunInferencePromptModelMetadata {
                                // Cursor's local loop only builds a prompt when it
                                // recognizes the vendor and prompt family. An empty
                                // pair makes it reject every BYOK model before it
                                // sends the first invocation.
                                vendor: prompt_family.vendor.into(),
                                prompt_version: prompt_family.prompt_version.into(),
                                reasoning_effort,
                                effort_level: None,
                                agent_mode_configs: local_agent_mode_configs(),
                                subagent_model_config,
                                prompt_key: None,
                            }),
                            non_file_rules: Vec::new(),
                            // Cursor closes a Bidi input pump after 600 seconds
                            // without client input. Parent turns routinely wait
                            // longer than that for subagents, so keep the pump
                            // alive with the client heartbeats that append()
                            // already ignores.
                            accepts_client_heartbeat: true,
                            accepts_agent_events: false,
                            kv_blob_telemetry_enabled: false,
                            agent_run_request_log_requested: false,
                            metric_labels: HashMap::new(),
                            accepts_aborted_finish: false,
                            accepts_subagent_model_resolution: false,
                            accepts_tool_call_events: false,
                            accepts_client_first_call_timings: false,
                            config_fingerprint: Vec::new(),
                            accepts_delta_invocations: false,
                            self_summary_include_transcript: false,
                            accepts_client_first_call_timings_on_heartbeat: false,
                            routing_conversation_unread: false,
                            accepts_delta_base_seeds: false,
                            routed_speculation: None,
                            silent_slide_notice: None,
                        },
                    )),
                });
            }
            drop(state);
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let _ = tokio::time::timeout(remaining, self.ready.notified()).await;
        }
    }

    /// Cursor's managed local loop builds the Task tool's model validation
    /// from this config. Without it, the Task tool pins every child to the
    /// parent model and silently discards the model the Task call names.
    async fn run_ready_subagent_model_config(
        &self,
        parent: Option<&inf::InferenceRequestedModel>,
    ) -> Option<inf::RunInferenceSubagentModelConfig> {
        let models = match self.store.visible_models().await {
            Ok(models) => models,
            Err(error) => {
                tracing::warn!(
                    request_id = self.request_id,
                    error = %error,
                    "Cursor RunInference subagent model lookup failed"
                );
                return None;
            }
        };
        Some(local_subagent_model_config(
            &configured_task_models(&models),
            parent
                .map(|model| model.model_id.as_str())
                .unwrap_or_default(),
        ))
    }
}

/// A RunInference run ends after a model turn that requested no tools and has
/// no earlier tool call still waiting for its result. A provider failure ends
/// it too: there is no tool round to wait for.
fn invocation_finishes_run(
    provider_failed: bool,
    tool_call_count: usize,
    pending_tool_calls: usize,
) -> bool {
    provider_failed || (tool_call_count == 0 && pending_tool_calls == 0)
}

/// Cursor compacts a long RunInference chat by sending a second, tool-less
/// invocation on the same session with the conversation summarized inside one
/// system message. It finishes with `stop`, but it is not the parent turn:
/// closing the shared SSE here makes the continuation arrive on a dead stream,
/// which Cursor reports as repeated interrupted connections.
fn is_summarization_request(request: &inf::InferenceStreamRequest) -> bool {
    request.tools.is_empty()
        && request.messages.iter().any(|message| {
            message.role == 4
                && message_text(message).contains("summarizing the following conversation")
        })
}

/// Counts assistant tool calls whose work is not finished yet. A background
/// `Task` is the important case: Cursor returns an acknowledgement result
/// ("Subagent is running in the background...") immediately, so a result
/// exists even though the child still owns the turn. The parent's next
/// invocation may end with no new tool call while that child runs, and the
/// later completion has to wake the same RunInference session.
fn pending_tool_call_count(messages: &[inf::InferenceCoreMessage]) -> usize {
    let mut calls = HashMap::new();
    let mut results = HashMap::new();
    for message in messages {
        for call in &message.tool_calls {
            if !call.tool_call_id.is_empty() {
                calls.insert(call.tool_call_id.as_str(), call.tool_name.as_str());
            }
        }
        if let Some(inf::inference_core_message::Content::ToolContent(content)) =
            message.content.as_ref()
        {
            for part in &content.parts {
                if !part.tool_call_id.is_empty() {
                    results.insert(
                        part.tool_call_id.as_str(),
                        part.result.as_ref().map(value_text).unwrap_or_default(),
                    );
                }
            }
        }
    }
    calls
        .into_iter()
        .filter(|(call_id, tool_name)| match results.get(call_id) {
            None => true,
            Some(result) => *tool_name == "Task" && background_task_placeholder(result),
        })
        .count()
}

/// Cursor acknowledges a background Task before the child is done. The task
/// result text is the only marker in the RunInference history; a later
/// BackgroundTaskCompletionAction replaces it. Treat that acknowledgement as
/// pending until the completion arrives.
fn background_task_placeholder(result: &str) -> bool {
    result.contains("Subagent is running in the background")
        || result.contains("subagent is running in the background")
}

/// Ends the SSE subscription for a finished run. The `stream` and `poll`
/// handlers remove the session when they receive this event.
fn close_terminal_session(
    events: &broadcast::Sender<SessionEvent>,
    heartbeat_stop: &CancellationToken,
) {
    heartbeat_stop.cancel();
    let _ = events.send(SessionEvent::Close);
}

struct HeartbeatGuard(CancellationToken);

impl Drop for HeartbeatGuard {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// Couples the RunInference responses of a session to its cancellation token.
/// When the last one is dropped (Cursor aborted the turn or the connection
/// died), the in-flight provider call is cancelled.
struct ClientGoneGuard {
    token: CancellationToken,
    readers: Arc<std::sync::atomic::AtomicUsize>,
}

impl Drop for ClientGoneGuard {
    fn drop(&mut self) {
        let last = self.readers.fetch_sub(1, std::sync::atomic::Ordering::AcqRel) == 1;
        if last && !self.token.is_cancelled() {
            tracing::info!("Cursor RunInference client stream closed; cancelling the active provider call");
            self.token.cancel();
        }
    }
}

/// Cursor's managed local loop rejects non-Agent turns unless RunReady carries
/// a tool-decision row for the turn's mode. These rows mirror Cursor's pinned
/// fallback metadata for models without a model-specific configuration.
fn local_agent_mode_configs() -> Vec<inf::RunInferenceAgentModeConfig> {
    ["agent", "chat", "plan", "debug", "triage", "multitask"]
        .into_iter()
        .map(|mode_id| inf::RunInferenceAgentModeConfig {
            mode_id: mode_id.into(),
            enable_ask_question_tool: false,
            switch_mode_tool_config: None,
        })
        .collect()
}

fn local_subagent_model_config(
    models: &[TaskModel],
    parent_requested_model_name: &str,
) -> inf::RunInferenceSubagentModelConfig {
    // One policy entry per row *and effort*. Cursor resolves a Task call's
    // `model` string against this list (`modelsBySlug.get(slug)` in
    // `cursor-local-agent-runtime/dist/main.js`), and forwards the resolved id
    // verbatim as the child's `requested_model.model_id`. The Task args have no
    // effort field, so listing `<hash>-1m-<effort>` here is what lets a parent
    // choose a child's level at all. The row's own hash stays listed so a slug
    // without a level (and the parent's own model) still resolves.
    let mut policies = Vec::with_capacity(models.len() * 5);
    let mut push = |slug: String, model: &TaskModel| {
        policies.push(inf::RunInferenceSubagentModelPolicy {
            slug,
            advertised: true,
            valid: true,
            blocked: false,
            requires_max_mode: false,
            representative_cost_dollars: 0.0,
            legacy_aliases: vec![model.model_id.clone()],
            turned_off_by_user: false,
        });
    };
    for model in models {
        for slug in model.slugs() {
            push(slug, model);
        }
        // A bare row hash still resolves: it is the parent's own model name and
        // the form used before the catalogue carried levels. The child then
        // takes that row's configured default.
        push(model.hash.clone(), model);
    }
    inf::RunInferenceSubagentModelConfig {
        force_policy: "none".into(),
        force_model_id: None,
        parent_max_mode: false,
        models: policies,
        overrides: Vec::new(),
        task_tool_omitted: false,
        parent_requested_model_name: parent_requested_model_name.into(),
    }
}

#[derive(Default)]
struct ToolCallState {
    call_id: String,
    name: String,
    args: String,
}

impl ToolCallState {
    fn args_parse(&self) -> bool {
        self.args.is_empty() || serde_json::from_str::<serde_json::Value>(&self.args).is_ok()
    }
}

pub async fn stream(registry: &InferenceRegistry, request_id: &str) -> Result<Response<Body>> {
    tracing::info!(request_id, "Cursor RunInference SSE subscribed");
    let session = registry.get_or_create(request_id).await;
    let client_gone = session.fresh_client_gone().await;
    let mut receiver = session.events.subscribe();
    let ready = session.wait_run_ready().await;
    let heartbeat_stop = session.heartbeat_stop.child_token();
    session.start_heartbeat(heartbeat_stop.clone());
    let registry = registry.clone();
    let request_id = request_id.to_string();
    let session_for_stream = session.clone();
    let body_stream = async_stream::stream! {
        let _heartbeat_guard = HeartbeatGuard(heartbeat_stop.clone());
        let _client_gone_guard = client_gone;
        if let Some(ready) = ready {
            if let Ok(frame) = connect::encode_message(&ready) {
                yield Ok::<Bytes, Infallible>(frame);
            }
        } else {
            yield Ok::<Bytes, Infallible>(connect::encode_error_end_stream(
                &connect::ConnectStreamError {
                    code: connect::ConnectCode::Unavailable,
                    message: "RunInference run_request was not received".into(),
                    details: Vec::new(),
                },
            ).unwrap_or_else(|_| connect::encode_end_stream()));
            registry.remove(&request_id, &session_for_stream).await;
            return;
        }
        loop {
            match receiver.recv().await {
                Ok(SessionEvent::Message(message)) => {
                    match connect::encode_message(&message) {
                        Ok(frame) => yield Ok::<Bytes, Infallible>(frame),
                        Err(error) => {
                            tracing::warn!(error = %error, "Cursor RunInference frame encode failed");
                            break;
                        }
                    }
                }
                Ok(SessionEvent::Close) => break,
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(skipped, "Cursor RunInference subscriber lagged");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
        yield Ok::<Bytes, Infallible>(connect::encode_end_stream());
        heartbeat_stop.cancel();
        registry.remove(&request_id, &session_for_stream).await;
    };
    response(body_stream)
}

pub async fn poll(registry: &InferenceRegistry, request_id: &str) -> Result<Response<Body>> {
    let session = registry.get_or_create(request_id).await;
    let client_gone = session.fresh_client_gone().await;
    let mut receiver = session.events.subscribe();
    let ready = session.wait_run_ready().await;
    let heartbeat_stop = session.heartbeat_stop.child_token();
    session.start_heartbeat(heartbeat_stop.clone());
    let registry = registry.clone();
    let request_id = request_id.to_string();
    let session_for_stream = session.clone();
    let body_stream = async_stream::stream! {
        let _heartbeat_guard = HeartbeatGuard(heartbeat_stop.clone());
        let _client_gone_guard = client_gone;
        let mut seqno = 0_i64;
        let send = |message: Bytes, seqno: &mut i64, eof: bool| -> Option<Bytes> {
            *seqno += 1;
            let response = agent::BidiPollResponse {
                seqno: *seqno,
                data: if eof { String::new() } else { hex::encode(message) },
                eof: eof.then_some(true),
            };
            connect::encode_message(&response).ok()
        };
        if let Some(ready) = ready {
            if let Some(frame) = send(Bytes::from(ready.encode_to_vec()), &mut seqno, false) {
                yield Ok::<Bytes, Infallible>(frame);
            }
        } else {
            if let Some(frame) = send(Bytes::new(), &mut seqno, true) {
                yield Ok::<Bytes, Infallible>(frame);
            }
            registry.remove(&request_id, &session_for_stream).await;
            return;
        }
        loop {
            match receiver.recv().await {
                Ok(SessionEvent::Message(message)) => {
                    if let Some(frame) = send(Bytes::from(message.encode_to_vec()), &mut seqno, false) {
                        yield Ok::<Bytes, Infallible>(frame);
                    }
                }
                Ok(SessionEvent::Close) => break,
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(skipped, "Cursor RunInference poll lagged");
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
        if let Some(frame) = send(Bytes::new(), &mut seqno, true) {
            yield Ok::<Bytes, Infallible>(frame);
        }
        heartbeat_stop.cancel();
        registry.remove(&request_id, &session_for_stream).await;
    };
    response(body_stream)
}

fn response(
    body_stream: impl tokio_stream::Stream<Item = std::result::Result<Bytes, Infallible>> + Send + 'static,
) -> Result<Response<Body>> {
    let mut response = Response::new(Body::from_stream(body_stream));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/connect+proto"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response.headers_mut().insert(
        "connect-protocol-version",
        HeaderValue::from_static("1"),
    );
    Ok(response)
}

/// Returns the new inference message when this append belongs to it. The first
/// run_request is recognized by Cursor 3.30.8's `agent_module` (or `agent_mode`)
/// fields; later appends are recognized by the request id already being a local
/// inference session.
pub fn decode_append(
    request: &ai::BidiAppendRequest,
    known_session: bool,
) -> Option<inf::RunInferenceClientMessage> {
    let decoded;
    let payload = if !request.data_binary.is_empty() {
        request.data_binary.as_slice()
    } else if !request.data.is_empty() {
        decoded = hex::decode(&request.data).ok()?;
        decoded.as_slice()
    } else {
        return None;
    };
    let message = match inf::RunInferenceClientMessage::decode(payload) {
        Ok(message) => message,
        Err(error) => {
            tracing::warn!(
                bytes = payload.len(),
                error = %error,
                "RunInference append decode failed"
            );
            return None;
        }
    };
    // FinishRun reaches BYOK through both the RunInference frames and a legacy
    // BidiAppend. It is valid even after a stream has already removed the
    // session; dropping it as an unrelated append is what left Cursor working.
    if known_session
        || matches!(
            message.message.as_ref(),
            Some(inf::run_inference_client_message::Message::FinishRun(_))
        )
    {
        return Some(message);
    }
    match message.message.as_ref()? {
        inf::run_inference_client_message::Message::RunRequest(run) => {
            let has_module = run.agent_module.is_some();
            let has_agent_mode = run.agent_mode.as_deref() == Some("agent");
            (has_module || has_agent_mode).then_some(message)
        }
        _ => None,
    }
}

/// Cursor's continuation middleware appends this exact prompt when a resumed
/// turn's history still ends on the assistant's interrupted response. The
/// local-loop request reaches BYOK without that middleware, and providers
/// either reject the assistant prefill (Claude) or answer it with no text
/// (DeepSeek), leaving the chat on "Taking longer than expected".
const CONTINUATION_PROMPT: &str =
    "Your previous response was interrupted. Continue from where you left off.";

/// The reasoning level a native Task child asked for, read from the model
/// string Cursor resolved out of this engine's subagent catalogue.
///
/// The Task argument schema has no effort field, so the level can only arrive
/// inside `model`. Both spellings the engine accepts are handled by
/// `split_task_variant`; a bare hash (or any non-row id) yields `None` and the
/// child then takes its own row's configured default in
/// `ModelConfig::configure`.
fn task_child_effort(
    requested: Option<&inf::InferenceRequestedModel>,
    fallback_model_id: Option<&str>,
) -> Option<String> {
    requested
        .map(|model| model.model_id.as_str())
        .filter(|id| !id.is_empty())
        .or(fallback_model_id)
        .and_then(|id| crate::model::split_task_variant(id).1)
}

/// A level a child explicitly chose. `off`/`none` mean "do not ask for extra
/// reasoning", so thinking stays off; every other level turns it on. The
/// adapters translate the value per protocol: Anthropic has no `off` and omits
/// the field, the DeepSeek/Go chat body sends `none`.
fn apply_task_child_effort(model: &mut ModelSpec, effort: String) {
    let thinking_off = matches!(effort.as_str(), "off" | "none");
    model.reasoning.effort = Some(effort);
    model.reasoning.enabled = !thinking_off;
}

/// What the model is told about a call whose result was never recorded.
const UNANSWERED_CALL_RESULT: &str =
    "No result was recorded for this tool call: it was interrupted. Run it again if it is still needed.";

/// Makes every stored tool round one a provider accepts: each call has a name
/// and exactly one result. Every provider refuses a round that breaks this, and
/// Cursor resends the same history each turn, so one bad round would end the
/// chat for good (chat cda5bf46, 2026-12-12).
///
/// A call with no name was never a call the client could run, so it goes,
/// together with its result. A named call with no result anywhere is answered
/// right after its own round. The edit depends only on the stored history, so
/// the next turn repeats the same bytes and the prompt cache holds.
///
/// Returns (calls dropped, calls answered).
fn repair_tool_rounds(history: &mut Vec<ProjectedMessage>) -> (usize, usize) {
    let recorded = history
        .iter()
        .filter_map(|message| match &message.content {
            ProjectedContent::ToolResult(result) => Some(result.call_id.clone()),
            _ => None,
        })
        .collect::<std::collections::HashSet<_>>();
    let (mut dropped, mut answered) = (0, 0);
    let mut repaired = Vec::with_capacity(history.len());
    let mut messages = std::mem::take(history).into_iter().peekable();
    while let Some(mut message) = messages.next() {
        let message_id = message.message_id.clone();
        let ProjectedContent::Assistant { text, thinking, calls, .. } = &mut message.content else {
            repaired.push(message);
            continue;
        };
        let (mut named, nameless): (Vec<_>, Vec<_>) =
            std::mem::take(calls).into_iter().partition(|call| !call.name.trim().is_empty());
        for (index, call) in named.iter_mut().enumerate() {
            call.index = index;
        }
        dropped += nameless.len();
        let orphaned = |call_id: &str| {
            nameless.iter().any(|call| call.call_id == call_id)
                && !named.iter().any(|call| call.call_id == call_id)
        };
        let unanswered = named
            .iter()
            .filter(|call| !recorded.contains(&call.call_id))
            .map(|call| (call.call_id.clone(), call.name.clone()))
            .collect::<Vec<_>>();
        calls.clone_from(&named);
        let empty = named.is_empty() && text.is_empty() && thinking.is_empty();
        if !empty {
            repaired.push(message);
        }
        while let Some(next) = messages.next_if(|next| matches!(next.content, ProjectedContent::ToolResult(_))) {
            let keep = match &next.content {
                ProjectedContent::ToolResult(result) => !orphaned(&result.call_id),
                _ => true,
            };
            if keep {
                repaired.push(next);
            }
        }
        answered += unanswered.len();
        for (index, (call_id, name)) in unanswered.into_iter().enumerate() {
            repaired.push(ProjectedMessage {
                message_id: format!("{message_id}:unanswered:{index}"),
                role: Role::Tool,
                content: ProjectedContent::ToolResult(ToolResultContent {
                    call_id,
                    name,
                    content: UNANSWERED_CALL_RESULT.into(),
                    is_error: true,
                    image: None,
                    provider_parts: Vec::new(),
                }),
            });
        }
    }
    *history = repaired;
    (dropped, answered)
}

fn build_model_request(
    request: &inf::InferenceStreamRequest,
    hash: &str,
    requested: &Option<inf::InferenceRequestedModel>,
    configured_window: Option<u64>,
    is_subagent: bool,
) -> Result<ModelRequest> {
    build_model_request_at(request, hash, requested, configured_window, is_subagent, None, 4)
}

/// The same request for a known provider model: its id selects the stored
/// thinking to send back, and `chars_per_token` the density the trim assumes.
fn build_model_request_at(
    request: &inf::InferenceStreamRequest,
    hash: &str,
    requested: &Option<inf::InferenceRequestedModel>,
    configured_window: Option<u64>,
    is_subagent: bool,
    provider_model_id: Option<&str>,
    chars_per_token: u64,
) -> Result<ModelRequest> {
    let mut instructions = String::new();
    let mut history = Vec::new();
    for (index, message) in request.messages.iter().enumerate() {
        let role = message.role;
        match role {
            4 => {
                if !instructions.is_empty() {
                    instructions.push('\n');
                }
                instructions.push_str(&message_text(message));
            }
            1 | 0 => {
                let parts = message_parts(message);
                if !parts.is_empty() {
                    history.push(ProjectedMessage {
                        message_id: format!("inference:{index}"),
                        role: Role::User,
                        content: ProjectedContent::Parts(parts),
                    });
                }
            }
            2 => {
                let calls = message
                    .tool_calls
                    .iter()
                    .enumerate()
                    .map(|(call_index, call)| ToolCallContent {
                        index: call_index,
                        call_id: call.tool_call_id.clone(),
                        name: call.tool_name.clone(),
                        arguments: call
                            .args
                            .as_ref()
                            .map(struct_json)
                            .unwrap_or_else(|| serde_json::json!({})),
                    })
                    .collect::<Vec<_>>();
                let (thinking, replay_state) =
                    replayed_thinking(&message.reasoning_parts, provider_model_id);
                let text = message_text(message);
                if !text.is_empty() || !thinking.is_empty() || !calls.is_empty() {
                    history.push(ProjectedMessage {
                        message_id: format!("inference:{index}"),
                        role: Role::Assistant,
                        content: ProjectedContent::Assistant {
                            text,
                            thinking,
                            replay_state,
                            calls,
                        },
                    });
                }
            }
            3 => {
                let tool_parts = match message.content.as_ref() {
                    Some(inf::inference_core_message::Content::ToolContent(content)) => {
                        content.parts.as_slice()
                    }
                    _ => &[],
                };
                for (part_index, part) in tool_parts.iter().enumerate() {
                    let provider_parts = content_parts(&part.experimental_content);
                    history.push(ProjectedMessage {
                        message_id: format!("inference:{index}:{part_index}"),
                        role: Role::Tool,
                        content: ProjectedContent::ToolResult(ToolResultContent {
                            call_id: part.tool_call_id.clone(),
                            name: part.tool_name.clone(),
                            content: part
                                .result
                                .as_ref()
                                .map(value_text)
                                .unwrap_or_default(),
                            is_error: part.is_error,
                            image: None,
                            provider_parts,
                        }),
                    });
                }
            }
            _ => {}
        }
    }
    let (dropped, answered) = repair_tool_rounds(&mut history);
    if dropped > 0 || answered > 0 {
        tracing::warn!(dropped, answered, "repaired tool calls the stored history left without an id or a result");
    }
    // A window reload resumes the in-flight turn with the assistant's last
    // response at the end of the history. Rebuild the continuation user turn
    // Cursor's own middleware normally injects so the provider has something
    // to answer instead of an unsupported assistant prefill.
    if !is_summarization_request(request)
        && matches!(history.last().map(|message| &message.role), Some(Role::Assistant))
    {
        history.push(ProjectedMessage {
            message_id: "inference:continuation".into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text {
                text: CONTINUATION_PROMPT.into(),
            }]),
        });
    }
    let tools = request
        .tools
        .iter()
        .map(|tool| ToolDefinition {
            name: tool.name.clone(),
            description: tool.description.clone(),
            parameters: tool
                .parameters
                .as_ref()
                .map(struct_json)
                .unwrap_or_else(|| serde_json::json!({"type":"object","properties":{}})),
        })
        .collect::<Vec<_>>();
    let mut model = ModelSpec::new(hash);
    model.max_output_tokens = request
        .model_config
        .as_ref()
        .and_then(|config| config.max_tokens)
        .filter(|tokens| *tokens > 0)
        .map(|tokens| tokens as u64);
    // A native Task child carries its selected level in the model string
    // Cursor resolved from this engine's subagent catalogue
    // (`<hash>-1m-max`). That string is the only channel: Cursor's Task args
    // have no effort field (`agent.v1.TaskArgs`), so nothing arrives in
    // `parameters`. The child's explicit choice must still win over the row's
    // own default, and an `off` choice must mean "no extra reasoning" without
    // being sent to a provider that refuses it.
    if let Some(effort) = task_child_effort(requested.as_ref(), request.model_id.as_deref()) {
        apply_task_child_effort(&mut model, effort);
    }
    // A bare child (no effort suffix on its model string) keeps `None` here so
    // the row's own default applies in `ModelConfig::configure`. Stamping a
    // literal "off" here sent `off` to every row type: an Anthropic row then
    // answered 400 "output_config.effort: Input should be 'low', 'medium',
    // 'high', 'xhigh' or 'max'" (11 Claude rows, 11-17 11:02-23:42), and a Go
    // row answered 400 "[400002] reasoning_effort is invalid" 179 times in 30 h.
    if let Some(requested) = requested {
        for parameter in &requested.parameters {
            match parameter.id.as_str() {
                "context" => {
                    model.context_window_tokens = parse_context(&parameter.value);
                }
                "reasoning" | "reasoning_effort" | "effort" => {
                    // A child gets its own model's default, never the parent's
                    // parameter: the child card shows the child's level.
                    if model.reasoning.effort.is_none() && !parameter.value.is_empty() && !is_subagent {
                        model.reasoning.effort = Some(parameter.value.clone());
                        model.reasoning.enabled = true;
                    }
                }
                _ => {}
            }
        }
    }
    let prompt = PromptSpec {
        instructions,
        tools,
    };
    let reminders = if is_summarization_request(request) {
        Vec::new()
    } else {
        super::lookup_reminder::due_after(&history)
    };
    if let Some(trimmed) = trim_history_to_context_at(
        &mut history,
        &prompt,
        configured_window,
        model.context_window_tokens,
        model.max_output_tokens,
        chars_per_token,
    ) {
        tracing::warn!(
            messages_before = trimmed.messages_before,
            messages_after = trimmed.messages_after,
            estimated_tokens = trimmed.estimated_tokens,
            budget = trimmed.budget,
            chars_per_token = chars_per_token,
            "Cursor RunInference history trimmed to fit the context window"
        );
    }
    super::lookup_reminder::insert(&mut history, &reminders);
    if is_summarization_request(request) {
        let budget = context_budget(configured_window, model.context_window_tokens, model.max_output_tokens);
        if let Some((before, after)) = cap_summary_transcript(&mut history, budget) {
            tracing::warn!(
                chars_before = before,
                chars_after = after,
                budget,
                "Cursor compaction transcript cut from the start to fit the model window"
            );
        }
    }
    Ok(ModelRequest {
        prompt,
        model,
        history,
    })
}

struct TrimmedHistory {
    messages_before: usize,
    messages_after: usize,
    estimated_tokens: u64,
    budget: u64,
}

/// The input-token budget for one request: the model's window minus a 10%
/// reserve and the output reserve.
fn context_budget(configured_window: Option<u64>, requested_window: Option<u64>, output_tokens: Option<u64>) -> u64 {
    let window = match (configured_window, requested_window) {
        (Some(configured), Some(requested)) => configured.min(requested),
        (Some(window), None) | (None, Some(window)) => window,
        (None, None) => DEFAULT_CONTEXT_WINDOW_TOKENS,
    }
    .max(1);
    window
        .saturating_sub(window / CONTEXT_RESERVE_DIVISOR)
        .saturating_sub(
            output_tokens
                .filter(|tokens| *tokens > 0)
                .unwrap_or(DEFAULT_OUTPUT_TOKEN_RESERVE),
        )
        .max(1)
}

/// Characters per token assumed when capping a compaction transcript.
/// Measured 2026-11-22 on the chat that hit the limit: 2.04 chars per token
/// (claude-wire promptChars / contextTokens); the general estimator assumes 4,
/// so a 2.1M-char transcript passed the estimate and Anthropic refused it with
/// "prompt is too long: 1029908 tokens > 1000000 maximum".
const SUMMARY_CHARS_PER_TOKEN: u64 = 2;
const SUMMARY_OMITTED_NOTE: &str = "[earlier conversation omitted to fit the model window]\n";

/// Cursor's compaction request carries the whole transcript as text. When it
/// cannot fit the model's window, keep the end of it (the most recent work,
/// which a summary must cover) and cut from the start at a line boundary. The
/// cut depends only on the text and the budget, so a retry sends the same
/// request. Returns (chars before, chars after) when it cut anything.
fn cap_summary_transcript(history: &mut [ProjectedMessage], budget: u64) -> Option<(usize, usize)> {
    let limit = usize::try_from(budget.saturating_mul(SUMMARY_CHARS_PER_TOKEN)).unwrap_or(usize::MAX);
    let total: usize = history
        .iter()
        .map(|message| match &message.content {
            ProjectedContent::Parts(parts) => parts
                .iter()
                .map(|part| match part {
                    ContentPart::Text { text } => text.len(),
                    _ => 0,
                })
                .sum::<usize>(),
            _ => 0,
        })
        .sum();
    if total <= limit {
        return None;
    }
    let mut excess = total - limit + SUMMARY_OMITTED_NOTE.len();
    for message in history.iter_mut() {
        let ProjectedContent::Parts(parts) = &mut message.content else { continue };
        for part in parts.iter_mut() {
            let ContentPart::Text { text } = part else { continue };
            if excess == 0 || text.len() <= SUMMARY_OMITTED_NOTE.len() {
                continue;
            }
            let mut cut = excess.min(text.len());
            while cut < text.len() && !text.is_char_boundary(cut) {
                cut += 1;
            }
            if let Some(newline) = text[cut..].find('\n') {
                cut += newline + 1;
            }
            let removed = cut.min(text.len());
            *text = format!("{SUMMARY_OMITTED_NOTE}{}", &text[removed..]);
            excess = excess.saturating_sub(removed.saturating_sub(SUMMARY_OMITTED_NOTE.len()));
        }
    }
    let after: usize = history
        .iter()
        .map(|message| match &message.content {
            ProjectedContent::Parts(parts) => parts
                .iter()
                .map(|part| match part {
                    ContentPart::Text { text } => text.len(),
                    _ => 0,
                })
                .sum::<usize>(),
            _ => 0,
        })
        .sum();
    Some((total, after))
}

/// How far this conversation's real size runs above the engine's estimate, in
/// thousandths (1000 = the estimate is right). `measured` is the provider's
/// count for this conversation's last request against the engine's own
/// base-density estimate of that same request. Only an undercount moves it:
/// a measurement at or under the estimate returns 1000, so a loose reading can
/// never stop a trim that would otherwise run.
fn undercount_permille(measured: Option<MeasuredContext>) -> u64 {
    let Some(MeasuredContext { tokens, estimated }) = measured else { return 1_000 };
    if tokens == 0 || estimated == 0 || tokens <= estimated {
        return 1_000;
    }
    tokens.saturating_mul(1_000) / estimated
}

/// The window the trim aims at so the REAL size fits: the configured window
/// divided by the measured undercount. Scaling the window keeps full
/// precision; an integer chars-per-token cannot (4 chars at a 1.3x undercount
/// is 3.08, and rounding to 3 left a history 28% over the line).
fn calibrated_window(window: Option<u64>, permille: u64) -> Option<u64> {
    if permille <= 1_000 {
        return window;
    }
    window.map(|w| (w.saturating_mul(1_000) / permille).max(1))
}

/// The real token count a provider states when it refuses a prompt as too
/// long: Anthropic "prompt is too long: 1006335 tokens > 1000000 maximum",
/// DeepSeek "requested 1262498". The refusal is a measurement like any usage
/// event, and for a chat that is already over its window it is the only one.
fn refused_prompt_tokens(message: &str) -> Option<u64> {
    let lower = message.to_ascii_lowercase();
    let number_after = |marker: &str| -> Option<u64> {
        let at = lower.find(marker)? + marker.len();
        let digits: String = lower[at..].trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
        digits.parse().ok().filter(|n: &u64| *n > 0)
    };
    number_after("prompt is too long:").or_else(|| number_after("requested"))
}

/// Share of the budget one trim step removes, in tenths.
const TRIM_CHUNK_TENTHS: u64 = 3;

/// Share of the budget the pinned requests may take (a quarter).
const PINNED_BUDGET_DIVISOR: u64 = 4;

/// Drops the oldest part of a history that does not fit the model's window.
/// Cursor's local loop sends the whole chat on every invocation, so a long chat
/// reaches the window however short its newest turn is.
///
/// - The owner's requests stay (see [`pinned_requests`]). Chat b17d11be
///   (2026-12-22) was one long turn: its only request was the oldest message, so
///   the trim removed it and left the model tool results with no task.
/// - The cut is a whole number of chunks from the start, so it stays put while
///   the chat grows by about a chunk. A cut that moves on every call rewrites
///   the provider's whole cached prefix (600k-875k tokens, 2026-11-21).
/// - A tool result is never kept without its call.
fn trim_history_to_context_at(
    history: &mut Vec<ProjectedMessage>,
    prompt: &PromptSpec,
    configured_window: Option<u64>,
    requested_window: Option<u64>,
    output_tokens: Option<u64>,
    chars_per_token: u64,
) -> Option<TrimmedHistory> {
    let messages_before = history.len();
    let budget = context_budget(configured_window, requested_window, output_tokens);
    if estimate_context_tokens_at(prompt, history, chars_per_token) <= budget {
        return None;
    }

    let sizes = history
        .iter()
        .map(|message| {
            estimate_projected_messages_tokens_at(std::slice::from_ref(message), chars_per_token)
        })
        .collect::<Vec<_>>();
    // before[i] = tokens of messages [0, i)
    let mut before = vec![0_u64];
    for size in &sizes {
        before.push(before[before.len() - 1].saturating_add(*size));
    }
    let total = before[history.len()];
    let prompt_tokens = estimate_context_tokens_at(prompt, &[], chars_per_token);
    let fits = |cut: usize| {
        let pinned = pinned_requests(history, &sizes, cut, budget)
            .into_iter()
            .map(|index| sizes[index])
            .sum::<u64>();
        prompt_tokens.saturating_add(pinned).saturating_add(total - before[cut]) <= budget
    };

    let cuts = (1..history.len())
        .filter(|index| history[*index].role != Role::Tool)
        .collect::<Vec<_>>();
    let chunk = (budget.saturating_mul(TRIM_CHUNK_TENTHS) / 10).max(1);
    let mut chunks_before = 0;
    let chunk_cuts = cuts
        .iter()
        .copied()
        .filter(|cut| {
            let chunks = before[*cut] / chunk;
            let first_of_chunk = chunks > chunks_before;
            chunks_before = chunks;
            first_of_chunk
        })
        .collect::<Vec<_>>();
    // When not even the newest round fits, send it anyway: the model must see
    // the current step, and an empty history fails just as surely.
    let cut = chunk_cuts
        .into_iter()
        .find(|cut| fits(*cut))
        .or_else(|| cuts.iter().copied().find(|cut| fits(*cut)))
        .or_else(|| cuts.last().copied())
        .unwrap_or(0);

    let pinned = pinned_requests(history, &sizes, cut, budget);
    let mut index = 0;
    history.retain(|_| {
        let keep = index >= cut || pinned.contains(&index);
        index += 1;
        keep
    });
    Some(TrimmedHistory {
        messages_before,
        messages_after: history.len(),
        estimated_tokens: estimate_context_tokens_at(prompt, history, chars_per_token),
        budget,
    })
}

/// The user messages a trim keeps although they are older than its cut: the
/// newest request before the cut, then the messages that opened the chat (the
/// rules and the first request). A message that would push them past their share
/// of the budget is dropped like any other.
fn pinned_requests(
    history: &[ProjectedMessage],
    sizes: &[u64],
    cut: usize,
    budget: u64,
) -> Vec<usize> {
    let dropped = &history[..cut];
    let opening = dropped
        .iter()
        .position(|message| message.role != Role::User)
        .unwrap_or(cut);
    let newest = dropped
        .iter()
        .rposition(|message| message.role == Role::User && !written_by_cursor(message));
    let mut room = budget / PINNED_BUDGET_DIVISOR;
    let mut pinned = Vec::new();
    for index in newest.into_iter().chain(0..opening) {
        if sizes[index] <= room && !pinned.contains(&index) {
            room -= sizes[index];
            pinned.push(index);
        }
    }
    pinned
}

/// How Cursor's own follow-up to a finished background task begins. It sends
/// these inside `<user_query>`, like a message the owner typed.
const CURSOR_QUERIES: &[&str] = &[
    "Briefly inform the user about the task result",
    "Perform any necessary follow-up actions in response to the",
];

/// Whether Cursor, not the owner, wrote this user message: nothing is left of
/// it without Cursor's reminders, notifications and canned queries.
fn written_by_cursor(message: &ProjectedMessage) -> bool {
    let ProjectedContent::Parts(parts) = &message.content else { return false };
    let mut rest = String::new();
    for part in parts {
        match part {
            ContentPart::Text { text } => rest.push_str(text),
            _ => return false,
        }
    }
    let mut found = false;
    for tag in ["system_reminder", "system_notification", "user_query"] {
        let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
        let mut from = 0;
        while let Some(start) = rest[from..].find(&open).map(|at| from + at) {
            let body = start + open.len();
            let Some(end) = rest[body..].find(&close).map(|at| body + at) else { break };
            let query = rest[body..end].trim_start();
            if tag == "user_query" && !CURSOR_QUERIES.iter().any(|canned| query.starts_with(canned)) {
                return false;
            }
            rest.replace_range(start..end + close.len(), "");
            found = true;
            from = start;
        }
    }
    found && rest.trim().is_empty()
}

/// Raw image bytes in a projected history (user parts and tool results).
/// Logged per invocation: Cursor's own request carries these images as
/// base64 (about 4/3 of the bytes), and Cursor starts summarizing when its
/// request body reaches 8,388,608 chars, so this is the number that shows
/// whether that trigger is what fires.
fn history_image_bytes(history: &[ProjectedMessage]) -> u64 {
    fn parts_bytes(parts: &[ContentPart]) -> u64 {
        parts
            .iter()
            .map(|part| match part {
                ContentPart::Image { data, .. } => data.len() as u64,
                _ => 0,
            })
            .sum()
    }
    history
        .iter()
        .map(|message| match &message.content {
            ProjectedContent::Parts(parts) => parts_bytes(parts),
            ProjectedContent::ToolResult(result) => parts_bytes(&result.provider_parts),
            _ => 0,
        })
        .sum()
}

/// The prompt-token count Cursor is told for one invocation: the whole context
/// the model read. For Claude `input_tokens` is only the uncached remainder
/// (often a few hundred tokens of a 900k-token chat), while
/// `context_input_tokens` adds the cache reads and writes. Reporting the small
/// number told Cursor its context was nearly empty (measured 2026-11-21).
fn usage_prompt_tokens(usage: &Usage) -> i32 {
    usage
        .context_input_tokens
        .or(usage.input_tokens)
        .unwrap_or_default()
        .min(i32::MAX as u64) as i32
}

fn message_text(message: &inf::InferenceCoreMessage) -> String {
    match message.content.as_ref() {
        Some(inf::inference_core_message::Content::Text(text)) => text.clone(),
        Some(inf::inference_core_message::Content::Parts(parts)) => parts
            .parts
            .iter()
            .filter_map(|part| match part.part.as_ref()? {
                inf::inference_content_part::Part::Text(text) => Some(text.text.as_str()),
                _ => None,
            })
            .collect::<String>(),
        _ => String::new(),
    }
}

fn message_parts(message: &inf::InferenceCoreMessage) -> Vec<ContentPart> {
    match message.content.as_ref() {
        Some(inf::inference_core_message::Content::Parts(parts)) => content_parts(&parts.parts),
        Some(inf::inference_core_message::Content::Text(text)) if !text.is_empty() => {
            vec![ContentPart::Text { text: text.clone() }]
        }
        _ => Vec::new(),
    }
}

fn content_parts(parts: &[inf::InferenceContentPart]) -> Vec<ContentPart> {
    parts
        .iter()
        .filter_map(|part| match part.part.as_ref()? {
            inf::inference_content_part::Part::Text(text) => Some(ContentPart::Text {
                text: text.text.clone(),
            }),
            inf::inference_content_part::Part::Image(image) => {
                let data = decode_image(&image.data)?;
                Some(ContentPart::Image {
                    mime_type: image.mime_type.clone().unwrap_or_else(|| "image/png".into()),
                    data,
                })
            }
            inf::inference_content_part::Part::File(_) => None,
        })
        .collect()
}

fn decode_image(value: &str) -> Option<Vec<u8>> {
    let encoded = if let Some((_, encoded)) = value.split_once(',') {
        encoded
    } else {
        value
    };
    base64::engine::general_purpose::STANDARD.decode(encoded).ok()
}

/// A Context menu value from the picker: `131072`, `512k`, `1m` -> that many
/// tokens. A value that names no size (`dynamic`, a row's own no-cap choice)
/// parses to None, i.e. no cap requested: the trim falls back to the row's
/// configured `context_window_tokens`.
fn parse_context(value: &str) -> Option<u64> {
    let value = value.trim().to_ascii_lowercase();
    let (number, multiplier) = match value.strip_suffix('m') {
        Some(number) => (number, 1_000_000),
        None => match value.strip_suffix('k') {
            Some(number) => (number, 1_000),
            None => (value.as_str(), 1),
        },
    };
    number
        .parse::<u64>()
        .ok()
        .map(|number| number.saturating_mul(multiplier))
}

fn value_text(value: &prost_types::Value) -> String {
    match value.kind.as_ref() {
        Some(prost_types::value::Kind::StringValue(text)) => text.clone(),
        Some(prost_types::value::Kind::NullValue(_)) | None => String::new(),
        _ => serde_json::to_string(&value_json(value)).unwrap_or_default(),
    }
}

fn struct_json(value: &prost_types::Struct) -> serde_json::Value {
    value_json(&prost_types::Value {
        kind: Some(prost_types::value::Kind::StructValue(value.clone())),
    })
}

/// A number from a protobuf Struct (a double): every number Cursor sends in a
/// tool's JSON schema arrives as a double, so `minItems: 1` arrives as `1.0`.
/// A whole number that fits an integer is written back as one (`1`, not `1.0`):
/// a JSON-schema reader such as Basalt's grammar compiler rejects `1.0` as
/// `minItems must be a non-negative integer` (2026-12-22, every Qwen4 call
/// failed on TodoWrite.todos).
fn number_json(number: f64) -> serde_json::Value {
    if number.is_finite() && number.fract() == 0.0 {
        if number >= 0.0 && number <= u64::MAX as f64 && (number as u64) as f64 == number {
            return serde_json::Value::Number(serde_json::Number::from(number as u64));
        }
        if number < 0.0 && number >= i64::MIN as f64 && (number as i64) as f64 == number {
            return serde_json::Value::Number(serde_json::Number::from(number as i64));
        }
    }
    serde_json::Number::from_f64(number)
        .map(serde_json::Value::Number)
        .unwrap_or(serde_json::Value::Null)
}

fn value_json(value: &prost_types::Value) -> serde_json::Value {
    match value.kind.as_ref() {
        Some(prost_types::value::Kind::NullValue(_)) | None => serde_json::Value::Null,
        Some(prost_types::value::Kind::NumberValue(number)) => number_json(*number),
        Some(prost_types::value::Kind::StringValue(text)) => serde_json::Value::String(text.clone()),
        Some(prost_types::value::Kind::BoolValue(value)) => serde_json::Value::Bool(*value),
        Some(prost_types::value::Kind::StructValue(value)) => serde_json::Value::Object(
            value
                .fields
                .iter()
                .map(|(key, value)| (key.clone(), value_json(value)))
                .collect(),
        ),
        Some(prost_types::value::Kind::ListValue(value)) => {
            serde_json::Value::Array(value.values.iter().map(value_json).collect())
        }
    }
}

fn json_prost_value(value: &serde_json::Value) -> prost_types::Value {
    use prost_types::value::Kind;
    let kind = match value {
        serde_json::Value::Null => Kind::NullValue(0),
        serde_json::Value::Bool(flag) => Kind::BoolValue(*flag),
        serde_json::Value::Number(number) => Kind::NumberValue(number.as_f64().unwrap_or_default()),
        serde_json::Value::String(text) => Kind::StringValue(text.clone()),
        serde_json::Value::Array(items) => Kind::ListValue(prost_types::ListValue {
            values: items.iter().map(json_prost_value).collect(),
        }),
        serde_json::Value::Object(map) => Kind::StructValue(prost_types::Struct {
            fields: map.iter().map(|(key, value)| (key.clone(), json_prost_value(value))).collect(),
        }),
    };
    prost_types::Value { kind: Some(kind) }
}

/// Tool-call arguments as the protobuf Struct Cursor's response message
/// expects. Arguments that are not a JSON object become an empty Struct; the
/// raw text still travels in `raw_tool_call_args`.
fn args_struct(args: &str) -> prost_types::Struct {
    match serde_json::from_str::<serde_json::Value>(args) {
        Ok(serde_json::Value::Object(map)) => prost_types::Struct {
            fields: map.iter().map(|(key, value)| (key.clone(), json_prost_value(value))).collect(),
        },
        _ => prost_types::Struct::default(),
    }
}

/// The thinking Cursor stores with a reply and returns on every later request.
/// It is named after its model, so only that model gets it back.
fn stored_thinking(
    state: &crate::model::ProviderReplayState,
    model_id: &str,
) -> Vec<inf::InferenceReasoningPart> {
    let part = |text: &str, signature: Option<&str>| inf::InferenceReasoningPart {
        text: text.to_owned(),
        signature: signature.map(str::to_owned),
        model_name: Some(model_id.to_owned()),
        ..Default::default()
    };
    match state.provider_kind.as_str() {
        "openai_chat" => state.value["reasoning_content"]
            .as_str()
            .map(|text| part(text, None))
            .into_iter()
            .collect(),
        "anthropic" => state.value["blocks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|block| {
                if let Some(data) = block["data"].as_str() {
                    return Some(inf::InferenceReasoningPart {
                        is_redacted: true,
                        redacted_data: Some(data.to_owned()),
                        ..part("", None)
                    });
                }
                Some(part(block["thinking"].as_str()?, Some(block["signature"].as_str()?)))
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// The reverse of [`stored_thinking`]: the text, and the state the model's own
/// adapter sends back. Only Claude signs its thinking.
fn replayed_thinking(
    parts: &[inf::InferenceReasoningPart],
    model_id: Option<&str>,
) -> (String, Option<crate::model::ProviderReplayState>) {
    let own = parts
        .iter()
        .filter(|part| part.model_name.is_some() && part.model_name.as_deref() == model_id)
        .collect::<Vec<_>>();
    let text = own.iter().map(|part| part.text.as_str()).collect::<String>();
    let signed = own
        .iter()
        .filter_map(|part| {
            if let Some(data) = part.redacted_data.as_deref() {
                return Some(serde_json::json!({"type": "redacted_thinking", "data": data}));
            }
            let signature = part.signature.as_deref()?;
            Some(serde_json::json!({
                "type": "thinking",
                "thinking": part.text,
                "signature": signature,
            }))
        })
        .collect::<Vec<_>>();
    let (provider_kind, value) = if !signed.is_empty() {
        ("anthropic", serde_json::json!({ "blocks": signed }))
    } else if !text.is_empty() {
        ("openai_chat", serde_json::json!({ "reasoning_content": text }))
    } else {
        return (text, None);
    };
    let state = crate::model::ProviderReplayState {
        provider_kind: provider_kind.into(),
        value,
    };
    (text, Some(state))
}

/// The finished assistant message for one invocation, as Cursor's own backend
/// sends it in `response_info`. Cursor resolves `stream.response` from this
/// frame only; its summarizer reads `response.messages`, so without it every
/// compaction came back as "Summarization returned empty text" even though
/// the text had streamed (measured 2026-11-22: 18-25k chars sent per summary,
/// all reported empty).
fn response_info_frame(
    invocation_id: &str,
    model: &str,
    text: &str,
    tool_calls: &[(String, String, String)],
    thinking: Vec<inf::InferenceReasoningPart>,
) -> inf::InferenceResponseInfo {
    inf::InferenceResponseInfo {
        id: invocation_id.to_owned(),
        model: model.to_owned(),
        created_at: crate::provider::unix_now_ms() as i64,
        messages: vec![inf::InferenceResponseMessage {
            id: format!("{invocation_id}-assistant"),
            role: inf::InferenceMessageRole::Assistant as i32,
            content: (!text.is_empty()).then(|| text.to_owned()),
            tool_calls: tool_calls
                .iter()
                .map(|(call_id, name, args)| inf::InferenceToolCall {
                    tool_call_id: call_id.clone(),
                    tool_name: name.clone(),
                    args: Some(args_struct(args)),
                    raw_tool_call_args: Some(args.clone()),
                })
                .collect(),
            reasoning_parts: thinking,
        }],
        error_message: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::RouteSlot;

    #[test]
    fn terminal_no_tool_invocation_finishes_the_run() {
        assert!(invocation_finishes_run(false, 0, 0));
        assert!(!invocation_finishes_run(false, 1, 0));
        assert!(!invocation_finishes_run(false, 3, 0));
        assert!(invocation_finishes_run(true, 1, 0));
        assert!(!invocation_finishes_run(false, 0, 1));
        assert!(invocation_finishes_run(true, 0, 1));
    }

    #[test]
    fn a_pending_tool_call_keeps_the_session_open_until_its_result_arrives() {
        let call = tool_call_message("read-call");
        assert_eq!(pending_tool_call_count(&[call.clone()]), 1);

        let result = tool_result_message("read-call", "child result".into());
        assert_eq!(pending_tool_call_count(&[call, result]), 0);
    }

    #[test]
    fn a_compaction_summary_does_not_finish_the_parent_run() {
        let request = inf::InferenceStreamRequest {
            messages: vec![text_message(
                4,
                "You are an intelligent assistant, tasked with summarizing the following conversation."
                    .into(),
            )],
            ..Default::default()
        };
        assert!(is_summarization_request(&request));

        let normal = inf::InferenceStreamRequest {
            messages: vec![text_message(4, "You are Cursor.".into())],
            ..Default::default()
        };
        assert!(!is_summarization_request(&normal));
    }

    #[test]
    fn a_background_task_placeholder_is_still_a_pending_child() {
        let call = task_call_message("task-call");
        let acknowledgement = tool_result_message(
            "task-call",
            "Subagent is running in the background. If needed, you can monitor its output by tailing the transcript.".into(),
        );
        assert_eq!(pending_tool_call_count(&[call.clone(), acknowledgement]), 1);

        let completed = tool_result_message("task-call", "This is the output of the subagent".into());
        assert_eq!(pending_tool_call_count(&[call, completed]), 0);
    }

    #[test]
    fn a_background_placeholder_on_a_non_task_tool_is_not_pending() {
        let call = tool_call_message("read-call");
        let placeholder = tool_result_message(
            "read-call",
            "Subagent is running in the background. If needed, you can monitor its output by tailing the transcript.".into(),
        );
        assert_eq!(pending_tool_call_count(&[call, placeholder]), 0);
    }

    #[test]
    fn finishing_a_run_cancels_heartbeat_and_closes_the_sse() {
        let (events, mut receiver) = broadcast::channel(2);
        let heartbeat_stop = CancellationToken::new();

        close_terminal_session(&events, &heartbeat_stop);

        assert!(heartbeat_stop.is_cancelled());
        assert!(matches!(receiver.try_recv(), Ok(SessionEvent::Close)));
    }

    fn text_message(role: i32, text: String) -> inf::InferenceCoreMessage {
        inf::InferenceCoreMessage {
            role,
            content: Some(inf::inference_core_message::Content::Text(text)),
            ..Default::default()
        }
    }

    fn tool_call_message(call_id: &str) -> inf::InferenceCoreMessage {
        named_tool_call_message(call_id, "Read")
    }

    fn task_call_message(call_id: &str) -> inf::InferenceCoreMessage {
        named_tool_call_message(call_id, "Task")
    }

    fn named_tool_call_message(call_id: &str, tool_name: &str) -> inf::InferenceCoreMessage {
        inf::InferenceCoreMessage {
            role: 2,
            tool_calls: vec![inf::InferenceToolCall {
                tool_call_id: call_id.into(),
                tool_name: tool_name.into(),
                args: Some(prost_types::Struct::default()),
                raw_tool_call_args: None,
            }],
            ..Default::default()
        }
    }

    fn tool_result_message(call_id: &str, content: String) -> inf::InferenceCoreMessage {
        inf::InferenceCoreMessage {
            role: 3,
            content: Some(inf::inference_core_message::Content::ToolContent(
                inf::InferenceToolResultContent {
                    parts: vec![inf::InferenceToolResultPart {
                        tool_call_id: call_id.into(),
                        tool_name: "Read".into(),
                        result: Some(prost_types::Value {
                            kind: Some(prost_types::value::Kind::StringValue(content)),
                        }),
                        ..Default::default()
                    }],
                },
            )),
            ..Default::default()
        }
    }

    #[test]
    fn synthetic_oversized_run_inference_history_is_capped_and_keeps_recent_tool_pair() {
        // Mirrors the pathological chat: thousands of failed retry messages
        // (10,004 messages, roughly 5M tokens) followed by the current user
        // turn and a real tool round. The request must fit the window without
        // cutting the recent assistant call away from its result.
        let mut messages = Vec::with_capacity(10_006);
        messages.push(text_message(4, "You are Cursor.".into()));
        for retry in 0..5_000 {
            messages.push(text_message(
                1,
                format!("failed retry {retry}: {}", "x".repeat(2_000)),
            ));
            messages.push(text_message(
                2,
                format!("still failing {retry}: {}", "y".repeat(2_000)),
            ));
        }
        messages.push(text_message(1, "finish the task".into()));
        messages.push(tool_call_message("recent-call"));
        messages.push(tool_result_message("recent-call", "recent result".into()));
        let raw_bytes: usize = messages
            .iter()
            .map(|message| match message.content.as_ref() {
                Some(inf::inference_core_message::Content::Text(text)) => text.len(),
                _ => 0,
            })
            .sum();
        assert_eq!(messages.len(), 10_004);
        assert!(raw_bytes > 20_000_000, "synthetic history must be millions of tokens");

        let request = inf::InferenceStreamRequest {
            messages,
            model_config: Some(inf::InferenceModelConfig {
                max_tokens: Some(16_384),
                ..Default::default()
            }),
            ..Default::default()
        };
        let model =
            build_model_request(&request, "synthetic-hash", &None, Some(1_000_000), false)
                .unwrap();

        let budget = 1_000_000 - 1_000_000 / CONTEXT_RESERVE_DIVISOR - 16_384;
        assert!(
            estimate_context_tokens(&model.prompt, &model.history) <= budget,
            "trimmed history must fit the context budget"
        );
        assert!(model.history.len() < 2_000, "old retry history must be dropped");
        assert_eq!(model.history.first().map(|message| &message.role), Some(&Role::User));
        // The message that opened the chat stays; the retries after it go.
        assert_eq!(model.history[0].message_id, "inference:1");
        assert!(!model
            .history
            .iter()
            .any(|message| message.message_id == "inference:3"));

        let call = model
            .history
            .iter()
            .position(|message| {
                matches!(
                    &message.content,
                    ProjectedContent::Assistant { calls, .. }
                        if calls.iter().any(|call| call.call_id == "recent-call")
                )
            })
            .expect("recent assistant tool call must survive");
        let result = model
            .history
            .iter()
            .position(|message| {
                matches!(
                    &message.content,
                    ProjectedContent::ToolResult(result) if result.call_id == "recent-call"
                )
            })
            .expect("recent tool result must survive");
        assert!(call < result, "tool result must follow its assistant call");
        assert!(model.history.iter().any(|message| matches!(
            &message.content,
            ProjectedContent::Parts(parts)
                if parts.iter().any(|part| matches!(part, ContentPart::Text { text } if text == "finish the task"))
        )));
    }

    fn trim_history_to_context(
        history: &mut Vec<ProjectedMessage>,
        prompt: &PromptSpec,
        configured_window: Option<u64>,
        requested_window: Option<u64>,
        output_tokens: Option<u64>,
    ) -> Option<TrimmedHistory> {
        trim_history_to_context_at(history, prompt, configured_window, requested_window, output_tokens, 4)
    }

    #[test]
    fn trim_starts_at_a_user_turn_and_keeps_the_tool_pair() {
        let history = vec![
            ProjectedMessage {
                message_id: "old".into(),
                role: Role::User,
                content: ProjectedContent::Parts(vec![ContentPart::Text {
                    text: "x".repeat(400_000),
                }]),
            },
            ProjectedMessage {
                message_id: "turn".into(),
                role: Role::User,
                content: ProjectedContent::Parts(vec![ContentPart::Text {
                    text: "inspect the file".into(),
                }]),
            },
            ProjectedMessage {
                message_id: "call".into(),
                role: Role::Assistant,
                content: ProjectedContent::Assistant {
                    text: String::new(),
                    thinking: String::new(),
                    replay_state: None,
                    calls: vec![ToolCallContent {
                        index: 0,
                        call_id: "boundary-call".into(),
                        name: "Read".into(),
                        arguments: serde_json::json!({"path": "/tmp/file"}),
                    }],
                },
            },
            ProjectedMessage {
                message_id: "result".into(),
                role: Role::Tool,
                content: ProjectedContent::ToolResult(ToolResultContent {
                    call_id: "boundary-call".into(),
                    name: "Read".into(),
                    content: "r".repeat(60_000),
                    is_error: false,
                    image: None,
                    provider_parts: Vec::new(),
                }),
            },
        ];
        let mut trimmed = history;
        let prompt = PromptSpec {
            instructions: String::new(),
            tools: Vec::new(),
        };
        trim_history_to_context(&mut trimmed, &prompt, Some(20_000), None, Some(1))
            .expect("history must be trimmed");

        assert_eq!(trimmed.first().map(|message| message.message_id.as_str()), Some("turn"));
        assert!(trimmed.iter().any(|message| message.message_id == "call"));
        assert!(trimmed.iter().any(|message| message.message_id == "result"));
    }

    #[test]
    fn trim_caps_retry_only_history_even_without_a_user_boundary() {
        let assistant = |id: &str| ProjectedMessage {
            message_id: id.into(),
            role: Role::Assistant,
            content: ProjectedContent::Assistant {
                text: "retry failed".repeat(3_000),
                thinking: String::new(),
                replay_state: None,
                calls: Vec::new(),
            },
        };
        let mut history = vec![
            ProjectedMessage {
                message_id: "old-user".into(),
                role: Role::User,
                content: ProjectedContent::Parts(vec![ContentPart::Text {
                    text: "x".repeat(400_000),
                }]),
            },
            assistant("retry-1"),
            assistant("retry-2"),
            assistant("retry-3"),
        ];
        let prompt = PromptSpec {
            instructions: String::new(),
            tools: Vec::new(),
        };
        trim_history_to_context(&mut history, &prompt, Some(20_000), None, Some(1))
            .expect("history must be trimmed");

        // The fallback must not walk back to the ancient user and blow the
        // budget again just to satisfy the boundary rule.
        assert!(estimate_context_tokens(&prompt, &history) <= 17_999);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].message_id, "retry-3");
    }

    /// 2026-12-18: an Opus chat whose last answered turn held 991,548 real
    /// tokens was estimated under its 772,000-token budget at four chars per
    /// token, so nothing was trimmed; the next turn held 1,006,335 tokens and
    /// Anthropic refused it ("prompt is too long") 135 times in a row while
    /// Cursor showed "Reconnecting...". The provider's own count must drive the
    /// next trim.
    #[test]
    fn a_measured_conversation_is_trimmed_at_its_real_density() {
        // The refusal Anthropic sent, verbatim, is a measurement.
        let refusal = "provider error: Anthropic 502 Bad Gateway: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Claude Messages API refused (400): {\\\"type\\\":\\\"error\\\",\\\"error\\\":{\\\"type\\\":\\\"invalid_request_error\\\",\\\"message\\\":\\\"prompt is too long: 1006335 tokens > 1000000 maximum\\\"}}\"}}";
        assert_eq!(refused_prompt_tokens(refusal), Some(1_006_335));
        assert_eq!(refused_prompt_tokens("model limit 1048576 tokens, requested 1262498"), Some(1_262_498));
        assert_eq!(refused_prompt_tokens("429 Too Many Requests"), None);

        // Text the four-char estimate puts under budget, which really holds
        // more than the window: exactly the state the chat was in.
        let message = |index: usize| ProjectedMessage {
            message_id: format!("o{index}"),
            role: if index % 2 == 0 { Role::User } else { Role::Assistant },
            content: ProjectedContent::Parts(vec![ContentPart::Text {
                text: format!("let v{index} = f({index});\n").repeat(240),
            }]),
        };
        let prompt = PromptSpec { instructions: String::new(), tools: Vec::new() };
        let window = Some(100_000);
        let output = Some(10_000);
        let budget = context_budget(window, None, output);
        let fresh = || (0..62).map(message).collect::<Vec<_>>();
        let estimated = estimate_context_tokens_at(&prompt, &fresh(), 4);
        assert!(estimated <= budget, "fixture must pass the four-char estimate: {estimated} vs {budget}");
        // ...while its real size (1.3x, as measured below) is over the whole window.
        assert!(estimated * 13 / 10 > 100_000, "fixture's real size must exceed the window: {}", estimated * 13 / 10);

        // Before any measurement: the base density, and no trim (the bug).
        let mut history = fresh();
        assert!(trim_history_to_context_at(&mut history, &prompt, calibrated_window(window, undercount_permille(None)), None, output, 4).is_none());

        // The provider then says the same history held 1.3x the estimate.
        let real = estimated * 13 / 10;
        let measured = Some(MeasuredContext { tokens: real, estimated });
        let permille = undercount_permille(measured);
        assert!((1_299..=1_300).contains(&permille), "undercount {permille}");
        let calibrated_budget = context_budget(calibrated_window(window, permille), None, output);
        assert!(
            estimated > calibrated_budget,
            "fixture must be over the calibrated budget: estimated {estimated}, budget {budget}, calibrated {calibrated_budget}, real {real}"
        );
        let mut history = fresh();
        let trimmed = trim_history_to_context_at(&mut history, &prompt, calibrated_window(window, permille), None, output, 4)
            .expect("the measured density must trim a history the default left alone");
        assert!(history.len() < 62);
        // What is sent now fits by the provider's own measure.
        let kept_real = estimate_context_tokens_at(&prompt, &history, 4) * real / estimated;
        assert!(kept_real <= budget + budget / 10, "kept {kept_real} real tokens against budget {budget}");
        assert!(trimmed.estimated_tokens <= trimmed.budget);
    }

    /// A tool's JSON schema arrives as a protobuf Struct, so every number in it
    /// is a double: `minItems: 1` arrives as 1.0. The engine must send it back
    /// as the integer 1 - Basalt's grammar compiler rejected `1.0` with
    /// "minItems must be a non-negative integer" and every Qwen4 call failed.
    #[test]
    fn tool_schema_whole_number_doubles_come_back_as_integers() {
        let schema = serde_json::json!({
            "type": "object",
            "required": ["todos"],
            "properties": {
                "todos": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 100,
                    "items": {"type": "object", "properties": {"id": {"type": "number", "multipleOf": 0.5}}}
                }
            }
        });
        // Cursor's wire: the JSON goes through the protobuf Struct (doubles).
        let wire: prost_types::Struct = match json_prost_value(&schema) {
            prost_types::Value { kind: Some(prost_types::value::Kind::StructValue(s)) } => s,
            other => panic!("not a struct: {other:?}"),
        };
        let back = struct_json(&wire);
        assert_eq!(back["properties"]["todos"]["minItems"], serde_json::json!(1));
        assert_eq!(back["properties"]["todos"]["maxItems"], serde_json::json!(100));
        let text = serde_json::to_string(&back).unwrap();
        assert!(text.contains("\"minItems\":1,"), "{text}");
        assert!(text.contains("\"multipleOf\":0.5"), "{text}");
        // a whole-number double must not print as 1.0 anywhere in the schema
        assert!(!text.contains(":1.0"), "{text}");
    }

    /// A row's context choice that is not a size ("dynamic": no cap, the
    /// server sizes the window itself) parses to no requested window, so the
    /// trim uses the row's own configured window; fixed caps still parse.
    #[test]
    fn a_dynamic_context_choice_requests_no_cap_and_a_numeric_choice_is_a_cap() {
        assert_eq!(parse_context("dynamic"), None);
        assert_eq!(parse_context("131072"), Some(131_072));
        assert_eq!(parse_context("512k"), Some(512_000));
        let configured = Some(1_048_576);
        assert_eq!(
            context_budget(configured, parse_context("dynamic"), None),
            context_budget(configured, None, None)
        );
        assert_eq!(
            context_budget(configured, parse_context("131072"), None),
            context_budget(Some(131_072), None, None)
        );
    }

    #[test]
    fn a_looser_measurement_never_stops_a_trim() {
        assert_eq!(undercount_permille(Some(MeasuredContext { tokens: 500, estimated: 1_000 })), 1_000);
        assert_eq!(undercount_permille(Some(MeasuredContext { tokens: 0, estimated: 1_000 })), 1_000);
        assert_eq!(calibrated_window(Some(100_000), 1_000), Some(100_000));
        assert_eq!(calibrated_window(Some(1_000_000), 1_300), Some(769_230));
        assert_eq!(calibrated_window(None, 1_300), None);
    }

    /// Measured 2026-11-30: a Gemini chat's history read 883,616 tokens at the
    /// four-chars estimate and was 1,049,815 real tokens, so Google refused it
    /// ("input token count exceeds the maximum number of tokens allowed
    /// (1048576)", 16 chats). The same history must be trimmed at the density
    /// non-Claude rows use.
    #[test]
    fn a_gemini_history_is_trimmed_at_its_measured_density() {
        let message = |index: usize| ProjectedMessage {
            message_id: format!("g{index}"),
            role: if index % 2 == 0 { Role::User } else { Role::Assistant },
            content: ProjectedContent::Parts(vec![ContentPart::Text {
                text: format!("const value_{index} = compute({index});\n").repeat(118),
            }]),
        };
        let prompt = PromptSpec { instructions: String::new(), tools: Vec::new() };
        let mut dense_history: Vec<ProjectedMessage> = (0..76).map(message).collect();
        let dense_before = estimate_context_tokens_at(&prompt, &dense_history, crate::model::DENSE_CHARS_PER_TOKEN);
        let loose_before = estimate_context_tokens_at(&prompt, &dense_history, 4);
        assert!(loose_before <= 90_000, "fixture must fit the budget at four chars: {loose_before}");
        assert!(dense_before > 90_000, "and not at the dense estimate: {dense_before}");

        let trimmed = trim_history_to_context_at(&mut dense_history, &prompt, Some(100_000), None, Some(1), crate::model::DENSE_CHARS_PER_TOKEN)
            .expect("a history over budget at the dense estimate must be trimmed");
        assert!(trimmed.estimated_tokens <= trimmed.budget);
        assert!(dense_history.len() < 76);

        // The same history measured at four chars still fits, so the four-char
        // path leaves it alone: the density is what changes the outcome.
        let mut loose_history: Vec<ProjectedMessage> = (0..76).map(message).collect();
        assert!(trim_history_to_context(&mut loose_history, &prompt, Some(100_000), None, Some(1)).is_none());
    }

    /// Measured 2026-11-21: once a long chat was over the budget, the
    /// newest-first walk cut it at a new message on every turn, and each move
    /// rewrote the provider's whole cached prefix (600k-875k tokens per turn).
    /// The cut must stay put while the chat grows by a few turns.
    #[test]
    fn trim_keeps_the_same_cut_while_the_chat_grows() {
        let message = |index: usize| ProjectedMessage {
            message_id: format!("m{index}"),
            role: if index % 2 == 0 { Role::User } else { Role::Assistant },
            content: if index % 2 == 0 {
                ProjectedContent::Parts(vec![ContentPart::Text { text: format!("{index} ").repeat(8_000) }])
            } else {
                ProjectedContent::Assistant {
                    text: format!("{index} ").repeat(8_000),
                    thinking: String::new(),
                    replay_state: None,
                    calls: Vec::new(),
                }
            },
        };
        let prompt = PromptSpec { instructions: String::new(), tools: Vec::new() };
        let trimmed_ids = |count: usize| {
            let mut history: Vec<ProjectedMessage> = (0..count).map(message).collect();
            trim_history_to_context(&mut history, &prompt, Some(100_000), None, Some(1))
                .expect("history must be trimmed");
            assert!(estimate_context_tokens(&prompt, &history) <= 90_000);
            assert_eq!(history[0].role, Role::User);
            history.into_iter().map(|message| message.message_id).collect::<Vec<_>>()
        };
        // 58 messages is where the cut has just moved.
        let base = trimmed_ids(58);
        assert!(trimmed_ids(60).starts_with(&base), "two more messages must not move the cut");
        assert!(trimmed_ids(62).starts_with(&base), "four more messages must not move the cut");
        // Whatever the starting point, it moves about once per chunk (4.5
        // messages here), never on every message. Two pinned messages come first.
        let cuts = (58..98).map(|count| trimmed_ids(count)[2].clone()).collect::<std::collections::HashSet<_>>();
        assert!(cuts.len() <= 10, "{} cuts over 40 messages", cuts.len());
    }

    /// Chat b17d11be, 2026-12-22: one long agentic turn holds the owner's
    /// request at the start and only tool rounds after it. With no later user
    /// message to cut at, the trim dropped the request itself and moved its cut
    /// on almost every call, so the provider's cache restarted from the system
    /// prompt again and again.
    #[test]
    fn a_long_turn_keeps_the_request_and_a_steady_cut() {
        let user = |id: &str, text: &str| ProjectedMessage {
            message_id: id.into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text { text: text.into() }]),
        };
        let history = |rounds: usize| {
            let mut history = vec![
                user("context", "<user_info>Windows</user_info>"),
                user("request", "build the per-chat judge"),
            ];
            for round in 0..rounds {
                history.push(ProjectedMessage {
                    message_id: format!("call-{round}"),
                    role: Role::Assistant,
                    content: ProjectedContent::Assistant {
                        text: String::new(),
                        thinking: String::new(),
                        replay_state: None,
                        calls: vec![ToolCallContent {
                            index: 0,
                            call_id: format!("id-{round}"),
                            name: "Read".into(),
                            arguments: serde_json::json!({"path": "/tmp/file"}),
                        }],
                    },
                });
                history.push(ProjectedMessage {
                    message_id: format!("result-{round}"),
                    role: Role::Tool,
                    content: ProjectedContent::ToolResult(ToolResultContent {
                        call_id: format!("id-{round}"),
                        name: "Read".into(),
                        content: "r".repeat(8_000),
                        is_error: false,
                        image: None,
                        provider_parts: Vec::new(),
                    }),
                });
            }
            history
        };
        let prompt = PromptSpec { instructions: String::new(), tools: Vec::new() };
        let trimmed_ids = |rounds: usize| {
            let mut history = history(rounds);
            trim_history_to_context(&mut history, &prompt, Some(100_000), None, Some(1))
                .expect("history must be trimmed");
            assert!(estimate_context_tokens(&prompt, &history) <= 90_000);
            history.into_iter().map(|message| message.message_id).collect::<Vec<_>>()
        };

        let base = trimmed_ids(60);
        assert_eq!(base[..2], ["context", "request"], "the owner's request is never trimmed");
        assert_eq!(base.last().map(String::as_str), Some("result-59"), "the newest round is kept");
        for pair in base[2..].chunks(2) {
            assert_eq!(
                pair[0].strip_prefix("call-"),
                pair[1].strip_prefix("result-"),
                "a result stays with its call"
            );
        }
        for rounds in 61..=64 {
            assert!(
                trimmed_ids(rounds).starts_with(&base),
                "{rounds} rounds: a few more rounds must not move the cut"
            );
        }
    }

    /// Chat 99e37990, 2026-12-23: a reply hit its output limit, Cursor added a
    /// note about it as a user message, and the trim cut the chat to that note
    /// (886 messages to 1). The model answered "I don't have a task to work on".
    #[test]
    fn a_note_from_cursor_is_never_taken_for_the_request() {
        let user = |id: &str, text: &str| ProjectedMessage {
            message_id: id.into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text { text: text.into() }]),
        };
        let work = |range: std::ops::Range<usize>| {
            range.map(|index| ProjectedMessage {
                message_id: format!("work-{index}"),
                role: Role::Assistant,
                content: ProjectedContent::Assistant {
                    text: "w".repeat(8_000),
                    thinking: String::new(),
                    replay_state: None,
                    calls: Vec::new(),
                },
            })
        };
        let note = "<system_reminder>Your response was cut off because it exceeded the output token limit. Please break your work into smaller pieces. Continue from where you left off.</system_reminder>";
        let prompt = PromptSpec { instructions: String::new(), tools: Vec::new() };
        let trimmed_ids = |mut history: Vec<ProjectedMessage>| {
            trim_history_to_context(&mut history, &prompt, Some(100_000), None, Some(1))
                .expect("history must be trimmed");
            history.into_iter().map(|message| message.message_id).collect::<Vec<_>>()
        };
        let opening = || vec![user("first", "review Flash"), user("rules", "be brief")];

        // The note is the newest message: the work before it stays.
        let mut history = opening();
        history.extend(work(0..10));
        history.push(user("request", "go ahead with everything"));
        history.extend(work(10..80));
        history.push(user("note", note));
        let kept = trimmed_ids(history);
        assert!(kept.contains(&"request".to_string()), "{kept:?}");
        assert!(kept.contains(&"work-79".to_string()), "{kept:?}");
        assert!(kept.len() > 20, "{} messages kept", kept.len());

        // The note is older than the cut: the owner's request is pinned, not the note.
        let mut history = opening();
        history.extend(work(0..10));
        history.push(user("request", "go ahead with everything"));
        history.extend(work(10..12));
        history.push(user("note", note));
        history.extend(work(12..80));
        let kept = trimmed_ids(history);
        assert!(kept.contains(&"request".to_string()), "{kept:?}");
        assert!(!kept.contains(&"note".to_string()), "{kept:?}");

        let finished = "<system_notification>\nThe following task has finished.\n</system_notification>\n<user_query>Briefly inform the user about the task result and perform any follow-up actions (if needed).</user_query>";
        assert!(written_by_cursor(&user("task", finished)));
        for owners in [
            "go ahead with everything".to_string(),
            "<user_query>\nfix it\n</user_query>".to_string(),
            format!("{note}\n<user_query>fix it</user_query>"),
            format!("{finished}<user_query>\nYou just stopped generating.\n</user_query>"),
            String::new(),
        ] {
            assert!(!written_by_cursor(&user("owner", &owners)), "{owners}");
        }
    }

    /// Measured 2026-11-21: Claude's `input_tokens` is only the uncached part
    /// (a few hundred tokens of a 900k-token chat). Cursor must be told the
    /// whole context, cache reads and writes included.
    #[test]
    fn usage_reports_the_whole_context_to_cursor() {
        let claude = Usage { input_tokens: Some(10), context_input_tokens: Some(60), ..Default::default() };
        assert_eq!(usage_prompt_tokens(&claude), 60);
        let plain = Usage { input_tokens: Some(7), context_input_tokens: None, ..Default::default() };
        assert_eq!(usage_prompt_tokens(&plain), 7);
    }

    #[test]
    fn detects_run_inference_run_request_by_agent_module() {
        let run = inf::RunInferenceRunRequest {
            conversation_id: "conversation".into(),
            requested_model: Some(inf::InferenceRequestedModel {
                model_id: "model".into(),
                ..Default::default()
            }),
            agent_mode: Some("agent".into()),
            agent_module: Some(inf::RunInferenceAgentModule {
                generation: "generation".into(),
                ..Default::default()
            }),
            supports_long_reasoning_reminder: true,
            ..Default::default()
        };
        let message = inf::RunInferenceClientMessage {
            message: Some(inf::run_inference_client_message::Message::RunRequest(run)),
        };
        let request = ai::BidiAppendRequest {
            data: String::new(),
            request_id: None,
            append_seqno: 0,
            data_binary: message.encode_to_vec(),
        };
        assert!(decode_append(&request, false).is_some());
    }

    /// Measured 2026-12-12, chat cda5bf46: Claude called Anthropic's own
    /// web_search four times beside one Shell call. The engine streamed those
    /// four to Cursor with no id and no name, Cursor stored one result for all
    /// four, and every later turn was refused with "tool_use ids were found
    /// without tool_result blocks". The stored history cannot be edited, so the
    /// engine must send one the provider accepts.
    #[test]
    fn nameless_calls_in_a_stored_history_are_dropped_with_their_result() {
        let call = |id: &str, name: &str| inf::InferenceToolCall {
            tool_call_id: id.into(),
            tool_name: name.into(),
            args: Some(prost_types::Struct::default()),
            raw_tool_call_args: None,
        };
        let request = inf::InferenceStreamRequest {
            messages: vec![
                text_message(1, "research it".into()),
                inf::InferenceCoreMessage {
                    role: 2,
                    tool_calls: vec![
                        call("", ""),
                        call("toolu_shell", "Shell"),
                        call("", ""),
                        call("", ""),
                        call("", ""),
                    ],
                    ..Default::default()
                },
                tool_result_message("", "tool not found".into()),
                tool_result_message("toolu_shell", "dates".into()),
                text_message(1, "try again".into()),
            ],
            ..Default::default()
        };
        let built = build_model_request(&request, "hash", &None, Some(1_000_000), false).unwrap();
        let calls = built
            .history
            .iter()
            .filter_map(|message| match &message.content {
                ProjectedContent::Assistant { calls, .. } => Some(calls),
                _ => None,
            })
            .flatten()
            .map(|call| call.call_id.as_str())
            .collect::<Vec<_>>();
        let results = built
            .history
            .iter()
            .filter_map(|message| match &message.content {
                ProjectedContent::ToolResult(result) => Some(result.call_id.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(calls, ["toolu_shell"]);
        assert_eq!(results, ["toolu_shell"], "one result per call, none left over");
    }

    /// A call the client never answered (a stop or crash mid-round) poisons the
    /// chat the same way on every provider. It is answered in place, before the
    /// next message, and a round that is complete is left exactly as it was.
    #[test]
    fn an_unanswered_call_gets_a_result_and_a_complete_round_is_untouched() {
        let request = inf::InferenceStreamRequest {
            messages: vec![
                text_message(1, "start".into()),
                tool_call_message("done"),
                tool_result_message("done", "ok".into()),
                tool_call_message("cut"),
                text_message(1, "continue".into()),
            ],
            ..Default::default()
        };
        let built = build_model_request(&request, "hash", &None, Some(1_000_000), false).unwrap();
        let shape = built
            .history
            .iter()
            .map(|message| match &message.content {
                ProjectedContent::Assistant { calls, .. } => format!("call {}", calls[0].call_id),
                ProjectedContent::ToolResult(result) => format!("result {}", result.call_id),
                ProjectedContent::Parts(_) => "user".into(),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            shape,
            ["user", "call done", "result done", "call cut", "result cut", "user"]
        );
        assert!(matches!(
            &built.history[2].content,
            ProjectedContent::ToolResult(result) if result.content == "ok" && !result.is_error
        ));
    }

    /// Measured 2026-12-12: with every DeepSeek account out, the chain still
    /// called a signed-out row through `model_fallbacks` and then diverted to
    /// the retired Hy4 row. Neither has a key, so both could only answer 401.
    #[tokio::test]
    async fn a_row_without_a_key_is_never_an_override_hop_or_a_rescue() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        let mut retired = fallback_model_input_at(
            "https://api.retired.example/v1",
            "Hy4 Flash Free",
            "hy4-flash-free",
        );
        retired.api_key = "signed-out".into();
        let retired = store.create_model(&retired).await.unwrap();
        store.retire_model_key(&retired.model_hash).await.unwrap();
        let target = std::collections::BTreeMap::from([(
            go1.model_hash.clone(),
            retired.model_hash.clone(),
        )]);
        store.set_model_fallbacks(target.clone()).await.unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        let chain = resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0)
            .await
            .unwrap();
        assert_eq!(chain, vec![go1.model_hash.clone()]);
    }

    /// Owner, 2026-12-16: "Imagine I'm doing work with opus 5.5 and then it
    /// suddenly diverts to opus 4.6, that can break my work." An override that
    /// names a row serving another model never joins the chain, even keyed by
    /// the row's own hash or by its host (the live `opencode.ai -> DeepSeek
    /// Direct` entry used to pull Direct into SubQ Savant's chain).
    #[tokio::test]
    async fn an_override_to_another_model_never_joins_the_chain() {
        let store = retry_test_store().await;
        let subq = store
            .create_model(&fallback_model_input_at(
                "https://opencode.ai/inference/go/openai/v1",
                "SubQ Savant 1.4 Free",
                "subq-savant-1.4-free",
            ))
            .await
            .unwrap();
        let direct = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "DeepSeek Direct", "deepseek-flash"))
            .await
            .unwrap();
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([
                ("opencode.ai".to_string(), direct.model_hash.clone()),
                (go1.model_hash.clone(), subq.model_hash.clone()),
            ]))
            .await
            .unwrap();
        let chain_of = |hash: String| {
            let store = store.clone();
            async move {
                let mut invocation = retry_invocation();
                invocation.request.model.model_id = hash;
                resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0)
                    .await
                    .unwrap()
            }
        };
        assert_eq!(chain_of(subq.model_hash.clone()).await, vec![subq.model_hash.clone()]);
        let deepseek = chain_of(go1.model_hash.clone()).await;
        assert!(!deepseek.contains(&subq.model_hash), "{deepseek:?}");
        assert!(deepseek.contains(&direct.model_hash), "Direct is the same model: {deepseek:?}");
    }

    #[test]
    fn interrupted_assistant_tail_gets_a_continuation_user_turn() {
        // A reloaded window resumes with the assistant's last response at the
        // end of the history. Claude rejects that prefill and DeepSeek answers
        // it with an empty response; the provider must see a user turn.
        let request = inf::InferenceStreamRequest {
            messages: vec![
                text_message(1, "finish the task".into()),
                text_message(2, "work in progress".into()),
            ],
            ..Default::default()
        };
        let model =
            build_model_request(&request, "synthetic-hash", &None, Some(1_000_000), false)
                .unwrap();
        let last = model.history.last().expect("history must not be empty");
        assert_eq!(last.role, Role::User);
        assert!(matches!(
            &last.content,
            ProjectedContent::Parts(parts)
                if matches!(parts.as_slice(), [ContentPart::Text { text }] if text == CONTINUATION_PROMPT)
        ));
    }

    #[test]
    fn task_variant_effort_beats_inherited_parameters() {
        // A Task child shows its own effort in the model string, but Cursor
        // also forwards the parent's effort parameter.  The child must not
        // silently run at the parent's level.
        let request = inf::InferenceStreamRequest {
            messages: vec![text_message(1, "write the checks".into())],
            model_id: Some("2d8a5bfb585a2eb4-1m-off".into()),
            requested_model: Some(inf::InferenceRequestedModel {
                model_id: "2d8a5bfb585a2eb4-1m-off".into(),
                parameters: vec![inf::InferenceModelParameterValue {
                    id: "effort".into(),
                    value: "max".into(),
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let model = build_model_request(
            &request,
            "2d8a5bfb585a2eb4",
            &request.requested_model,
            Some(1_000_000),
            true,
        )
        .unwrap();
        assert_eq!(model.model.reasoning.effort.as_deref(), Some("off"));
    }

    #[test]
    fn request_effort_still_applies_without_a_task_variant() {
        let request = inf::InferenceStreamRequest {
            messages: vec![text_message(1, "hello".into())],
            requested_model: Some(inf::InferenceRequestedModel {
                model_id: "2d8a5bfb585a2eb4".into(),
                parameters: vec![inf::InferenceModelParameterValue {
                    id: "effort".into(),
                    value: "high".into(),
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let model = build_model_request(
            &request,
            "2d8a5bfb585a2eb4",
            &request.requested_model,
            Some(1_000_000),
            false,
        )
        .unwrap();
        assert_eq!(model.model.reasoning.effort.as_deref(), Some("high"));
    }

    #[test]
    fn bare_subagent_ignores_the_parents_inherited_effort() {
        let request = inf::InferenceStreamRequest {
            messages: vec![text_message(1, "write the checks".into())],
            subagent_type: Some("generalPurpose".into()),
            requested_model: Some(inf::InferenceRequestedModel {
                model_id: "2d8a5bfb585a2eb4".into(),
                parameters: vec![inf::InferenceModelParameterValue {
                    id: "effort".into(),
                    value: "max".into(),
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let model = build_model_request(
            &request,
            "2d8a5bfb585a2eb4",
            &request.requested_model,
            Some(1_000_000),
            true,
        )
        .unwrap();
        // The child keeps no effort here so the row's own default applies. The
        // old code stamped a literal "off", which every Claude row refused
        // with 400 "output_config.effort: Input should be ..." and the Go
        // gateway refused with [400002].
        assert_eq!(model.model.reasoning.effort, None);
        assert!(
            !model.model.reasoning.enabled,
            "a bare child must not turn thinking on by itself"
        );
    }

    /// The whole path a Claude row takes: a bare Task child, the row's
    /// configured default effort, and the adapter that must not forward a
    /// value Anthropic does not enumerate.
    #[test]
    fn a_bare_claude_child_never_reaches_anthropic_with_an_unsupported_effort() {
        let config = crate::model::ModelConfig {
            model_hash: "fba68fed6b7e9ef8".into(),
            sort_order: 1,
            display_name: "Opus 5.5".into(),
            group_name: None,
            hidden: false,
            model_type: ModelType::Anthropic,
            base_url: "http://127.0.0.1:8771".into(),
            use_full_url: false,
            api_key: "claude-local-slot".into(),
            tooltip_data: String::new(),
            model_id: "claude-opus-5-5".into(),
            reasoning_effort: None,
            openai_endpoint: String::new(),
            openai_extra_params_enabled: false,
            openai_extra_params: serde_json::json!({}),
            custom_headers_enabled: false,
            custom_headers: serde_json::json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: serde_json::json!({}),
            context_window_tokens: Some(1_000_000),
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: Some("xhigh".into()),
            thinking_budget_tokens: None,
            reasoning_levels_json: crate::model::published::claude(),

            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        };
        let request = inf::InferenceStreamRequest {
            messages: vec![text_message(1, "write the checks".into())],
            subagent_type: Some("generalPurpose".into()),
            requested_model: Some(inf::InferenceRequestedModel {
                model_id: "fba68fed6b7e9ef8".into(),
                parameters: vec![inf::InferenceModelParameterValue {
                    id: "effort".into(),
                    value: "off".into(),
                }],
                ..Default::default()
            }),
            ..Default::default()
        };
        let mut built = build_model_request(
            &request,
            "fba68fed6b7e9ef8",
            &request.requested_model,
            Some(1_000_000),
            true,
        )
        .unwrap();
        assert_eq!(
            built.model.reasoning.effort, None,
            "the parent's off must not be inherited by a bare child"
        );
        config.configure(&mut built.model);
        assert_eq!(built.model.reasoning.effort.as_deref(), Some("xhigh"));

        // Even a row configured (or an old child stamped) with `off` reaches
        // the adapter, where it is dropped instead of refused.
        built.model.reasoning.effort = Some("off".into());
        let mut body = serde_json::json!({"model": "claude-opus-5-5", "messages": []});
        crate::provider::apply_anthropic_model_for_test(&mut body, &built.model);
        assert!(body.get("output_config").is_none(), "{body}");
    }

    #[test]
    fn invoke_model_decodes_enum_simulated_msg_reason() {
        // Cursor 3.30.8 sends simulated_msg_reason (field 24) as a varint
        // enum. A string declaration rejected every multitask wakeup with
        // "invalid wire type: Varint (expected LengthDelimited)".
        let request = inf::InferenceStreamRequest {
            simulated_msg_reason: Some(inf::SimulatedMsgReason::Multitask as i32),
            ..Default::default()
        };
        let message = inf::RunInferenceClientMessage {
            message: Some(inf::run_inference_client_message::Message::InvokeModel(
                inf::RunInferenceInvokeModel {
                    invocation_id: "invocation".into(),
                    request: Some(request),
                    ..Default::default()
                },
            )),
        };
        let append = ai::BidiAppendRequest {
            data: String::new(),
            request_id: None,
            append_seqno: 0,
            data_binary: message.encode_to_vec(),
        };
        let decoded = decode_append(&append, true).expect("enum reason must decode");
        assert!(matches!(
            decoded.message,
            Some(inf::run_inference_client_message::Message::InvokeModel(_))
        ));
    }

    #[test]
    fn legacy_agent_message_is_not_misdetected_as_inference() {
        let message = agent::AgentClientMessage {
            message: Some(agent::agent_client_message::Message::ClientHeartbeat(
                agent::ClientHeartbeat {},
            )),
        };
        let request = ai::BidiAppendRequest {
            data: String::new(),
            request_id: None,
            append_seqno: 0,
            data_binary: message.encode_to_vec(),
        };
        assert!(decode_append(&request, false).is_none());
    }

    #[test]
    fn context_parameter_parses_both_cursor_spellings() {
        assert_eq!(parse_context("1m"), Some(1_000_000));
        assert_eq!(parse_context("300k"), Some(300_000));
        assert_eq!(parse_context("4096"), Some(4_096));
    }

    #[test]
    fn openai_compatible_row_uses_the_openai_prompt_family() {
        let family = PromptFamily::for_model(ModelType::OpenAi, "deepseek-v4.1-flash");
        assert_eq!(family.vendor, "openai");
        assert_eq!(family.prompt_version, "latest");
    }

    #[test]
    fn anthropic_sonnet_row_uses_the_anthropic_vendor_and_latest_harness() {
        let family = PromptFamily::for_model(ModelType::Anthropic, "claude-sonnet-5-5");
        assert_eq!(family.vendor, "anthropic");
        assert_eq!(family.prompt_version, "latest");
    }

    #[test]
    fn run_ready_mode_configs_cover_every_local_loop_mode() {
        let configs = local_agent_mode_configs();
        let modes = configs
            .iter()
            .map(|config| config.mode_id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            modes,
            ["agent", "chat", "plan", "debug", "triage", "multitask"]
        );
        assert!(configs.iter().all(|config| !config.enable_ask_question_tool));
    }

    #[test]
    fn run_ready_subagent_config_accepts_every_visible_task_model() {
        let models = vec![
            task_model(
                "2d8a5bfb585a2eb4",
                "deepseek-v4.1-flash",
                "DeepSeek V4.1 Flash",
            ),
            task_model(
                "fba68fed6b7e9ef8",
                "claude-opus-5-5",
                "Opus 5.5",
            ),
        ];
        let config = local_subagent_model_config(&models, "fba68fed6b7e9ef8");

        assert_eq!(config.force_policy, "none");
        assert_eq!(config.parent_requested_model_name, "fba68fed6b7e9ef8");
        assert!(!config.task_tool_omitted);
        // One policy entry per row and effort, plus the row's bare hash, which
        // stays resolvable as the parent's own model name.
        let expected: usize = models.iter().map(|model| model.slugs().len() + 1).sum();
        assert_eq!(config.models.len(), expected);
        assert!(config.models.iter().any(|model| {
            model.slug == "2d8a5bfb585a2eb4"
                && model.valid
                && model.advertised
                && !model.blocked
        }));
        assert!(config
            .models
            .iter()
            .all(|model| model.valid && model.advertised && !model.blocked));
    }

    fn task_model(hash: &str, model_id: &str, display_name: &str) -> TaskModel {
        TaskModel::from_config(&crate::model::ModelConfig {
            model_hash: hash.into(),
            sort_order: 1,
            display_name: display_name.into(),
            group_name: None,
            hidden: false,
            model_type: if model_id.starts_with("claude") {
                ModelType::Anthropic
            } else {
                ModelType::OpenAi
            },
            base_url: "http://127.0.0.1:8771".into(),
            use_full_url: false,
            api_key: "key".into(),
            tooltip_data: String::new(),
            model_id: model_id.into(),
            reasoning_effort: None,
            openai_endpoint: String::new(),
            openai_extra_params_enabled: false,
            openai_extra_params: serde_json::json!({}),
            custom_headers_enabled: false,
            custom_headers: serde_json::json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: serde_json::json!({}),
            context_window_tokens: Some(1_000_000),
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: Some("xhigh".into()),
            thinking_budget_tokens: None,
            reasoning_levels_json: if model_id.starts_with("claude") {
                crate::model::published::claude()
            } else {
                crate::model::published::opencode_flash()
            },
            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        })
        .unwrap()
    }

    #[test]
    fn anthropic_haiku_row_uses_the_haiku_harness() {
        let family = PromptFamily::for_model(ModelType::Anthropic, "claude-haiku-5-5");
        assert_eq!(family.vendor, "anthropic");
        assert_eq!(family.prompt_version, "haiku");
    }

    #[test]
    fn unresolved_row_stays_recognizable_without_claiming_a_provider() {
        let family = PromptFamily::default();
        assert_eq!(family.vendor, "unknown");
        assert_eq!(family.prompt_version, "latest");
    }

    #[derive(Clone, Copy)]
    enum RetryScript {
        /// Never answers (a streaming route held open by the client).
        Pending,
        /// A provider refusal (a 401).
        Rejected,
    }

    struct ScriptedProvider {
        seen_call_ids: Arc<std::sync::Mutex<Vec<String>>>,
        script: RetryScript,
    }

    impl Provider for ScriptedProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            self.seen_call_ids
                .lock()
                .unwrap()
                .push(invocation.call_id.clone());
            match self.script {
                RetryScript::Pending => Box::pin(futures_util::stream::pending::<Result<ModelEvent>>()),
                RetryScript::Rejected => Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(Error::Provider(
                        "OpenAI Chat 401 Unauthorized: bad key".into(),
                    ))
                })),
            }
        }
    }

    /// Fails before its first event the way a dead network does: for the first
    /// `fail_first` attempts, then answers.
    struct OutageProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        fail_first: usize,
    }

    impl Provider for OutageProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let attempt = {
                let mut seen = self.seen.lock().unwrap();
                seen.push((
                    invocation.request.model.model_id.clone(),
                    invocation.call_id.clone(),
                ));
                seen.len()
            };
            if attempt <= self.fail_first {
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(transport_error())
                }))
            } else {
                Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                    ModelEvent::Done(crate::provider::FinishReason::Stop),
                )]))
            }
        }
    }

    /// Sends one event, then dies mid-stream: an answer that was already on the
    /// wire when the network went away.
    struct CutMidAnswerProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
    }

    impl Provider for CutMidAnswerProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let mut seen = self.seen.lock().unwrap();
            seen.push((
                invocation.request.model.model_id.clone(),
                invocation.call_id.clone(),
            ));
            drop(seen);
            let model_call_id = invocation.call_id.clone();
            Box::pin(futures_util::stream::iter(vec![
                Ok(ModelEvent::Start { model_call_id }),
                Ok(ModelEvent::TextDelta("half an".into())),
                Err(transport_error()),
            ]))
        }
    }

    fn transport_error() -> Error {
        Error::Provider(
            "provider stream transport failed while reading the response body: connection reset"
                .into(),
        )
    }

    fn retry_invocation() -> ModelInvocation {
        ModelInvocation {
            call_id: "call-1".into(),
            run_id: "run-1".into(),
            conversation_id: "conversation-1".into(),
            provider_call_index: 0,
            request: ModelRequest {
                prompt: PromptSpec {
                    instructions: String::new(),
                    tools: Vec::new(),
                },
                model: ModelSpec::new("test-model"),
                history: Vec::new(),
            },
        }
    }

    async fn run_retry_script(
        store: Store,
        script: RetryScript,
    ) -> (Vec<String>, Vec<Result<ModelEvent>>, Arc<PreEventRetryProvider>) {
        let seen_call_ids = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = Arc::new(
            PreEventRetryProvider::new(
                Arc::new(ScriptedProvider {
                    seen_call_ids: seen_call_ids.clone(),
                    script,
                }),
                store,
            )
            .with_network(crate::provider::NetworkWait::none()),
        );
        let events = provider
            .stream(retry_invocation(), CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen_call_ids.lock().unwrap().clone();
        (seen, events, provider)
    }

    #[tokio::test]
    async fn an_idle_subagent_completion_closes_the_session_but_an_active_one_keeps_it() {
        let store = Store::connect("sqlite::memory:")
            .await
            .expect("in-memory store");
        let provider = Arc::new(ScriptedProvider {
            seen_call_ids: Arc::new(std::sync::Mutex::new(Vec::new())),
            script: RetryScript::Pending,
        });
        let registry = InferenceRegistry::new(store, provider, crate::api::cursor::beacon::RuntimeBeacon::headless());

        let idle = registry.get_or_create("idle-subagent").await;
        let mut events = idle.events.subscribe();
        assert!(
            registry
                .finish_idle_after_subagent_completion("idle-subagent")
                .await,
            "an idle run must close when its child reports completion"
        );
        assert!(matches!(events.recv().await, Ok(SessionEvent::Close)));

        let active = registry.get_or_create("active-subagent").await;
        let cancellation = CancellationToken::new();
        active.cancellation.lock().await.insert("active".into(), cancellation.clone());
        assert!(
            !registry
                .finish_idle_after_subagent_completion("active-subagent")
                .await,
            "a streaming invocation owns the session until it ends"
        );
        assert!(!cancellation.is_cancelled());
    }

    #[tokio::test]
    async fn a_completed_finish_run_closes_even_with_a_background_task_pending() {
        let store = Store::connect("sqlite::memory:")
            .await
            .expect("in-memory store");
        let provider = Arc::new(ScriptedProvider {
            seen_call_ids: Arc::new(std::sync::Mutex::new(Vec::new())),
            script: RetryScript::Pending,
        });
        let registry = InferenceRegistry::new(store, provider, crate::api::cursor::beacon::RuntimeBeacon::headless());
        let session = registry.get_or_create("background-task").await;
        let mut events = session.events.subscribe();

        // Cursor queues the subagent wakeups until this parent turn ends. If
        // FinishRun is deferred because a Task is pending, the wakeups are
        // enqueued but never run and the chat sits on "Planning next moves".
        session
            .finish_run(&inf::RunInferenceFinishRun {
                aborted: false,
                turn_completed: Some(true),
            })
            .await;
        assert!(matches!(events.recv().await, Ok(SessionEvent::Close)));
    }

    #[tokio::test]
    async fn a_finish_run_for_an_unfinished_turn_does_not_close_the_session() {
        let store = Store::connect("sqlite::memory:")
            .await
            .expect("in-memory store");
        let provider = Arc::new(ScriptedProvider {
            seen_call_ids: Arc::new(std::sync::Mutex::new(Vec::new())),
            script: RetryScript::Pending,
        });
        let registry = InferenceRegistry::new(store, provider, crate::api::cursor::beacon::RuntimeBeacon::headless());
        let session = registry.get_or_create("partial-turn").await;
        let mut events = session.events.subscribe();

        session
            .finish_run(&inf::RunInferenceFinishRun {
                aborted: false,
                turn_completed: Some(false),
            })
            .await;
        assert!(
            tokio::time::timeout(Duration::from_millis(50), events.recv())
                .await
                .is_err(),
            "a turn_completed=false FinishRun must not end the run"
        );

        session
            .finish_run(&inf::RunInferenceFinishRun {
                aborted: false,
                turn_completed: Some(true),
            })
            .await;
        assert!(matches!(events.recv().await, Ok(SessionEvent::Close)));
    }

    /// The owner, 2026-11-18 17:14: *"I just changed my wifi from 5g to the 6g
    /// version and the subagents and main chats completely flopped. OBVIOUSLY,
    /// they should continue when the signal is back, why tf are they just
    /// dying?"* A provider that is unreachable for three seconds and then
    /// answers must produce the answer, on the same route, with no hand-over.
    ///
    /// Red on 21e5cc6: the old policy spent three retries inside ~1.6 s, walked
    /// the fallback chain (equally offline) and ended the turn with an error.
    #[tokio::test]
    async fn a_three_second_outage_completes_the_turn_on_the_same_route() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go 1", 0))
            .await
            .unwrap();
        let direct = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "direct-model"))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let health = Arc::new(crate::provider::RouteHealth::new());
        let provider = PreEventRetryProvider::with_health(
            // Three attempts fail (a three-second outage at the real 1 s / 2 s
            // backoff), the fourth answers.
            Arc::new(OutageProvider {
                seen: seen.clone(),
                fail_first: 3,
            }),
            store.clone(),
            health.clone(),
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_secs(15 * 60),
                crate::provider::Probe::from_fn(|_| async { true }),
            )
            .with_delays(Duration::from_millis(10), Duration::from_millis(50)),
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(events.len(), 1, "one answer, no error: {events:?}");
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))), "{events:?}");
        assert!(
            seen.iter().all(|(model, _)| *model == primary.model_hash),
            "every attempt stayed on the picked route: {seen:?}"
        );
        assert!(
            !seen.iter().any(|(model, _)| *model == direct.model_hash),
            "an offline network is offline for every route: {seen:?}"
        );
        assert!(
            health.cooling(&primary.model_hash, crate::provider::unix_now_ms()).is_none(),
            "a transport failure must never cool a healthy route"
        );
        assert!(
            seen.len() >= 3,
            "the hold must have retried across the outage: {seen:?}"
        );
    }

    /// The other half of the owner's rule: the wait is bounded. A network still
    /// dead at the cap ends the turn with one error naming the outage, not a
    /// chain of refusals and not a silent hang.
    #[tokio::test]
    async fn a_network_that_never_returns_ends_with_one_clear_error() {
        let store = retry_test_store().await;
        let primary = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            // The network never comes back: every attempt fails.
            Arc::new(OutageProvider {
                seen: seen.clone(),
                fail_first: usize::MAX,
            }),
            store,
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_millis(200),
                crate::provider::Probe::from_fn(|_| async { false }),
            )
            .with_delays(Duration::from_millis(10), Duration::from_millis(50)),
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;

        assert_eq!(events.len(), 1, "exactly one outcome, not a chain: {events:?}");
        let Err(Error::Provider(message)) = &events[0] else {
            panic!("the outage must end in one provider error: {events:?}");
        };
        assert!(message.contains("the network was unreachable for"), "{message}");
        assert!(message.contains("not sent to another route"), "{message}");
        assert!(message.contains("connection reset"), "{message}");
        let seen = seen.lock().unwrap().clone();
        assert!(
            seen.iter().all(|(model, _)| *model == primary.model_hash),
            "the whole wait stays on the picked route: {seen:?}"
        );
    }

    /// Stop must reach a held turn as promptly as a streaming one: the wait
    /// selects on the same cancellation token `Session::invoke` cancels.
    #[tokio::test]
    async fn stop_cancels_a_held_turn_promptly() {
        let store = retry_test_store().await;
        let primary = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        let provider = Arc::new(PreEventRetryProvider::new(
            Arc::new(OutageProvider {
                seen: Arc::new(std::sync::Mutex::new(Vec::new())),
                fail_first: usize::MAX,
            }),
            store,
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_secs(15 * 60),
                crate::provider::Probe::from_fn(|_| async { false }),
            )
            .with_delays(Duration::from_millis(50), Duration::from_millis(100)),
        ));
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();
        let cancellation = CancellationToken::new();
        let mut events = provider.stream(invocation, cancellation.clone());

        // A moment in, the turn is held open and has produced nothing.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(1), events.next())
                .await
                .is_err(),
            "a held turn must not emit a frame"
        );
        cancellation.cancel();
        let ended = tokio::time::timeout(Duration::from_secs(1), events.next())
            .await
            .expect("cancellation must wake the hold")
            .is_none();
        assert!(ended, "a cancelled hold ends its stream without an error frame");
    }

    /// A cut after output is not held and not retried: a retry could repeat a
    /// streamed tool call. The invocation ends with one error that names the
    /// resume, which is what lets Cursor continue from its checkpoint instead
    /// of accepting a half answer as final.
    #[tokio::test]
    async fn a_stream_cut_after_output_ends_with_one_resumable_error() {
        let store = retry_test_store().await;
        let primary = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(CutMidAnswerProvider {
                seen: seen.clone(),
            }),
            store,
        )
        .with_network(crate::provider::NetworkWait::none());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(seen.len(), 1, "no retry after output: {seen:?}");
        assert_eq!(events.len(), 3, "{events:?}");
        assert!(matches!(events[0], Ok(ModelEvent::Start { .. })));
        let Err(Error::Provider(message)) = &events[2] else {
            panic!("the cut must end in a provider error: {events:?}");
        };
        assert!(message.contains("cut mid-answer"), "{message}");
        assert!(message.contains("resumes this turn"), "{message}");
        assert!(message.contains("connection reset"), "{message}");
    }

    /// A provider refusal keeps its old policy untouched: the route cools and
    /// the turn continues on the next row.
    #[tokio::test]
    async fn a_provider_refusal_still_hands_over_while_a_transport_fault_never_does() {
        let store = retry_test_store().await;
        let primary = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "direct-model"))
            .await
            .unwrap();
        let health = Arc::new(crate::provider::RouteHealth::new());
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: vec![primary.model_hash.clone()],
            }),
            store,
            health.clone(),
        )
        .with_network(crate::provider::NetworkWait::none());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen.iter().map(|(model, _)| model.as_str()).collect::<Vec<_>>(),
            vec![primary.model_hash.as_str(), fallback.model_hash.as_str()],
            "a 402 hands over at once"
        );
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
        assert!(
            matches!(
                health.acquire(&primary.model_hash, crate::provider::unix_now_ms()),
                RouteSlot::Cooling(_)
            ),
            "a refusal still cools its route"
        );
    }

    /// A transport failure on the row a hand-over reached must not hop again:
    /// the last route is not spent on an offline network.
    #[tokio::test]
    async fn a_transport_fault_on_the_last_route_does_not_hop_further() {
        let store = retry_test_store().await;
        let primary = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "direct-model"))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(HandoverThenDeadProvider {
                seen: seen.clone(),
                primary: primary.model_hash.clone(),
            }),
            store,
        )
        .with_network(crate::provider::NetworkWait::none());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen.iter().map(|(model, _)| model.clone()).collect::<Vec<_>>(),
            vec![primary.model_hash.clone(), fallback.model_hash.clone()],
            "the refusal hops once; the transport failure on that row does not hop again"
        );
        assert!(matches!(events.last(), Some(Err(_))));
    }

    #[tokio::test]
    async fn cancels_a_pending_provider_before_the_first_event() {
        let seen_call_ids = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(ScriptedProvider {
                seen_call_ids: seen_call_ids.clone(),
                script: RetryScript::Pending,
            }),
            retry_test_store().await,
        );
        let cancellation = CancellationToken::new();
        let mut events = provider.stream(retry_invocation(), cancellation.clone());
        let pending = tokio::time::timeout(Duration::from_millis(50), events.next()).await;
        assert!(pending.is_err(), "provider should be pending before cancellation");
        cancellation.cancel();
        let stopped = tokio::time::timeout(Duration::from_secs(1), events.next())
            .await
            .expect("cancelled stream should wake");
        assert!(stopped.is_none());
        assert_eq!(seen_call_ids.lock().unwrap().len(), 1);
    }

    #[test]
    fn client_gone_guard_cancels_the_active_provider_token() {
        let token = CancellationToken::new();
        {
            let _guard = ClientGoneGuard {
                token: token.clone(),
                readers: Arc::new(std::sync::atomic::AtomicUsize::new(1)),
            };
            assert!(!token.is_cancelled());
        }
        assert!(token.is_cancelled());
    }

    #[tokio::test]
    async fn a_rejected_request_is_not_retried() {
        let (call_ids, events, _) = run_retry_script(retry_test_store().await, RetryScript::Rejected).await;
        assert_eq!(call_ids, vec!["call-1".to_string()]);
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0], Err(_)));
    }

    /// A scripted two-phase provider: the first attempt on a row can fail the
    /// way a dead network does, and what the row answers after the hold is
    /// whatever the script says, exactly like the live F13 calls.
    #[derive(Clone, Copy)]
    enum Phase {
        Transport,
        Refuse(&'static str),
        Serve,
    }

    struct PhasedProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        script: Arc<dyn Fn(&str, &str) -> Phase + Send + Sync>,
    }

    impl Provider for PhasedProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let model = invocation.request.model.model_id.clone();
            self.seen
                .lock()
                .unwrap()
                .push((model.clone(), invocation.call_id.clone()));
            match (self.script)(&invocation.call_id, &model) {
                Phase::Transport => Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(transport_error())
                })),
                Phase::Refuse(message) => Box::pin(futures_util::stream::once(async move {
                    Err::<ModelEvent, Error>(Error::Provider(message.into()))
                })),
                Phase::Serve => Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                    ModelEvent::Done(crate::provider::FinishReason::Stop),
                )])),
            }
        }
    }

    fn served_model(seen: &[(String, String)]) -> Option<String> {
        seen.last().map(|(model, _)| model.clone())
    }

    /// F13: every 402 of the day followed "the network is back; the provider
    /// answered" because the hold re-issued the *original* invocation outside
    /// the policy. The hold now lives on the row the policy selected, so a 402
    /// after it cools that row and the turn hops on.
    #[tokio::test]
    async fn a_402_after_a_network_blip_arms_the_cooldown_and_hops() {
        let store = retry_test_store().await;
        let mut dry = ordered_go("Go 1 (dry)", 0);
        dry.api_key = "key-dry".into();
        let mut held = ordered_go("Go 2 (blips then 402s)", 10);
        held.api_key = "key-held".into();
        let mut spare = ordered_go("Go 3 (serves)", 20);
        spare.api_key = "key-spare".into();
        let dry = store.create_model(&dry).await.unwrap();
        let held = store.create_model(&held).await.unwrap();
        let spare = store.create_model(&spare).await.unwrap();

        let health = Arc::new(crate::provider::RouteHealth::new());
        health.refused(
            &dry.model_hash,
            "OpenAI Chat 402 Payment Required: insufficient balance",
            crate::provider::unix_now_ms(),
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let held_hash = held.model_hash.clone();
        let provider = PreEventRetryProvider::with_health(
            Arc::new(PhasedProvider {
                seen: seen.clone(),
                script: Arc::new(move |call_id: &str, model: &str| {
                    if model != held_hash {
                        return Phase::Serve;
                    }
                    if call_id == "call-1" {
                        Phase::Transport
                    } else {
                        Phase::Refuse(
                            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}",
                        )
                    }
                }),
            }),
            store,
            health.clone(),
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_secs(15),
                crate::provider::Probe::from_fn(|_| async { true }),
            )
            .with_delays(Duration::from_millis(5), Duration::from_millis(10)),
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = dry.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert!(
            seen.iter()
                .any(|(model, call)| model == &held.model_hash && call == "call-1:net-wait-1"),
            "the hold must re-issue the row the policy selected, not the original one: {seen:?}"
        );
        assert!(
            !seen.iter().any(|(model, _)| model == &dry.model_hash),
            "the cooling row is never called: {seen:?}"
        );
        assert!(
            health
                .cooling(&held.model_hash, crate::provider::unix_now_ms())
                .is_some(),
            "a 402 after the hold arms the cooldown: {seen:?}"
        );
        assert_eq!(served_model(&seen).as_deref(), Some(spare.model_hash.as_str()));
        assert!(
            matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
            "the turn continues on a later live row: {events:?}"
        );
    }

    /// A 429 after a blip is waited out on the same row, never hopped into an
    /// exhausted verdict, and the wait honours the provider's hint.
    #[tokio::test]
    async fn a_429_after_a_blip_is_retried_on_the_same_row_after_the_hint() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go 429 after a blip", 0))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(PhasedProvider {
                seen: seen.clone(),
                script: Arc::new(|call_id: &str, _model: &str| {
                    if call_id == "call-1" {
                        Phase::Transport
                    } else if call_id.contains(":net-wait-") {
                        Phase::Refuse(
                            "provider error: OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Rate limit exceeded. Please try again later.\"}}",
                        )
                    } else {
                        Phase::Serve
                    }
                }),
            }),
            store.clone(),
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_secs(15),
                crate::provider::Probe::from_fn(|_| async { true }),
            )
            .with_delays(Duration::from_millis(10), Duration::from_millis(20)),
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let started = tokio::time::Instant::now();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert!(
            matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
            "the turn completes, not a terminal error: {events:?}"
        );
        let rate_call = seen
            .iter()
            .find(|(_, call)| call.contains(":rate-wait-"))
            .expect("the 429 is retried after the bounded backoff");
        assert_eq!(rate_call.1, "call-1:rate-wait-1");
        assert!(
            started.elapsed() >= Duration::from_secs(2),
            "the backoff is a real wait: {:?}",
            started.elapsed()
        );
        assert!(
            !seen.iter().any(|(_, call)| call.contains(":fallback")),
            "a burst is never hopped into an exhausted verdict: {seen:?}"
        );
        assert!(
            seen.iter().all(|(model, _)| model == &primary.model_hash),
            "no other row is tried: {seen:?}"
        );
    }

    /// F16: with one live row, two exact production 429s and then an answer.
    /// The turn must be served by that row; it must never end "no configured
    /// route can serve this request".
    #[tokio::test]
    async fn a_single_live_row_that_rate_limits_twice_still_serves_the_turn() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go 4 (only live row)", 0))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let burst = "provider error: OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"rate_limit_error\",\"message\":\"Rate limit exceeded. Please try again later.\"}}";
        let provider = PreEventRetryProvider::new(
            Arc::new(PhasedProvider {
                seen: seen.clone(),
                script: Arc::new(move |call_id: &str, _model: &str| {
                    match call_id {
                        "call-1" | "call-1:rate-wait-1" => Phase::Refuse(burst),
                        _ => Phase::Serve,
                    }
                }),
            }),
            store,
        )
        .with_network(crate::provider::NetworkWait::none());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen,
            vec![
                (primary.model_hash.clone(), "call-1".to_string()),
                (primary.model_hash.clone(), "call-1:rate-wait-1".to_string()),
                (primary.model_hash.clone(), "call-1:rate-wait-2".to_string()),
            ],
            "the only live row is retried, with no hop"
        );
        assert!(
            matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
            "the turn is served, not ended: {events:?}"
        );
        assert!(
            !events.iter().any(|event| matches!(
                event,
                Err(Error::Provider(message))
                    if message.starts_with("no configured route can serve this request")
            )),
            "never the F16 death: {events:?}"
        );
    }

    /// R2 (contract `hold-or-divert.md` "Decision outcomes", D3): a turn is
    /// served by Go 4; the network drops before any output; when it returns Go
    /// 4 answers 402. The retry must be re-issued on **the row the turn was
    /// on** (never the dry Go 1 it was requested from), the 402 must arm that
    /// row's cooldown, and the turn must continue on the next live row — never
    /// end with the provider's 402.
    ///
    /// Red on ec2447f (the pre-R2 layering): the hold wrapped the policy and
    /// re-issued the ORIGINAL invocation, so the retry landed on Go 1, the 402
    /// escaped the policy, and the turn ended with it (F13).
    /// R2 (contract `hold-or-divert.md` "Decision outcomes", D3): a turn is
    /// being served by Go 4 when the network drops before any output. When it
    /// returns, Go 4 answers 402. The retry must be re-issued on **the row the
    /// turn was on** (never the Go 1 the chat asked for), the 402 must arm that
    /// row's cooldown, and the turn must continue on the next live row — never
    /// end with the provider's 402.
    ///
    /// Red on the pre-R2 layering (`route_attempt_stream` re-issuing the
    /// original invocation): the retry landed on Go 1, the 402 escaped the
    /// policy, and the turn ended with it (F13).
    #[tokio::test]
    async fn a_turn_served_on_go4_that_loses_its_network_then_402s_serves_the_next_row() {
        let store = retry_test_store().await;
        let mut go1 = ordered_go("DeepSeek V4.1 Flash (Go 1, dry)", 0);
        go1.api_key = "key-go1".into();
        let mut go2 = ordered_go("DeepSeek V4.1 Flash (Go 2, next live)", 10);
        go2.api_key = "key-go2".into();
        let mut go4 = ordered_go("DeepSeek V4.1 Flash (Go 4, serving)", 30);
        go4.api_key = "key-go4".into();
        let go1 = store.create_model(&go1).await.unwrap();
        let go2 = store.create_model(&go2).await.unwrap();
        let go4 = store.create_model(&go4).await.unwrap();

        // Go 1 refused earlier and is still cooling, so even the pre-fix
        // "retry the original invocation" path skips it and would land the
        // retry on Go 4 instead of Go 2. The proof below then turns on where
        // the 402 lands, not on which row was asked.
        let health = Arc::new(crate::provider::RouteHealth::new());
        health.refused(
            &go1.model_hash,
            "OpenAI Chat 402 Payment Required: insufficient balance",
            crate::provider::unix_now_ms(),
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let go4_hash = go4.model_hash.clone();
        let provider = PreEventRetryProvider::with_health(
            Arc::new(PhasedProvider {
                seen: seen.clone(),
                script: Arc::new(move |call_id: &str, model: &str| {
                    if model != go4_hash {
                        // Every other chain row would serve if asked. The
                        // proof asserts the retry does not fall back to one.
                        return Phase::Serve;
                    }
                    if call_id == "call-1" {
                        // The wifi drop: no output yet, a pure transport fault.
                        Phase::Transport
                    } else {
                        // The network is back and Go 4 is out of balance.
                        Phase::Refuse(
                            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}",
                        )
                    }
                }),
            }),
            store,
            health.clone(),
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_secs(15),
                crate::provider::Probe::from_fn(|_| async { true }),
            )
            .with_delays(Duration::from_millis(5), Duration::from_millis(10)),
        );
        let mut invocation = retry_invocation();
        // The chat asked for Go 1, which is dry; the policy served the turn on
        // Go 4, and the stream now in flight is Go 4's.
        invocation.request.model.model_id = go4.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        // The retry after the network came back was sent to Go 4, the row the
        // turn was on, not to the row that did not serve it.
        assert!(
            seen.iter()
                .any(|(model, call)| model == &go4.model_hash && call == "call-1:net-wait-1"),
            "the hold must re-issue the row that served the turn: {seen:?}"
        );
        // The provider's 402 after the hold followed the normal policy: the
        // row that answered is cooled ...
        assert!(
            health
                .cooling(&go4.model_hash, crate::provider::unix_now_ms())
                .is_some(),
            "a 402 after the hold arms Go 4's cooldown: {seen:?}"
        );
        // ... and the turn continues on the next live row instead of ending
        // with the provider's 402.
        assert_eq!(
            seen.last().map(|(model, _)| model.as_str()),
            Some(go2.model_hash.as_str()),
            "the turn continues on the next live row: {seen:?}"
        );
        assert!(
            matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
            "the turn is served, not ended with a 402: {events:?}"
        );
        assert!(
            !events.iter().any(|event| matches!(
                event,
                Err(Error::Provider(message)) if message.contains("402")
            )),
            "no provider 402 may reach the client: {events:?}"
        );
    }

    /// D3: the network hold must re-issue the row the turn was on, through the
    /// policy's own attempt builder, and a provider refusal that follows the
    /// blip must reach the policy (cooldown + hop), never be held again.
    ///
    /// Base call on row B (not the row the chat asked for), a transport error,
    /// then a 402 on the retry: the retry's model id must still be B and the
    /// turn must not end with the 402.
    #[tokio::test]
    async fn the_network_retry_stays_on_the_serving_row() {
        let store = retry_test_store().await;
        let mut asked = ordered_go("DeepSeek V4.1 Flash (Go 1, asked)", 0);
        asked.api_key = "key-asked".into();
        let mut serving = ordered_go("DeepSeek V4.1 Flash (Go 2, serving)", 10);
        serving.api_key = "key-serving".into();
        let mut next = ordered_go("DeepSeek V4.1 Flash (Go 3, next)", 20);
        next.api_key = "key-next".into();
        let asked = store.create_model(&asked).await.unwrap();
        let serving = store.create_model(&serving).await.unwrap();
        let next = store.create_model(&next).await.unwrap();

        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        // The asked row refused earlier and is still cooling, so the policy is
        // serving this turn on Go 2 and the hop after the 402 cannot land back
        // on Go 1 (which the chain lists first).
        let health = Arc::new(crate::provider::RouteHealth::new());
        health.refused(
            &asked.model_hash,
            "OpenAI Chat 402 Payment Required: insufficient balance",
            crate::provider::unix_now_ms(),
        );
        let serving_hash = serving.model_hash.clone();
        let provider = PreEventRetryProvider::with_health(
            Arc::new(PhasedProvider {
                seen: seen.clone(),
                script: Arc::new(move |call_id: &str, model: &str| {
                    if model != serving_hash {
                        return Phase::Serve;
                    }
                    match call_id {
                        "call-1" => Phase::Transport,
                        // The network is back and the row the turn was on says
                        // it has no balance: the policy's job, not the hold's.
                        _ => Phase::Refuse(
                            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}",
                        ),
                    }
                }),
            }),
            store,
            health.clone(),
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                Duration::from_secs(15),
                crate::provider::Probe::from_fn(|_| async { true }),
            )
            .with_delays(Duration::from_millis(5), Duration::from_millis(10)),
        );
        let mut invocation = retry_invocation();
        // The policy is serving this turn on Go 2, though the chat asked for
        // Go 1; the stream that just failed is Go 2's.
        invocation.request.model.model_id = serving.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        let retry = seen
            .iter()
            .find(|(_, call)| call.starts_with("call-1:net-wait-"))
            .expect("the hold re-issued the request");
        assert_eq!(
            retry.0, serving.model_hash,
            "the retry stays on the row the turn was on, not the asked row: {seen:?}"
        );
        assert_ne!(retry.0, asked.model_hash, "never back to the asked row: {seen:?}");
        assert!(
            !events.iter().any(|event| matches!(
                event,
                Err(Error::Provider(message)) if message.contains("402")
            )),
            "a 402 after the blip is the policy's, not the turn's end: {events:?}"
        );
        assert!(
            health
                .cooling(&serving.model_hash, crate::provider::unix_now_ms())
                .is_some(),
            "the 402 after the blip armed the serving row's cooldown: {seen:?}"
        );
        assert_eq!(
            seen.last().map(|(model, _)| model.as_str()),
            Some(next.model_hash.as_str()),
            "the 402 cooled the row and the turn hopped with no earlier 402: {seen:?}"
        );
        assert!(
            matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
            "the turn is served, not ended with the 402: {events:?}"
        );
    }

    /// D4: an owner-visible failure list names display labels and absolute
    /// local resets, and never prints a 16-hex row id or the word "(live)".
    #[test]
    fn a_failure_list_names_labels_and_never_says_live() {
        let health = crate::provider::RouteHealth::new();
        let now = 1_000_000u64;
        health.cool_until(
            "2d8a5bfb585a2eb4",
            crate::provider::CooldownClass::Balance,
            now + 30 * 60_000,
            "insufficient balance",
        );
        let chain = vec![
            "2d8a5bfb585a2eb4".to_string(),
            "12429f83f6a48379".to_string(),
        ];
        let labels = std::collections::BTreeMap::from([
            (
                "2d8a5bfb585a2eb4".to_string(),
                "DeepSeek V4.1 Flash (Go 1)".to_string(),
            ),
            (
                "12429f83f6a48379".to_string(),
                "DeepSeek V4.1 Flash (Go 2)".to_string(),
            ),
        ]);
        let Error::Provider(message) =
            crate::provider::format_route_failure(&chain, &health, &labels, now)
        else {
            panic!("a failure list is a provider error");
        };
        assert!(!message.contains("(live)"), "{message}");
        assert!(!message.contains("2d8a5bfb585a2eb4"), "{message}");
        assert!(!message.contains("12429f83f6a48379"), "{message}");
        // No 16-hex token anywhere: the labels above are the only names.
        let hex16 = |token: &&str| {
            token.len() == 16 && token.chars().all(|c| c.is_ascii_hexdigit())
        };
        assert!(
            !message.split(|c: char| !c.is_ascii_alphanumeric()).any(|token| hex16(&token)),
            "a 16-hex row id leaked: {message}"
        );
        assert!(message.contains("DeepSeek V4.1 Flash (Go 1) cooling until "), "{message}");
        assert!(message.contains(&crate::provider::absolute_local(now + 30 * 60_000)), "{message}");
    }

    /// Stop must reach a turn that is sleeping off a 429 as promptly as one
    /// that is streaming, and it must not spend another provider call.
    #[tokio::test]
    async fn a_client_stop_during_the_rate_wait_cancels_with_no_extra_call() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go stop during rate wait", 0))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(PhasedProvider {
                seen: seen.clone(),
                script: Arc::new(|_call_id: &str, _model: &str| {
                    // A long hint keeps the turn in its wait, so the cancel
                    // below deterministically lands inside it even under a
                    // loaded test runner.
                    Phase::Refuse("OpenAI Chat 429 Too Many Requests: slow down, retry after 5s")
                }),
            }),
            store,
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();
        let cancellation = CancellationToken::new();
        let mut events = provider.stream(invocation, cancellation.clone());

        // The 429 has been received and the turn is sleeping off its wait.
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(1), events.next())
                .await
                .is_err(),
            "a turn waiting out a 429 emits no frame"
        );
        cancellation.cancel();
        // Whatever the stream produces next (an end, or a frame already in
        // flight), Stop must have spent no second provider call.
        let _ = tokio::time::timeout(Duration::from_secs(2), events.next()).await;
        assert_eq!(
            seen.lock().unwrap().len(),
            1,
            "Stop spends no second provider call"
        );
    }

    /// A file database: a pooled `sqlite::memory:` store gives each connection
    /// its own empty schema, so model rows written by one are invisible to the
    /// next.
    async fn retry_test_store() -> Store {
        let directory = tempfile::tempdir().expect("temp dir").keep();
        Store::connect(&format!("sqlite://{}", directory.join("test.db").display()))
            .await
            .expect("test store")
    }

    fn fallback_model_input(display_name: &str, model_id: &str) -> crate::model::ModelConfigInput {
        // A real Go URL: the chain is derived from the rows now (§178), and a
        // placeholder host would classify as neither a Go account nor Direct.
        let mut input = fallback_model_input_at("https://opencode.ai/inference/go/openai/v1", display_name, model_id);
        input.sort_order = 0;
        input
    }

    fn fallback_model_input_at(
        base_url: &str,
        display_name: &str,
        model_id: &str,
    ) -> crate::model::ModelConfigInput {
        crate::model::ModelConfigInput {
            sort_order: 0,
            display_name: display_name.into(),
            group_name: None,
            hidden: true,
            model_type: ModelType::OpenAi,
            base_url: base_url.into(),
            use_full_url: false,
            api_key: "test-key".into(),
            tooltip_data: display_name.into(),
            model_id: model_id.into(),
            reasoning_effort: None,
            openai_endpoint: crate::model::OPENAI_CHAT_ENDPOINT.into(),
            openai_extra_params_enabled: false,
            openai_extra_params: serde_json::json!({}),
            custom_headers_enabled: false,
            custom_headers: serde_json::json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: serde_json::json!({}),
            context_window_tokens: None,
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: None,
            thinking_budget_tokens: None,
        }
    }

    /// Refuses the listed model rows the way OpenCode Go refuses an exhausted
    /// account and answers every other row, recording which row each attempt
    /// used.
    struct FallbackScriptedProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        refuse: Vec<String>,
    }

    impl Provider for FallbackScriptedProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let model = invocation.request.model.model_id.clone();
            self.seen
                .lock()
                .unwrap()
                .push((model.clone(), invocation.call_id.clone()));
            if self.refuse.iter().any(|refused| *refused == model) {
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(Error::Provider(
                        "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}"
                            .into(),
                    ))
                }))
            } else {
                Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                    ModelEvent::Done(crate::provider::FinishReason::Stop),
                )]))
            }
        }
    }

    async fn run_quota_script(
        store: Store,
        invocation: ModelInvocation,
        refuse: Vec<String>,
    ) -> (Vec<(String, String)>, Vec<Result<ModelEvent>>) {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse,
            }),
            store,
        );
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();
        (seen, events)
    }

    #[tokio::test]
    async fn a_quota_refusal_before_the_first_event_continues_on_the_fallback_row() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct row", "direct-model"))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                primary.model_hash.clone(),
                fallback.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let (seen, events) = run_quota_script(
            store,
            invocation,
            vec![primary.model_hash.clone()],
        )
        .await;

        assert_eq!(
            seen,
            vec![
                (primary.model_hash.clone(), "call-1".to_string()),
                (fallback.model_hash.clone(), "call-1:fallback".to_string()),
            ],
            "the turn must continue on the fallback row under its own call id"
        );
        assert_eq!(events.len(), 1);
        assert!(matches!(
            events[0],
            Ok(ModelEvent::Done(crate::provider::FinishReason::Stop))
        ));
    }

    #[tokio::test]
    async fn a_host_entry_keeps_the_fallback_after_the_row_is_renamed() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct row", "direct-model"))
            .await
            .unwrap();
        // A row's hash covers its display name, so a rename changes the hash.
        // The host entry is what keeps the mapping alive across one.
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                "example.com".to_string(),
                fallback.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let (seen, events) = run_quota_script(
            store,
            invocation,
            vec![primary.model_hash.clone()],
        )
        .await;

        assert_eq!(seen, vec![
            (primary.model_hash.clone(), "call-1".to_string()),
            (fallback.model_hash.clone(), "call-1:fallback".to_string()),
        ]);
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
    }

    #[tokio::test]
    async fn a_row_without_a_configured_fallback_reports_the_refusal() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let (seen, events) = run_quota_script(
            store,
            invocation,
            vec![primary.model_hash.clone()],
        )
        .await;

        assert_eq!(seen.len(), 1);
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0], Err(_)));
    }

    #[tokio::test]
    async fn a_fallback_that_also_refuses_is_not_followed_by_a_third_attempt() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct row", "direct-model"))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([
                (primary.model_hash.clone(), fallback.model_hash.clone()),
                (fallback.model_hash.clone(), primary.model_hash.clone()),
            ]))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let (seen, events) = run_quota_script(
            store,
            invocation,
            vec![primary.model_hash.clone(), fallback.model_hash.clone()],
        )
        .await;

        assert_eq!(
            seen,
            vec![
                (primary.model_hash.clone(), "call-1".to_string()),
                (fallback.model_hash.clone(), "call-1:fallback".to_string()),
            ],
            "a refusing fallback must not loop back to a row this turn already used"
        );
        assert!(matches!(events[0], Err(_)));
    }

    #[test]
    fn quota_refusals_are_recognised_and_other_failures_are_not() {
        let is_quota_refusal = |error: &Error| {
            matches!(
                crate::provider::classify_failure(error, None, None, "row").kind,
                crate::provider::FailureKind::Balance | crate::provider::FailureKind::Quota
            )
        };
        for message in [
            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}",
            "OpenAI Chat 429 Too Many Requests: {\"error\":{\"type\":\"GoUsageLimitError\"},\"message\":\"usage limit reached (5-hour, resets in 48m)\"}",
            "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"insufficient_quota\"}}",
            "provider refused: credits exhausted, no credits remaining",
            "billing_hard_limit_reached",
        ] {
            assert!(
                is_quota_refusal(&Error::Provider(message.into())),
                "must fall back: {message}"
            );
        }
        for message in [
            // F15: a bare 429 is a short rate limit on this row, not exhaustion.
            "OpenAI Chat 429 Too Many Requests: slow down",
            "OpenAI Chat 500 Internal Server Error: upstream broke",
            "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"context length\"}}",
            "provider stream transport failed while reading the response body: connection reset",
            "OpenAI Chat 401 Unauthorized: bad key",
        ] {
            assert!(
                !is_quota_refusal(&Error::Provider(message.into())),
                "must not be treated as exhaustion: {message}"
            );
        }
        // A status-looking number inside a body is not a status code.
        assert!(!is_quota_refusal(&Error::Provider(
            "OpenAI Chat 500 Internal Server Error: upstream returned 402".into()
        )));
        // A transport failure is never a quota refusal: it gets its retries.
        assert!(!is_quota_refusal(&transport_error()));
        assert!(!is_quota_refusal(&Error::Protocol("bad frame".into())));
    }

    /// The primary route never returns a response; the fallback does.
    struct DeadPrimaryScriptedProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        primary: String,
    }

    impl Provider for DeadPrimaryScriptedProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let model = invocation.request.model.model_id.clone();
            self.seen
                .lock()
                .unwrap()
                .push((model.clone(), invocation.call_id.clone()));
            if model == self.primary {
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(transport_error())
                }))
            } else {
                Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                    ModelEvent::Done(crate::provider::FinishReason::Stop),
                )]))
            }
        }
    }

    /// A route that cannot be reached keeps its retries on the same request;
    /// the fallback is never asked while the network is down.
    #[tokio::test]
    async fn a_route_that_cannot_be_reached_never_hands_over() {
        let store = retry_test_store().await;
        let primary = store.create_model(&ordered_go("Go row", 0)).await.unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct row", "direct-model"))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                primary.model_hash.clone(),
                fallback.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(DeadPrimaryScriptedProvider {
                seen: seen.clone(),
                primary: primary.model_hash.clone(),
            }),
            store,
        )
        .with_network(
            crate::provider::NetworkWait::driven(
                // Shorter than the 5 s bound below: a wait that outlives its own
                // test proves nothing about being bounded, and hangs the suite.
                Duration::from_secs(1),
                crate::provider::Probe::from_fn(|_| async { false }),
            )
            .with_delays(Duration::from_millis(5), Duration::from_millis(20)),
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = tokio::time::timeout(
            Duration::from_secs(5),
            provider
                .stream(invocation, CancellationToken::new())
                .collect::<Vec<_>>(),
        )
        .await
        .expect("the wait is bounded");
        let seen = seen.lock().unwrap().clone();

        assert!(
            seen.iter().all(|(model, _)| *model == primary.model_hash),
            "the fallback is offline too, so it is never asked: {seen:?}"
        );
        // One outcome, and never the fallback's answer: only the picked route is
        // asked. The shape of that outcome belongs to
        // `a_network_that_never_returns_ends_with_one_clear_error`.
        assert_eq!(events.len(), 1, "one outcome, not a chain: {seen:?}");
    }

    /// Three Go rows and the direct route, each refusing in turn: the turn
    /// must walk the whole derived chain in one invocation, every Go account
    /// before Direct, with no hand-wired mapping.
    #[tokio::test]
    async fn an_exhausted_route_walks_the_whole_chain_in_one_invocation() {
        let store = retry_test_store().await;
        let mut go1 = ordered_go("Go 1", 0);
        go1.api_key = "key-go-1".into();
        let mut go2 = ordered_go("Go 2", 100);
        go2.api_key = "key-go-2".into();
        let mut go3 = ordered_go("Go 3", 50);
        go3.api_key = "key-go-3".into();
        let first = store.create_model(&go1).await.unwrap();
        let second = store.create_model(&go2).await.unwrap();
        let third = store.create_model(&go3).await.unwrap();
        let direct = store
            .create_model(&fallback_model_input_at(
                "https://api.deepseek.com",
                "Direct row",
                "direct-model",
            ))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = first.model_hash.clone();

        let (seen, events) = run_quota_script(
            store,
            invocation,
            vec![
                first.model_hash.clone(),
                second.model_hash.clone(),
                third.model_hash.clone(),
            ],
        )
        .await;

        assert_eq!(
            seen,
            vec![
                (first.model_hash.clone(), "call-1".to_string()),
                (third.model_hash.clone(), "call-1:fallback".to_string()),
                (second.model_hash.clone(), "call-1:fallback-2".to_string()),
                (direct.model_hash.clone(), "call-1:fallback-3".to_string()),
            ],
            "each hop is its own row and its own call id, Go rows before Direct"
        );
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
    }

    /// The owner, 2026-11-18 12:07: "if you already know the limits are
    /// exhausted and you know when it'll be back, why would you keep retrying
    /// Go 1?" A cooling row must cost *zero* provider calls: not one refusal
    /// at the start of the turn, and not a second one after the turn has
    /// already walked past it to the row that serves.
    ///
    /// This is the shape that used to re-ask a row: the turn begins on Go 1
    /// (cooling, skipped), lands on Go 3, Go 3 refuses, and the old hand-over
    /// look-up restarted at the head of the chain, re-tried Go 1, and re-tried
    /// Go 3 - three wasted refusals where one was unavoidable.
    #[tokio::test]
    async fn a_cooling_row_costs_no_provider_call_even_after_the_row_that_serves_refuses() {
        let store = retry_test_store().await;
        let mut dry = ordered_go("Go 1 (dry)", 0);
        dry.api_key = "key-dry".into();
        let mut weekly = ordered_go("Go 3 (refuses)", 50);
        weekly.api_key = "key-weekly".into();
        let mut spare = ordered_go("Go 2 (serves)", 100);
        spare.api_key = "key-spare".into();
        let dry = store.create_model(&dry).await.unwrap();
        let weekly = store.create_model(&weekly).await.unwrap();
        let spare = store.create_model(&spare).await.unwrap();

        // Go 1 is remembered as dry from an earlier turn, as the on-disk
        // cooldown table does after a restart.
        let health = Arc::new(crate::provider::RouteHealth::new());
        health.refused(
            &dry.model_hash,
            "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}",
            crate::provider::unix_now_ms(),
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: vec![weekly.model_hash.clone()],
            }),
            store,
            health,
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = dry.model_hash.clone();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen,
            vec![
                (weekly.model_hash.clone(), "call-1".to_string()),
                (spare.model_hash.clone(), "call-1:fallback".to_string()),
            ],
            "the dry row is never called, and the row that refused is not called again"
        );
        assert!(
            matches!(events[0], Ok(ModelEvent::Done(_))),
            "the turn completes on the row that serves"
        );
    }

    /// A retry after a hand-over belongs to the route now serving the turn; it
    /// must not quietly go back to the row that already refused.
    struct HandoverThenDeadProvider {        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        primary: String,
    }

    impl Provider for HandoverThenDeadProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let model = invocation.request.model.model_id.clone();
            self.seen
                .lock()
                .unwrap()
                .push((model.clone(), invocation.call_id.clone()));
            if model == self.primary {
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(Error::Provider(
                        "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}"
                            .into(),
                    ))
                }))
            } else {
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(transport_error())
                }))
            }
        }
    }

    /// A transport failure on the row a hand-over reached ends the turn there
    /// with the transport fault: the fallback is the last route, and an offline
    /// network must not spend it on a hop.
    #[tokio::test]
    async fn a_transport_fault_after_a_hand_over_does_not_return_to_the_refusal() {
        let store = retry_test_store().await;
        let primary = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let fallback = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct row", "direct-model"))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                primary.model_hash.clone(),
                fallback.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(HandoverThenDeadProvider {
                seen: seen.clone(),
                primary: primary.model_hash.clone(),
            }),
            store,
        )
        .with_network(crate::provider::NetworkWait::none());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = primary.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen.iter().map(|(model, _)| model.clone()).collect::<Vec<_>>(),
            vec![primary.model_hash.clone(), fallback.model_hash.clone()],
            "the refusal hops once; the transport failure on the new row ends the turn instead of hopping"
        );
        assert_eq!(seen[1].1, "call-1:fallback");
        assert!(matches!(events.last(), Some(Err(_))));
    }

    /// Refuses the first row the way an exhausted Go account does and the
    /// second the way a Go org whose privacy region is still Europe refuses
    /// every model: a hard 400 that no retry of that row can fix.
    struct RegionBlockedScriptedProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        dry: String,
        region_blocked: String,
    }

    impl Provider for RegionBlockedScriptedProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let model = invocation.request.model.model_id.clone();
            self.seen
                .lock()
                .unwrap()
                .push((model.clone(), invocation.call_id.clone()));
            let refusal = if model == self.dry {
                Some(Error::Provider(
                    "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}"
                        .into(),
                ))
            } else if model == self.region_blocked {
                Some(Error::Provider(
                    "OpenAI Chat 400 Bad Request: {\"error\":{\"type\":\"invalid_request_error\",\"message\":\"This OpenCode Go model is hosted outside Europe and the United States. Select Global\"}}"
                        .into(),
                ))
            } else {
                None
            };
            match refusal {
                Some(refusal) => Box::pin(futures_util::stream::once(async move {
                    Err::<ModelEvent, Error>(refusal)
                })),
                None => Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                    ModelEvent::Done(crate::provider::FinishReason::Stop),
                )])),
            }
        }
    }

    #[tokio::test]
    async fn a_fallback_blocked_by_its_region_still_reaches_the_last_route() {
        let store = retry_test_store().await;
        let dry = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let blocked = store
            .create_model(&ordered_go("Go row 2", 10))
            .await
            .unwrap();
        let direct = store
            .create_model(&fallback_model_input_at(
                "https://api.deepseek.com",
                "Direct row",
                "direct-model",
            ))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(RegionBlockedScriptedProvider {
                seen: seen.clone(),
                dry: dry.model_hash.clone(),
                region_blocked: blocked.model_hash.clone(),
            }),
            store,
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = dry.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen.last().map(|(model, _)| model.clone()),
            Some(direct.model_hash.clone()),
            "a route that refuses for its own configuration must not strand the turn"
        );
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
    }

    /// The owner, 2026-11-18: "the 1st account usage is finished for the month
    /// but the 2nd account is fine. Why aren't the subagents using the 2nd
    /// account now? Once usage limit is hit, the accounts is supposed to switch
    /// spots."
    ///
    /// The cooldown lived only in this process and nowhere else: every new turn
    /// addressed the same exhausted row again, spent a 402 on it, and only then
    /// walked the chain. Measured in the live engine on 2026-11-18: 13,149
    /// `402 Insufficient balance` calls on the first row against 12,664 answers
    /// on the second, roughly one wasted round trip per call, and nothing was
    /// written down, so a restart began on the dry row again. The refusal must
    /// be remembered on disk and the next turn issued on the row that serves.
    #[tokio::test]
    async fn a_refused_route_is_remembered_and_the_next_turn_starts_on_the_row_that_serves() {
        let store = retry_test_store().await;
        let dry = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let live = store
            .create_model(&ordered_go("Go row 2", 10))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                dry.model_hash.clone(),
                live.model_hash.clone(),
            )]))
            .await
            .unwrap();

        let mut first = retry_invocation();
        first.request.model.model_id = dry.model_hash.clone();
        let (seen_first, _) =
            run_quota_script(store.clone(), first, vec![dry.model_hash.clone()]).await;
        assert_eq!(
            seen_first,
            vec![
                (dry.model_hash.clone(), "call-1".to_string()),
                (live.model_hash.clone(), "call-1:fallback".to_string()),
            ],
            "the first turn spends one 402, then serves on the second account"
        );

        // The engine's in-process table is empty here on purpose: the next turn
        // is a new process reading only what was persisted.
        let mut second = retry_invocation();
        second.request.model.model_id = dry.model_hash.clone();
        let (seen_second, events) =
            run_quota_script(store, second, vec![dry.model_hash.clone()]).await;
        assert_eq!(
            seen_second,
            vec![(live.model_hash.clone(), "call-1".to_string())],
            "the next turn is issued on the account that has room, with no 402"
        );
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
    }

    /// Two turns over one provider: the first walks the chain because both Go
    /// accounts are dry, the second must skip the dry rows and go straight to
    /// the live one.
    async fn run_two_turns_with_shared_health(
        store: Store,
        rows: &[String],
        health: Arc<crate::provider::RouteHealth>,
        refuse: Vec<String>,
    ) -> Vec<Vec<(String, String)>> {
        let mut turns = Vec::new();
        for turn in 0..2 {
            let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
            let provider = PreEventRetryProvider::with_health(
                Arc::new(FallbackScriptedProvider {
                    seen: seen.clone(),
                    refuse: refuse.clone(),
                }),
                store.clone(),
                health.clone(),
            )
            // A turn that ends with the whole chain cooling now holds for the
            // reset before it names it (D2); this helper measures the chain
            // walk, so the hold ends at once. The hold itself is proved by
            // `a_capped_hold_ends_with_the_named_reason_and_no_call`.
            .with_hold_timing(HoldTiming {
                cap: Duration::from_millis(1),
                recheck: Duration::from_millis(1),
            });
            let mut invocation = retry_invocation();
            invocation.call_id = format!("call-{turn}");
            invocation.request.model.model_id = rows[0].clone();
            let _ = provider
                .stream(invocation, CancellationToken::new())
                .collect::<Vec<_>>()
                .await;
            turns.push(seen.lock().unwrap().clone());
        }
        turns
    }

    /// Measured 2026-11-18: the first Go account answered 402 "Insufficient
    /// balance" on every call, 847 times in the 07:00 hour, once per turn and
    /// always immediately before the hand-over. Once a route has said that,
    /// the next turn must not ask it again.
    #[tokio::test]
    async fn a_refused_route_is_skipped_on_the_next_turn() {
        let store = retry_test_store().await;
        let dry = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let live = store
            .create_model(&ordered_go("Go row 2", 10))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                dry.model_hash.clone(),
                live.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let rows = vec![dry.model_hash.clone(), live.model_hash.clone()];
        let turns = run_two_turns_with_shared_health(
            store,
            &rows,
            Arc::new(crate::provider::RouteHealth::new()),
            vec![dry.model_hash.clone()],
        )
        .await;

        assert_eq!(
            turns[0],
            vec![
                (dry.model_hash.clone(), "call-0".to_string()),
                (live.model_hash.clone(), "call-0:fallback".to_string()),
            ],
            "the first turn proves the dry route is dry"
        );
        assert_eq!(
            turns[1],
            vec![(live.model_hash.clone(), "call-1".to_string())],
            "the second turn goes straight to the live row instead of spending a refusal"
        );
    }

    /// The owner's draft: "Add a cooldown so a recently-refused account gets
    /// skipped for a while instead of retried on every call."
    ///
    /// 2026-12-11: the skip must not become a freeze. A row whose only block is
    /// the meter is probed ONCE before the turn ends, because a cached reading
    /// is not the provider's answer (a key reading "monthly 100%" answered 200
    /// while this turn ended "no configured route"). Once that probe also
    /// refuses, the turn is held for the reset and ends with the one named
    /// message that carries display labels and absolute local resets.
    #[tokio::test]
    async fn the_whole_chain_cooling_probes_one_row_then_fails_fast_with_one_message() {
        let store = retry_test_store().await;
        let dry = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let live = store
            .create_model(&ordered_go("Go row 2", 10))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                dry.model_hash.clone(),
                live.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let rows = vec![dry.model_hash.clone(), live.model_hash.clone()];
        let health = Arc::new(crate::provider::RouteHealth::new());
        let turns = run_two_turns_with_shared_health(
            store.clone(),
            &rows,
            health.clone(),
            vec![dry.model_hash.clone(), live.model_hash.clone()],
        )
        .await;

        // Turn one walks both rows and fails on the second refusal.
        assert_eq!(
            turns[0].iter().map(|(model, _)| model.as_str()).collect::<Vec<_>>(),
            vec![dry.model_hash.as_str(), live.model_hash.as_str()]
        );

        // Turn two calls no provider at all: both rows are cooling ...
        assert!(turns[1].is_empty(), "a cooling chain must not be called: {turns:?}");
        // ... and the turn is held for the reset (bounded), not ended at once.
        // D2: a turn may only end with the named reason after the hold's cap,
        // so this proof makes the cap millisecond-scale through the seam.
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: vec![dry.model_hash.clone(), live.model_hash.clone(), live.model_hash.clone(), live.model_hash.clone()],
            }),
            store,
            health,
        )
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming {
            cap: Duration::from_millis(80),
            recheck: Duration::from_millis(10),
        });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = dry.model_hash.clone();
        let started = tokio::time::Instant::now();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        assert!(
            started.elapsed() >= Duration::from_millis(60),
            "the turn is held to its cap before it ends: {:?}",
            started.elapsed()
        );
        assert!(
            seen.lock().unwrap().is_empty(),
            "not one cooling row is called: {:?}",
            seen.lock().unwrap()
        );
        assert_eq!(events.len(), 1);
        let Err(Error::Provider(message)) = &events[0] else {
            panic!("expected one provider error: {events:?}");
        };
        assert!(
            message.contains("no configured route can serve this request"),
            "{message}"
        );
        // D4: display labels and absolute local resets; never a row hash and
        // never the word "(live)".
        assert!(!message.contains(&dry.model_hash), "{message}");
        assert!(!message.contains(&live.model_hash), "{message}");
        assert!(!message.contains("(live)"), "{message}");
        assert!(message.contains("Go row cooling until "), "{message}");
        assert!(message.contains("Go row 2 cooling until "), "{message}");
        assert!(message.contains("local ("), "{message}");
    }

    /// A route that comes back is probed once and, when it answers, serves
    /// turns again: a cooldown must never park a working route for good.
    #[tokio::test]
    async fn a_route_with_an_expired_cooldown_is_probed_and_comes_back() {
        let store = retry_test_store().await;
        let row = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let health = Arc::new(crate::provider::RouteHealth::new());
        let now = crate::provider::unix_now_ms();
        health.refused(
            &row.model_hash,
            "OpenAI Chat 402 Payment Required: insufficient balance",
            now,
        );

        // Inside the cooldown the provider is not called.
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: Vec::new(),
            }),
            store.clone(),
            health.clone(),
        )
        .with_hold_timing(HoldTiming {
            cap: Duration::from_millis(200),
            recheck: Duration::from_millis(20),
        });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = row.model_hash.clone();
        provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        assert!(seen.lock().unwrap().is_empty(), "a cooling route is not called");

        // Past the cooldown, the next turn probes it, it answers, and the
        // cooldown is cleared.
        health.refused(
            &row.model_hash,
            "OpenAI Chat 402 Payment Required: insufficient balance",
            now.saturating_sub(31 * 60_000),
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: Vec::new(),
            }),
            store,
            health.clone(),
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = row.model_hash.clone();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        assert_eq!(seen.lock().unwrap().len(), 1, "the probe is made");
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
        assert_eq!(
            health.cooling(&row.model_hash, crate::provider::unix_now_ms()),
            None,
            "a served probe clears the cooldown"
        );
    }

    /// Owner, 2026-11-18: "The priority order should be this: OpenCode Go Key
    /// -> Direct DeepSeek API key. So if there's another OpenCode Go Key, it
    /// has higher priority over the direct deepseek api." The old chain was
    /// hand-wired in `model_fallbacks` (Go 2's next hop was the host entry
    /// `opencode.ai` -> Direct), so a third Go row could never be reached.
    #[tokio::test]
    async fn the_chain_puts_every_go_row_before_direct_with_no_settings() {
        let store = retry_test_store().await;
        let go1 = store
            .create_model(&ordered_go("Go 1", 0))
            .await
            .unwrap();
        let go2 = store
            .create_model(&ordered_go("Go 2", 100))
            .await
            .unwrap();
        let go3 = store
            .create_model(&ordered_go("Go 3", 50))
            .await
            .unwrap();
        let direct = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "deepseek-flash"))
            .await
            .unwrap();
        // The live settings today point the Go host entry at Direct. It must
        // not be able to jump Go2/Go3.
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                "opencode.ai".to_string(),
                direct.model_hash.clone(),
            )]))
            .await
            .unwrap();

        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        let meters = crate::provider::Meters::new();
        let chain = resolve_chain(&store, &invocation, None, &meters, 0).await.unwrap();

        assert_eq!(
            chain,
            vec![
                go1.model_hash.clone(),
                go3.model_hash.clone(),
                go2.model_hash.clone(),
                direct.model_hash.clone(),
            ],
            "the picked row, then every other Go row by sort order, then Direct"
        );
    }

    /// A Go row added to the store joins the chain with no settings edit: the
    /// chain is derived from the rows, not from `model_fallbacks`.
    ///
    /// Owner 2026-12-08: "they shouldnt exist bro, we have automatic routing
    /// between accounts ... i dont want that shit". The picker therefore shows
    /// ONE row per model and every other saved account is a hidden carrier. This
    /// pins the fact that makes that safe: a hidden row is NOT filtered out of
    /// the failover chain, and a hidden row can still be resolved by hash. If a
    /// future change made `resolve_chain` or `store.model` read
    /// `visible_models()`, hiding the carriers would silently stop failover —
    /// which is exactly the failure this test exists to prevent.
    #[tokio::test]
    async fn hidden_carrier_rows_still_serve_and_still_fail_over() {
        let store = retry_test_store().await;
        // The visible row, then three hidden carriers of the same model, each
        // on its own key, sorted below every visible row.
        let mut primary = ordered_go("DeepSeek V4.1 Flash 1017", 0);
        primary.hidden = false;
        let visible = store.create_model(&primary).await.unwrap();
        let mut carrier2 = ordered_go("DeepSeek V4.1 Flash 1017", 1001);
        carrier2.hidden = true;
        carrier2.api_key = "carrier-2".into();
        let carrier2 = store.create_model(&carrier2).await.unwrap();
        let mut carrier3 = ordered_go("DeepSeek V4.1 Flash 1017", 1002);
        carrier3.hidden = true;
        carrier3.api_key = "carrier-3".into();
        let carrier3 = store.create_model(&carrier3).await.unwrap();

        // The picker shows one row for the model.
        let visible_rows = store.visible_models().await.unwrap();
        assert_eq!(
            visible_rows
                .iter()
                .filter(|row| row.model_id == "deepseek-v4.1-flash")
                .count(),
            1,
            "the owner's exact complaint: one picker entry, not one per account"
        );

        // The chain from the visible row reaches both hidden carriers.
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = visible.model_hash.clone();
        let chain = resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0)
            .await
            .unwrap();
        for carrier in [&carrier2, &carrier3] {
            assert!(
                chain.contains(&carrier.model_hash),
                "hidden carrier {} is missing from the failover chain: {chain:?}",
                carrier.model_hash
            );
        }
        assert_eq!(chain[0], visible.model_hash, "the picked row stays first");

        // A chat that already names a hidden carrier keeps resolving it.
        assert!(
            store.model(&carrier2.model_hash).await.unwrap().is_some(),
            "a hidden row must stay resolvable by hash for a chat that names it"
        );

        // A RETIRED row (its key was blanked when the account was removed) is
        // still resolvable, but must never take a hop in the chain. The API
        // refuses an empty key, which is why the bridge blanks it in SQL, so
        // this writes the row and then retires it the same way.
        let mut retiring = ordered_go("DeepSeek V4.1 Flash 1017", 1003);
        retiring.hidden = true;
        retiring.api_key = "retired-carrier".into();
        let retired = store.create_model(&retiring).await.unwrap();
        store.retire_model_key(&retired.model_hash).await.unwrap();
        invocation.request.model.model_id = visible.model_hash.clone();
        let chain = resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0)
            .await
            .unwrap();
        assert!(
            !chain.contains(&retired.model_hash),
            "a row with no key must not spend a fallback slot: {chain:?}"
        );
        assert!(
            store.model(&retired.model_hash).await.unwrap().is_some(),
            "the retired row stays resolvable so an open chat naming it does not lose its row"
        );
    }

    #[tokio::test]
    async fn a_new_go_row_joins_the_chain_without_a_settings_change() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        let direct = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "deepseek-flash"))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        assert_eq!(
            resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0).await.unwrap(),
            vec![go1.model_hash.clone(), direct.model_hash.clone()]
        );

        let added = store
            .create_model(&ordered_go("Go 2", 100))
            .await
            .unwrap();
        assert_eq!(
            resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0).await.unwrap(),
            vec![
                go1.model_hash.clone(),
                added.model_hash.clone(),
                direct.model_hash.clone(),
            ],
            "a newly added Go account is tried before Direct"
        );
    }

    /// A different Go model is a different family: only Go rows serving the
    /// same model id are tried for this turn.
    #[tokio::test]
    async fn only_go_rows_for_the_same_model_are_in_the_chain() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("Go 1", 0)).await.unwrap();
        store
            .create_model(&fallback_model_input_at(
                "https://opencode.ai/inference/go/openai/v1",
                "Go other model",
                "some-other-model",
            ))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        assert_eq!(
            resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0).await.unwrap(),
            vec![go1.model_hash.clone()]
        );
    }

    /// Measured 2026-11-20 11:20-11:49Z: Opus 5.5's chain was [Opus, DeepSeek
    /// Direct]. Anthropic rate-limited Opus for about a minute, the hold waited
    /// for Direct's 60 s balance re-poll instead of Opus's reset, and 29 turns
    /// ended "no configured route". A Claude row's chain is that row alone.
    #[tokio::test]
    async fn a_claude_row_never_falls_back_to_deepseek_direct() {
        let store = retry_test_store().await;
        let opus = store
            .create_model(&fallback_model_input_at("http://127.0.0.1:8771", "Opus 5.5", "claude-opus-5-5"))
            .await
            .unwrap();
        store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "deepseek-flash"))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = opus.model_hash.clone();
        assert_eq!(
            resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0).await.unwrap(),
            vec![opus.model_hash.clone()],
            "a Claude model's chain must not contain DeepSeek Direct"
        );
    }

    /// The abliterated DeepSeek on Oathbreaker is a different model from the
    /// stock DeepSeek behind Direct: the owner picks it by name precisely so
    /// that a chat knows which one answered. Its id contains "deepseek", which
    /// once made it borrow Direct as a fallback; a refusal there would be
    /// answered by the censored model under the abliterated row's name.
    #[tokio::test]
    async fn an_abliterated_row_never_falls_back_to_deepseek_direct() {
        let store = retry_test_store().await;
        let abliterated = store
            .create_model(&fallback_model_input_at(
                "https://oathbreaker.ai/v1",
                "DeepSeek V4.1 Flash 1214 Abliterated",
                "oathbreaker-deepseek-v4.1-flash-1214",
            ))
            .await
            .unwrap();
        store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct", "deepseek-flash"))
            .await
            .unwrap();
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = abliterated.model_hash.clone();
        assert_eq!(
            resolve_chain(&store, &invocation, None, &crate::provider::Meters::new(), 0).await.unwrap(),
            vec![abliterated.model_hash.clone()],
            "an abliterated model's chain must not contain stock DeepSeek Direct"
        );
    }

    fn ordered_go(display_name: &str, sort_order: i64) -> crate::model::ModelConfigInput {
        let mut input = fallback_model_input(display_name, "deepseek-v4.1-flash");
        input.sort_order = sort_order;
        input
    }

    #[test]
    fn the_fail_fast_error_is_not_retried_eight_times() {
        assert!(is_rejected_request(
            "no configured route can serve this request: row-a (balance, back in 30m); row-b (quota, back in 48m)"
        ));
    }

    /// Measured 2026-11-18 11:45: a Go row answered 400 ("[InvalidParameter]
    /// ... trace_id", `"type":"server_error"`) and the turn ended there even
    /// though the direct route was configured next; the same stored body
    /// answered 200 when replayed. The turn must hop.
    #[tokio::test]
    async fn a_gateway_upstream_failure_reaches_the_next_route() {
        struct UpstreamBrokenProvider {
            seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
            broken: String,
        }
        impl Provider for UpstreamBrokenProvider {
            fn stream(
                &self,
                invocation: ModelInvocation,
                _cancellation: CancellationToken,
            ) -> ProviderStream {
                let model = invocation.request.model.model_id.clone();
                self.seen
                    .lock()
                    .unwrap()
                    .push((model.clone(), invocation.call_id.clone()));
                if model == self.broken {
                    Box::pin(futures_util::stream::once(async {
                        Err::<ModelEvent, Error>(Error::Provider(
                            "OpenAI Chat 400 Bad Request: {\"error\":{\"type\":\"server_error\",\"message\":\"Upstream request failed: [InvalidParameter] Invalid request: invalid or unsupported parameter value trace_id: a070eb21eb21123600bcddec5440f5cc\"}}".into(),
                        ))
                    }))
                } else {
                    Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                        ModelEvent::Done(crate::provider::FinishReason::Stop),
                    )]))
                }
            }
        }

        let store = retry_test_store().await;
        let broken = store
            .create_model(&ordered_go("Go row", 0))
            .await
            .unwrap();
        let direct = store
            .create_model(&fallback_model_input_at("https://api.deepseek.com", "Direct row", "direct-model"))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([(
                broken.model_hash.clone(),
                direct.model_hash.clone(),
            )]))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::new(
            Arc::new(UpstreamBrokenProvider {
                seen: seen.clone(),
                broken: broken.model_hash.clone(),
            }),
            store,
        );
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = broken.model_hash.clone();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen,
            vec![
                (broken.model_hash.clone(), "call-1".to_string()),
                (direct.model_hash.clone(), "call-1:fallback".to_string()),
            ],
            "the gateway's own failure must not end a turn that has another route"
        );
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));
    }


    /// The owner, 2026-11-18 12:07: a row the meter says is rate-limited until
    /// T gets ZERO provider calls before T, and is used again at T.
    #[tokio::test]
    async fn a_metered_row_gets_no_call_before_its_reset_and_serves_at_it() {
        let store = retry_test_store().await;
        let mut go1 = ordered_go("Go 1 (metered out)", 0);
        go1.api_key = "key-go-1".into();
        let mut go2 = ordered_go("Go 2 (fresh)", 100);
        go2.api_key = "key-go-2".into();
        let go1 = store.create_model(&go1).await.unwrap();
        let go2 = store.create_model(&go2).await.unwrap();

        let meters = Arc::new(crate::provider::Meters::new());
        let reset = crate::provider::unix_now_ms() + 60 * 60 * 1000;
        let body = serde_json::json!({"usage": {
            "rolling": {"status": "ok", "percent": 0.0},
            "monthly": {"status": "rate-limited", "percent": 100.0, "resetsAt": iso_at(reset)},
        }});
        meters.record(
            &go1.model_hash,
            crate::provider::parse_meter(
                crate::provider::MeterKind::Go,
                &body,
                crate::provider::unix_now_ms(),
            )
            .unwrap(),
        );

        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider { seen: seen.clone(), refuse: Vec::new() }),
            store,
            Arc::new(crate::provider::RouteHealth::new()),
        )
        .with_meters(meters.clone());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        assert_eq!(
            seen.lock().unwrap().clone(),
            vec![(go2.model_hash.clone(), "call-1".to_string())],
            "the metered-out row is never called"
        );
        assert!(matches!(events[0], Ok(ModelEvent::Done(_))));

        // At T the meter no longer says it is out, so Go 1 is the chat's own
        // row again and serves without a wasted refusal.
        let health = crate::provider::RouteHealth::new();
        let mut later = go1.model_hash.clone();
        let chain = vec![go1.model_hash.clone(), go2.model_hash.clone()];
        let mut cursor = 0usize;
        let mut model = retry_invocation();
        model.request.model.model_id = go1.model_hash.clone();
        assert!(
            spend_route(&health, &chain, &mut model, &mut cursor, "call-2"),
            "past the reset the row is live"
        );
        assert_eq!(model.request.model.model_id, later);
        later.clear();
    }

    /// Direct with `is_available` false gets zero calls and is used within one
    /// poll after a top-up.
    #[tokio::test]
    async fn a_direct_route_with_no_balance_gets_no_call_and_returns_after_a_top_up() {
        let store = retry_test_store().await;
        let mut go1 = ordered_go("Go 1 (refuses)", 0);
        go1.api_key = "key-go-1".into();
        let go1 = store.create_model(&go1).await.unwrap();
        let direct = store
            .create_model(&fallback_model_input_at(
                "https://api.deepseek.com",
                "Direct",
                "deepseek-flash",
            ))
            .await
            .unwrap();

        let meters = Arc::new(crate::provider::Meters::new());
        // The real clock: the provider reads `unix_now_ms()` itself, so a
        // meter instant is only comparable on the same scale.
        let now = crate::provider::unix_now_ms();
        meters.record(
            &direct.model_hash,
            crate::provider::parse_meter(
                crate::provider::MeterKind::DeepSeekBalance,
                &serde_json::json!({"is_available": false, "balance_infos": [{"currency":"USD","total_balance":"-0.30"}]}),
                now,
            )
            .unwrap(),
        );

        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let health = Arc::new(crate::provider::RouteHealth::new());
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: vec![go1.model_hash.clone()],
            }),
            store.clone(),
            health.clone(),
        )
        .with_meters(meters.clone())
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming {
            // This proof is about the chain, not about waiting: the turn's own
            // exhaust hold ends at once, exactly as a fail-fast used to, but
            // through the named path (D2).
            cap: Duration::from_millis(1),
            recheck: Duration::from_millis(1),
        });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        assert!(
            seen.lock().unwrap().iter().all(|(model, _)| *model != direct.model_hash),
            "a direct row with no balance is never called"
        );
        let Err(Error::Provider(message)) = &events[0] else {
            panic!("the turn ends with the named reason instead: {events:?}");
        };
        assert!(
            message.contains(crate::provider::ALL_ROUTES_COOLING_PREFIX),
            "{message}"
        );

        // The first turn's refusal cooled Go 1 in memory AND in the persisted
        // table (that is 5f8a5a1's behaviour, and it is right). Clear both: this
        // test measures only the meter's effect on the Direct row.
        health.served(&go1.model_hash);
        store.set_route_cooldowns(Default::default()).await.unwrap();
        // The owner tops up; the next poll says available, and `apply_to`
        // clears the meter-armed cooldown so this row is usable at once.
        meters.record(
            &direct.model_hash,
            crate::provider::parse_meter(
                crate::provider::MeterKind::DeepSeekBalance,
                &serde_json::json!({"is_available": true, "balance_infos": [{"currency":"USD","total_balance":"5.00"}]}),
                // Stamped at the same instant the provider will read: the
                // provider calls `unix_now_ms()` itself, so a future stamp
                // would only make the reading look older than it is.
                crate::provider::unix_now_ms(),
            )
            .unwrap(),
        );
        health.served(&direct.model_hash);
        meters.apply_to(&health, crate::provider::unix_now_ms());
        assert_eq!(
            health.acquire(&direct.model_hash, crate::provider::unix_now_ms()),
            crate::provider::RouteSlot::Live,
            "the meter says available again, so the row is live with no probe"
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(FallbackScriptedProvider {
                seen: seen.clone(),
                refuse: vec![go1.model_hash.clone()],
            }),
            store,
            health,
        )
        .with_meters(meters);
        let mut invocation = retry_invocation();
        // Start the second turn on the Go row (a chat's own pick). What this
        // asserts is that the chain reaches Direct without calling it while
        // the meter says it has no balance.
        invocation.request.model.model_id = go1.model_hash.clone();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;
        let attempted = seen.lock().unwrap().clone();
        assert!(
            !attempted.is_empty(),
            "the turn must reach a provider, not fail fast: events={events:?}"
        );
        assert_eq!(
            attempted.iter().map(|(model, _)| model.as_str()).collect::<Vec<_>>(),
            vec![go1.model_hash.as_str(), direct.model_hash.as_str()],
            "the dry Go row is refused once, then the topped-up Direct row serves"
        );
    }

    /// A refusal triggers a meter read, and the meter's exact reset replaces
    /// the class default: a dry balance with no reset text would otherwise be
    /// re-probed every 30 minutes for days.
    #[tokio::test]
    async fn a_refusal_arms_the_default_and_the_meter_then_supplies_the_exact_reset() {
        let health = crate::provider::RouteHealth::new();
        let now = crate::provider::unix_now_ms();
        let armed = health
            .refused("row-go", "OpenAI Chat 402 Payment Required: insufficient balance", now)
            .unwrap();
        assert_eq!(armed.source, crate::provider::CooldownSource::Default);
        assert_eq!(armed.until_ms, now + 30 * 60 * 1000);

        // What the meter read replaces it with.
        let exact = now + 3 * 24 * 60 * 60 * 1000;
        health.cool_until(
            "row-go",
            crate::provider::CooldownClass::Quota,
            exact,
            "meter: monthly 100% rate-limited",
        );
        let cooling = health.cooling("row-go", now).unwrap();
        assert_eq!(cooling.until_ms, exact, "the meter wins over the default");
        assert_eq!(cooling.source, crate::provider::CooldownSource::Meter);
        assert!(!cooling.probes, "and it is not probed before its instant");
    }

    /// A pinned conversation stays on its account while it is live; a new
    /// conversation picks the Go row with the most headroom in its tightest
    /// window.
    #[tokio::test]
    async fn a_pinned_conversation_keeps_its_account_and_a_new_one_picks_headroom() {
        let store = retry_test_store().await;
        let mut pick = ordered_go("Go pick (the chat's row)", 0);
        pick.api_key = "key-pick".into();
        let mut full = ordered_go("Go full", 50);
        full.api_key = "key-full".into();
        let mut roomy = ordered_go("Go roomy", 100);
        roomy.api_key = "key-roomy".into();
        let pick = store.create_model(&pick).await.unwrap();
        let full = store.create_model(&full).await.unwrap();
        let roomy = store.create_model(&roomy).await.unwrap();

        let meters = Arc::new(crate::provider::Meters::new());
        let now = crate::provider::unix_now_ms();
        let reading = |percent: f64| {
            crate::provider::parse_meter(
                crate::provider::MeterKind::Go,
                &serde_json::json!({"usage": {
                    "rolling": {"status": "ok", "percent": percent},
                    "weekly": {"status": "ok", "percent": 1.0},
                }}),
                now,
            )
            .unwrap()
        };
        meters.record(&full.model_hash, reading(80.0));
        meters.record(&roomy.model_hash, reading(5.0));

        let mut invocation = retry_invocation();
        invocation.request.model.model_id = pick.model_hash.clone();

        // A new conversation (no pin) starts on the roomier Go row.
        let chain = resolve_chain(&store, &invocation, None, &meters, now)
            .await
            .unwrap();
        assert_eq!(chain[0], pick.model_hash, "the chat's own pick stays first");
        assert_eq!(
            chain,
            vec![
                pick.model_hash.clone(),
                roomy.model_hash.clone(),
                full.model_hash.clone()
            ],
            "a new conversation starts on the row with the most headroom, then the rest"
        );

        // A conversation pinned to the tighter row keeps it while it is live,
        // even though the other row has more headroom: its prompt cache lives
        // on the pinned account and a cache read is 50x cheaper than fresh.
        let pinned = full.model_hash.clone();
        let chain = resolve_chain(&store, &invocation, Some(&pinned), &meters, now)
            .await
            .unwrap();
        assert_eq!(
            chain[1], full.model_hash,
            "the pin keeps the account that holds the cache"
        );
        assert_eq!(chain[2], roomy.model_hash);

        // Once the pinned account is out, the pin is not chosen.
        meters.record(&full.model_hash, reading(100.0));
        let chain = resolve_chain(&store, &invocation, Some(&pinned), &meters, now)
            .await
            .unwrap();
        assert_ne!(
            chain[1], full.model_hash,
            "a cooled pin is not chosen; the chain moves on"
        );
    }

    /// With 100 Go rows a chain resolves with no network I/O and stays fast:
    /// the meter is a cache, so ordering is arithmetic over what is known.
    #[tokio::test]
    async fn a_hundred_go_rows_resolve_without_network_io() {
        let store = retry_test_store().await;
        let mut hashes = Vec::new();
        for index in 0..100 {
            let mut row = ordered_go(&format!("Go {index}"), index);
            row.api_key = format!("key-{index}");
            hashes.push(store.create_model(&row).await.unwrap().model_hash);
        }
        let meters = Arc::new(crate::provider::Meters::new());
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = hashes[0].clone();
        let started = std::time::Instant::now();
        let chain = resolve_chain(
            &store,
            &invocation,
            None,
            &meters,
            crate::provider::unix_now_ms(),
        )
        .await
        .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(chain.len(), 100, "every Go row is in the chain");
        assert!(
            elapsed < std::time::Duration::from_millis(500),
            "resolving 100 rows must not wait on a meter: {elapsed:?}"
        );
    }

    /// A UTC millisecond instant as the ISO-8601 the Go meter states.
    fn iso_at(ms: u64) -> String {
        let seconds = ms / 1000;
        let days = seconds / 86_400;
        let rem = seconds % 86_400;
        let (year, month, day) = civil_from_days(days as i64);
        format!(
            "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
            rem / 3_600,
            (rem % 3_600) / 60,
            rem % 60
        )
    }

    fn civil_from_days(days: i64) -> (i64, i64, i64) {
        let z = days + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        (if m <= 2 { y + 1 } else { y }, m, d)
    }

    /// §172 live case: Cursor closed its SSE, the `stream` body removed the
    /// session, and then the true `FinishRun` append arrived. `append` created a
    /// session for it and nothing ever removed it — the registry grew by one
    /// entry (plus a 1024-frame broadcast buffer) per request id, all day.
    async fn registry() -> InferenceRegistry {
        InferenceRegistry::new(
            Store::connect("sqlite::memory:")
                .await
                .expect("in-memory store"),
            Arc::new(ScriptedProvider {
                seen_call_ids: Arc::new(std::sync::Mutex::new(Vec::new())),
                script: RetryScript::Pending,
            }),
            crate::api::cursor::beacon::RuntimeBeacon::headless(),
        )
    }

    #[tokio::test]
    async fn a_finish_run_with_no_live_session_does_not_leave_one_behind() {
        let registry = registry().await;
        let message = inf::RunInferenceClientMessage {
            message: Some(inf::run_inference_client_message::Message::FinishRun(
                inf::RunInferenceFinishRun {
                    turn_completed: Some(true),
                    aborted: false,
                },
            )),
        };
        registry.append("finished-elsewhere", message).await.unwrap();
        assert!(
            !registry.contains("finished-elsewhere").await,
            "a FinishRun for a session that is already gone must not create one"
        );
    }

    #[tokio::test]
    async fn a_live_session_still_closes_on_its_own_finish_run() {
        let registry = registry().await;
        let run = inf::RunInferenceClientMessage {
            message: Some(inf::run_inference_client_message::Message::RunRequest(
                inf::RunInferenceRunRequest::default(),
            )),
        };
        registry.append("live-run", run).await.unwrap();
        assert!(registry.contains("live-run").await);
        let mut events = registry.events_for_test("live-run").await;
        let finish = inf::RunInferenceClientMessage {
            message: Some(inf::run_inference_client_message::Message::FinishRun(
                inf::RunInferenceFinishRun {
                    turn_completed: Some(true),
                    aborted: false,
                },
            )),
        };
        registry.append("live-run", finish).await.unwrap();
        assert!(
            matches!(events.recv().await, Ok(SessionEvent::Close)),
            "a FinishRun on a live session must still end its SSE"
        );
    }

    /// 2026-12-20 22:59-23:00Z: eight chats sat on "Planning next moves" for
    /// over an hour. Each `invoke` failed on a store error ("pool timed out
    /// while waiting for an open connection"), the error was only logged, and
    /// Cursor was never told the invocation ended, so it waited forever. Any
    /// error out of `invoke` must end the invocation for Cursor.
    #[tokio::test]
    async fn a_store_error_inside_invoke_still_ends_the_invocation() {
        let store = retry_test_store().await;
        let row = store
            .create_model(&fallback_model_input("Only route", "only-model"))
            .await
            .unwrap();
        let registry = InferenceRegistry::new(
            store.clone(),
            Arc::new(RefusingProvider),
            crate::api::cursor::beacon::RuntimeBeacon::headless(),
        );
        registry
            .append(
                "store-fail",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::RunRequest(
                        inf::RunInferenceRunRequest {
                            conversation_id: "conversation-store-fail".into(),
                            requested_model: Some(inf::InferenceRequestedModel {
                                model_id: row.model_hash.clone(),
                                ..Default::default()
                            }),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        let mut events = registry.events_for_test("store-fail").await;
        // Every later query now fails, as it did when the pool was exhausted.
        store.pool().close().await;
        let mut request = inf::InferenceStreamRequest {
            conversation_id: Some("conversation-store-fail".into()),
            ..Default::default()
        };
        request.model_id = Some(row.model_hash.clone());
        request.messages.push(text_message(0, "hello".into()));
        registry
            .append(
                "store-fail",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::InvokeModel(
                        inf::RunInferenceInvokeModel {
                            invocation_id: "store-fail-0".into(),
                            request: Some(request),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match events.recv().await {
                    Ok(SessionEvent::Message(message)) => {
                        if let Some(inf::run_inference_server_message::Message::InvocationEnd(end)) = message.message {
                            return Some(end);
                        }
                    }
                    Ok(SessionEvent::Close) | Err(_) => return None,
                    Ok(_) => {}
                }
            }
        })
        .await
        .expect("Cursor must be told the invocation ended, not left waiting");
        let end = ended.expect("the invocation must end with an InvocationEnd, not a silent close");
        assert_eq!(end.invocation_id, "store-fail-0");
        assert!(end.error.is_some(), "the end must carry the error");
    }

    /// Cursor's resume guard ("turn-runner.ts", `Vqh = 2`) counts one strike
    /// per resume attempt that reports application progress and saves no
    /// checkpoint; two in a row end the turn with "Agent turn stopped after
    /// repeated resume attempts made no progress". The first non-heartbeat
    /// frame of a RunInference attempt is what turns that report on, and a turn
    /// whose every route refused has no checkpoint to save. The final empty
    /// TextPart used to be sent before `end_error`, so every doomed invocation
    /// spent a strike: 20 of the 22 guard deaths on 2026-11-18 happened while
    /// the chain refused every call. A failed invocation must send no frame.
    #[tokio::test]
    async fn a_provider_failure_before_any_output_sends_no_progress_frame() {
        let store = retry_test_store().await;
        let row = store
            .create_model(&fallback_model_input("Only route", "only-model"))
            .await
            .unwrap();
        let registry = InferenceRegistry::new(
            store,
            Arc::new(RefusingProvider),
            crate::api::cursor::beacon::RuntimeBeacon::headless(),
        );
        let mut request = inf::InferenceStreamRequest {
            conversation_id: Some("conversation-1".into()),
            ..Default::default()
        };
        request.model_id = Some(row.model_hash.clone());
        request.messages.push(text_message(0, "hello".into()));
        registry
            .append(
                "guard-1",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::RunRequest(
                        inf::RunInferenceRunRequest {
                            conversation_id: "conversation-1".into(),
                            requested_model: Some(inf::InferenceRequestedModel {
                                model_id: row.model_hash.clone(),
                                ..Default::default()
                            }),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        let mut events = registry.events_for_test("guard-1").await;
        registry
            .append(
                "guard-1",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::InvokeModel(
                        inf::RunInferenceInvokeModel {
                            invocation_id: "guard-1-0".into(),
                            request: Some(request),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();

        let mut ended_with_error = false;
        loop {
            let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
                .await
                .expect("the invocation must finish")
                .expect("event");
            let SessionEvent::Message(message) = event else { break };
            match message.message {
                Some(inf::run_inference_server_message::Message::InvocationEnd(end)) => {
                    ended_with_error = end.error.is_some();
                    break;
                }
                Some(inf::run_inference_server_message::Message::InvocationResponse(response)) => {
                    // The invocation-id handshake names the attempt; it carries no
                    // model output. Text, thinking, tool-call and usage parts are
                    // what Cursor shows as application progress.
                    let content = matches!(
                        response.response.and_then(|response| response.response),
                        Some(
                            inf::inference_stream_response::Response::TextPart(_)
                                | inf::inference_stream_response::Response::ThinkingPart(_)
                                | inf::inference_stream_response::Response::ToolCallPart(_)
                                | inf::inference_stream_response::Response::Usage(_)
                        )
                    );
                    assert!(
                        !content,
                    );
                }
                _ => {}
            }
        }
        assert!(ended_with_error, "the failure must still reach the client");
    }

    /// Fails before its first event the way an exhausted route does.
    struct RefusingProvider;

    impl Provider for RefusingProvider {
        fn stream(
            &self,
            _invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            Box::pin(futures_util::stream::once(async move {
                Err::<ModelEvent, Error>(Error::Provider(
                    "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient balance\"}}"
                        .into(),
                ))
            }))
        }
    }

    /// The error case must not change what a working turn sends. A successful
    /// invocation still ends with the final empty TextPart (the client's finish
    /// signal), and a tool-call invocation still sends its tool part before it.
    /// Measured 2026-11-22: a compaction transcript of ~2.1M chars was 1,029,908
    /// tokens for Anthropic (2.04 chars/token) and was refused as too long, so
    /// every summary failed. The transcript must be cut from the start (keeping
    /// the recent end) until it fits the budget at 2 chars per token.
    #[test]
    fn summary_transcript_is_cut_from_the_start_to_fit() {
        let line = "USER: fix the cast row\nASSISTANT: moved the circles\n";
        let transcript = format!("{}TAIL-MARKER the most recent step\n", line.repeat(60_000));
        let mut history = vec![ProjectedMessage {
            message_id: "transcript".into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text { text: transcript.clone() }]),
        }];
        let budget = 500_000u64;
        let (before, after) = cap_summary_transcript(&mut history, budget).expect("an oversized transcript must be cut");
        assert_eq!(before, transcript.len());
        assert!(after as u64 <= budget * SUMMARY_CHARS_PER_TOKEN + 64, "after={after}");
        let ProjectedContent::Parts(parts) = &history[0].content else { panic!("parts") };
        let ContentPart::Text { text } = &parts[0] else { panic!("text") };
        assert!(text.starts_with(SUMMARY_OMITTED_NOTE));
        assert!(text.ends_with("TAIL-MARKER the most recent step\n"), "the recent end must be kept");
        // A transcript that fits is left alone.
        let mut small = vec![ProjectedMessage {
            message_id: "small".into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text { text: line.into() }]),
        }];
        assert!(cap_summary_transcript(&mut small, budget).is_none());
    }

    #[tokio::test]
    async fn a_summarization_invocation_delivers_its_text_to_cursor() {
        // Cursor's compaction request: a system message (role 4) naming the
        // task, the transcript as one user message, and no tools. On
        // 2026-11-22 Cursor's summarizer reported "Summarization returned
        // empty text" for these; the summary must reach the client as text.
        let frames = drive_invocation_with(
            Arc::new(AnsweringProvider { tool_call: false }),
            vec![
                text_message(
                    4,
                    "You are an intelligent assistant, tasked with summarizing the following conversation.".into(),
                ),
                text_message(0, "USER: build a todo app\nASSISTANT: done".into()),
            ],
        )
        .await;
        let text: String = frames
            .iter()
            .filter_map(|response| match response {
                inf::inference_stream_response::Response::TextPart(part) => Some(part.text.clone()),
                _ => None,
            })
            .collect();
        assert!(!text.trim().is_empty(), "the summary text must reach Cursor; frames: {frames:?}");
        // Cursor's summarizer reads the finished message from response_info,
        // not from the streamed parts; without it the summary is "empty".
        let info = frames
            .iter()
            .find_map(|response| match response {
                inf::inference_stream_response::Response::ResponseInfo(info) => Some(info.clone()),
                _ => None,
            })
            .expect("a response_info frame must end the invocation");
        let assistant = info
            .messages
            .iter()
            .find(|message| message.role == inf::InferenceMessageRole::Assistant as i32)
            .expect("response_info must carry the assistant message");
        assert_eq!(assistant.content.as_deref(), Some(text.as_str()));
    }

    /// The error case must not change what a working turn sends. A successful
    /// invocation still ends with the final empty TextPart (the client's finish
    /// signal), and a tool-call invocation still sends its tool part before it.
    #[tokio::test]
    async fn a_successful_invocation_still_ends_with_its_final_text_marker() {
        for tool_call in [false, true] {
            let frames = drive_invocation(Arc::new(AnsweringProvider { tool_call })).await;
            let kinds = frames
                .iter()
                .map(|response| match response {
                    inf::inference_stream_response::Response::TextPart(part) => {
                        if part.is_final {
                            format!("final-text:{}", part.text)
                        } else {
                            format!("text:{}", part.text)
                        }
                    }
                    inf::inference_stream_response::Response::ThinkingPart(_) => "thinking".into(),
                    inf::inference_stream_response::Response::ToolCallPart(_) => "tool".into(),
                    inf::inference_stream_response::Response::Usage(_) => "usage".into(),
                    inf::inference_stream_response::Response::InvocationId(_) => "id".into(),
                    inf::inference_stream_response::Response::ResponseInfo(_) => "response-info".into(),
                    other => format!("other:{other:?}"),
                })
                .collect::<Vec<_>>();
            // The finish marker is the last streamed part; the finished
            // message (response_info) follows it, as Cursor's backend sends.
            assert_eq!(
                kinds.iter().rev().nth(1).map(String::as_str),
                Some("final-text:"),
                "tool_call={tool_call}: the finish marker must still be the last streamed part, got {kinds:?}"
            );
            assert_eq!(kinds.last().map(String::as_str), Some("response-info"), "got {kinds:?}");
            assert_eq!(
                kinds.iter().filter(|kind| kind.starts_with("final-text")).count(),
                1,
            );
            if tool_call {
                let tool_at = kinds.iter().position(|kind| kind == "tool").expect("tool part");
                assert!(
                    tool_at < kinds.len() - 1,
                    "the tool part must precede the finish marker, got {kinds:?}"
                );
            } else {
                assert!(!kinds.iter().any(|kind| kind == "tool"));
            }
        }
    }

    /// Runs one real invocation through the registry and returns the content
    /// frames it sent, in order.
    async fn drive_invocation(
        provider: Arc<dyn Provider>,
    ) -> Vec<inf::inference_stream_response::Response> {
        drive_invocation_with(provider, vec![text_message(0, "hello".into())]).await
    }

    /// Like `drive_invocation`, with the invocation's own messages, so a
    /// Cursor compaction (summarize) request can be driven end to end.
    async fn drive_invocation_with(
        provider: Arc<dyn Provider>,
        messages: Vec<inf::InferenceCoreMessage>,
    ) -> Vec<inf::inference_stream_response::Response> {
        let store = retry_test_store().await;
        let row = store
            .create_model(&fallback_model_input("Only route", "only-model"))
            .await
            .unwrap();
        let registry = InferenceRegistry::new(store, provider, crate::api::cursor::beacon::RuntimeBeacon::headless());
        let mut request = inf::InferenceStreamRequest::default();
        request.model_id = Some(row.model_hash.clone());
        request.messages = messages;
        registry
            .append(
                "drive-1",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::RunRequest(
                        inf::RunInferenceRunRequest {
                            conversation_id: "conversation-1".into(),
                            requested_model: Some(inf::InferenceRequestedModel {
                                model_id: row.model_hash.clone(),
                                ..Default::default()
                            }),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        let mut events = registry.events_for_test("drive-1").await;
        registry
            .append(
                "drive-1",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::InvokeModel(
                        inf::RunInferenceInvokeModel {
                            invocation_id: "drive-1-0".into(),
                            request: Some(request),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        let mut frames = Vec::new();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
                .await
                .expect("the invocation must finish")
                .expect("event");
            let SessionEvent::Message(message) = event else { break };
            match message.message {
                Some(inf::run_inference_server_message::Message::InvocationEnd(_)) => break,
                Some(inf::run_inference_server_message::Message::InvocationResponse(response)) => {
                    if let Some(response) = response.response {
                        frames.push(response.response.expect("response kind"));
                    }
                }
                _ => {}
            }
        }
        frames
    }

    /// Thinks, then calls a tool, the way the Chat Completions adapter reports
    /// a DeepSeek reply.
    struct ThinkingProvider;

    impl Provider for ThinkingProvider {
        fn stream(
            &self,
            _invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let thought = "plan: one judge file per chat";
            Box::pin(futures_util::stream::iter(vec![
                Ok::<ModelEvent, Error>(ModelEvent::ThinkingStart),
                Ok(ModelEvent::ThinkingDelta(thought.into())),
                Ok(ModelEvent::ThinkingEnd),
                Ok(ModelEvent::ToolCallStart {
                    index: 0,
                    call_id: "call-1".into(),
                    name: "Read".into(),
                }),
                Ok(ModelEvent::ToolCallEnd { index: 0 }),
                Ok(ModelEvent::ProviderReplayState(crate::model::ProviderReplayState {
                    provider_kind: "openai_chat".into(),
                    value: serde_json::json!({"reasoning_content": thought}),
                })),
                Ok(ModelEvent::Done(crate::provider::FinishReason::ToolUse)),
            ]))
        }
    }

    /// Chat b17d11be, 2026-12-22: none of its 98 stored replies kept the
    /// model's thinking, so DeepSeek planned the same feature again and again.
    /// Cursor stores the message in `response_info` and returns it on every
    /// later request, so the thinking has to be in it.
    #[tokio::test]
    async fn a_model_gets_its_own_thinking_back() {
        let frames = drive_invocation(Arc::new(ThinkingProvider)).await;
        let reply = frames
            .iter()
            .find_map(|response| match response {
                inf::inference_stream_response::Response::ResponseInfo(info) => {
                    info.messages.first().cloned()
                }
                _ => None,
            })
            .expect("a finished message");
        let request = inf::InferenceStreamRequest {
            messages: vec![
                text_message(1, "build it".into()),
                inf::InferenceCoreMessage {
                    role: reply.role,
                    tool_calls: reply.tool_calls,
                    reasoning_parts: reply.reasoning_parts,
                    ..Default::default()
                },
                tool_result_message("call-1", "file".into()),
            ],
            ..Default::default()
        };
        let replayed = |model_id: &str| {
            build_model_request_at(&request, "hash", &None, Some(1_000_000), false, Some(model_id), 3)
                .unwrap()
                .history
                .into_iter()
                .find_map(|message| match message.content {
                    ProjectedContent::Assistant { replay_state, .. } => Some(replay_state),
                    _ => None,
                })
                .expect("the assistant message")
                .map(|state| state.value)
        };
        assert_eq!(
            replayed("only-model"),
            Some(serde_json::json!({"reasoning_content": "plan: one judge file per chat"}))
        );
        assert_eq!(replayed("another-model"), None, "never another model's thinking");
    }

    /// Claude signs each thinking block and accepts it back only with that
    /// signature, so the blocks must survive Cursor's stored history unchanged.
    #[test]
    fn claude_gets_its_signed_thinking_back() {
        let state = crate::model::ProviderReplayState {
            provider_kind: "anthropic".into(),
            value: serde_json::json!({"blocks": [
                {"type": "thinking", "thinking": "read the judge first", "signature": "sig-1"},
                {"type": "redacted_thinking", "data": "encrypted"},
                {"type": "thinking", "thinking": "", "signature": "sig-2"},
            ]}),
        };
        let request = inf::InferenceStreamRequest {
            messages: vec![
                text_message(1, "build it".into()),
                inf::InferenceCoreMessage {
                    reasoning_parts: stored_thinking(&state, "claude-opus-5-5")
                        .into_iter()
                        .collect(),
                    ..tool_call_message("call-1")
                },
                tool_result_message("call-1", "file".into()),
            ],
            ..Default::default()
        };
        let replayed = |model_id: &str| {
            build_model_request_at(&request, "hash", &None, Some(1_000_000), false, Some(model_id), 4)
                .unwrap()
                .history
                .into_iter()
                .find_map(|message| match message.content {
                    ProjectedContent::Assistant { replay_state, .. } => Some(replay_state),
                    _ => None,
                })
                .expect("the assistant message")
        };
        assert_eq!(replayed("claude-opus-5-5"), Some(state));
        assert_eq!(replayed("claude-opus-5-6"), None, "a signature belongs to one model");
    }

    /// The reminder has to reach the provider, and never a compaction request.
    #[test]
    fn a_long_run_of_lookups_sends_the_reminder() {
        let mut messages = vec![text_message(1, "build it".into())];
        for id in 0..20 {
            messages.push(tool_call_message(&format!("call-{id}")));
            messages.push(tool_result_message(&format!("call-{id}"), "file".into()));
        }
        let mut request = inf::InferenceStreamRequest { messages, ..Default::default() };
        let reminded = |request: &inf::InferenceStreamRequest| {
            build_model_request(request, "hash", &None, Some(1_000_000), false)
                .unwrap()
                .history
                .iter()
                .any(|message| message.message_id.ends_with(":reminder"))
        };
        assert!(reminded(&request));
        request.messages.insert(
            0,
            text_message(
                4,
                "You are an intelligent assistant, tasked with summarizing the following conversation.".into(),
            ),
        );
        assert!(!reminded(&request), "a summary request is not a task");
    }

    /// Answers with a short text, and optionally a tool call, the way a
    /// working provider does.
    struct AnsweringProvider {
        tool_call: bool,
    }

    /// Refuses the listed rows with a quota 402 and answers the rest, recording
    /// every attempt in `llm_calls` the way the real recorder does, and the
    /// effort each attempt carried.
    struct RecordingQuotaProvider {
        store: Store,
        refuse: Vec<String>,
        seen: Arc<std::sync::Mutex<Vec<(String, Option<String>)>>>,
    }

    impl Provider for RecordingQuotaProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let store = self.store.clone();
            let refused = self.refuse.contains(&invocation.request.model.model_id);
            self.seen.lock().unwrap().push((
                invocation.request.model.model_id.clone(),
                invocation.request.model.reasoning.effort.clone(),
            ));
            Box::pin(try_stream! {
                let call = crate::model::NewLlmCall {
                    call_id: invocation.call_id.clone(),
                    run_id: invocation.run_id.clone(),
                    conversation_id: invocation.conversation_id.clone(),
                    provider_call_index: 0,
                    model_hash: invocation.request.model.model_id.clone(),
                    provider_type: crate::model::ProviderType::OpenAiChat,
                    provider_url: "https://opencode.ai/x".into(),
                    request_type: crate::model::ProviderType::OpenAiChat,
                    request_url: "https://opencode.ai/x".into(),
                    model_id: "deepseek-v4.1-flash".into(),
                    display_name: "row".into(),
                    reasoning_effort: None,
                    fast: false,
                    message_count: 1,
                    tool_count: 0,
                    detailed: false,
                };
                store.start_llm_call(&call).await?;
                if refused {
                    store.finish_llm_call(&invocation.call_id, "error", None, 1, Some("provider"), Some("402")).await?;
                    Err(Error::Provider(
                        "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Your OpenCode Go limit is used up\"}}".into(),
                    ))?;
                }
                yield ModelEvent::TextDelta("{\"met\": true}".into());
                store.finish_llm_call(&invocation.call_id, "completed", Some("stop"), 1, None, None).await?;
                yield ModelEvent::Done(crate::provider::FinishReason::Stop);
            })
        }
    }

    /// Owner 2026-12-14: one routing system for chats and the goal judge.
    /// `ask` must walk the same derived chain a chat does: the first account
    /// refuses with a quota 402, the turn hops to the next account, and the
    /// answer names the row that actually answered.
    #[tokio::test]
    async fn ask_hops_accounts_like_a_chat_and_names_the_row_that_answered() {
        let store = retry_test_store().await;
        let first = store.create_model(&ordered_go("Flash 1214", 0)).await.unwrap();
        let mut second_input = ordered_go("Flash 1214", 1001);
        second_input.api_key = "second-key".into();
        let second = store.create_model(&second_input).await.unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let raw: Arc<dyn Provider> = Arc::new(RecordingQuotaProvider {
            store: store.clone(),
            refuse: vec![first.model_hash.clone()],
            seen: seen.clone(),
        });
        let registry = InferenceRegistry::new(store, raw, crate::api::cursor::beacon::RuntimeBeacon::headless());
        let answer = registry
            .ask(&first.model_hash, "judge this".into(), Some("High".into()), Some(64), Duration::from_millis(50))
            .await
            .expect("the second account answers");
        assert_eq!(answer.text, "{\"met\": true}");
        assert_eq!(answer.route.as_deref(), Some(second.model_hash.as_str()), "names the row that answered");
        assert_eq!(answer.label.as_deref(), Some("Flash 1214"));
        let seen = seen.lock().unwrap().clone();
        assert_eq!(
            seen.iter().map(|(row, _)| row.clone()).collect::<Vec<_>>(),
            vec![first.model_hash.clone(), second.model_hash.clone()],
            "the quota refusal must hop to the next account, as a chat turn does"
        );
        assert!(seen.iter().all(|(_, effort)| effort.as_deref() == Some("high")), "effort reaches every hop: {seen:?}");
        // The refusal cooled the first account in the SHARED table: the next
        // ask (or chat turn) skips it without spending a request on it.
        let again = registry
            .ask(&first.model_hash, "again".into(), None, None, Duration::from_millis(50))
            .await
            .unwrap();
        assert_eq!(again.route.as_deref(), Some(second.model_hash.as_str()));
        let calls = registry.inner.store.llm_calls(50).await.unwrap();
        assert_eq!(
            calls.iter().filter(|call| call.model_hash.as_deref() == Some(first.model_hash.as_str())).count(),
            1,
            "a cooling account is not asked again"
        );
    }

    /// Every account out: `ask` waits no longer than the caller's cap and ends
    /// with the chat's own named exhaustion message, never a hang.
    #[tokio::test]
    async fn ask_with_every_account_out_ends_within_its_cap_with_the_named_reason() {
        let store = retry_test_store().await;
        let only = store.create_model(&ordered_go("Flash 1214", 0)).await.unwrap();
        let raw: Arc<dyn Provider> = Arc::new(RecordingQuotaProvider {
            store: store.clone(),
            refuse: vec![only.model_hash.clone()],
            seen: Arc::new(std::sync::Mutex::new(Vec::new())),
        });
        let registry = InferenceRegistry::new(store, raw, crate::api::cursor::beacon::RuntimeBeacon::headless());
        // First ask: the only account refuses; the provider's own reason comes
        // back at once, exactly as the chat's last hop reports it.
        let first = registry
            .ask(&only.model_hash, "judge".into(), None, None, Duration::from_millis(200))
            .await
            .expect_err("no account can answer");
        assert!(first.to_string().contains("limit is used up"), "{first}");
        // Second ask: the account is now cooling in the SHARED table, so it is
        // not called at all; the hold respects the caller's cap and ends with
        // the chat's own named exhaustion message.
        let started = std::time::Instant::now();
        let error = registry
            .ask(&only.model_hash, "judge".into(), None, None, Duration::from_millis(200))
            .await
            .expect_err("no account can answer");
        assert!(started.elapsed() < Duration::from_secs(10), "the hold ignored its cap: {:?}", started.elapsed());
        let message = error.to_string();
        assert!(
            message.contains(crate::provider::ALL_ROUTES_COOLING_PREFIX),
            "the chat's own exhaustion message, got: {message}"
        );
        let calls = registry.inner.store.llm_calls(50).await.unwrap();
        assert_eq!(calls.len(), 1, "a cooling account is never called again");
    }

    impl Provider for AnsweringProvider {
        fn stream(
            &self,
            _invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let mut events = vec![Ok::<ModelEvent, Error>(ModelEvent::TextDelta("hi".into()))];
            if self.tool_call {
                events.push(Ok(ModelEvent::ToolCallStart {
                    index: 0,
                    call_id: "call-1".into(),
                    name: "Read".into(),
                }));
                events.push(Ok(ModelEvent::ToolCallEnd { index: 0 }));
            }
            events.push(Ok(ModelEvent::Done(crate::provider::FinishReason::Stop)));
            Box::pin(futures_util::stream::iter(events))
        }
    }

    /// Records the `ModelSpec` each provider call actually received, so a test
    /// can assert what would have gone on the wire.
    struct CapturingProvider {
        seen: Arc<std::sync::Mutex<Vec<ModelSpec>>>,
    }

    impl Provider for CapturingProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            self.seen
                .lock()
                .unwrap()
                .push(invocation.request.model.clone());
            Box::pin(futures_util::stream::iter(vec![
                Ok(ModelEvent::TextDelta("hi".into())),
                Ok(ModelEvent::Done(crate::provider::FinishReason::Stop)),
            ]))
        }
    }

    /// One real RunInference turn for a single configured row, driven through
    /// the registry exactly as Cursor drives it, returning the model spec the
    /// provider was handed. `task_model` is what Cursor puts in the child's
    /// `requested_model.model_id` (the resolved Task model string);
    /// `parent_effort` is the parent's chat-level parameter Cursor also
    /// forwards on the child's request.
    async fn child_model_spec(
        input: crate::model::ModelConfigInput,
        task_model: &str,
        parent_effort: Option<&str>,
    ) -> (ModelSpec, crate::model::ModelConfig) {
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let store = retry_test_store().await;
        let row = store.create_model(&input).await.unwrap();
        let registry = InferenceRegistry::new(
            store,
            Arc::new(CapturingProvider {
                seen: seen.clone(),
            }),
            crate::api::cursor::beacon::RuntimeBeacon::headless(),
        );
        let parameters = parent_effort
            .map(|effort| {
                vec![inf::InferenceModelParameterValue {
                    id: "reasoning".into(),
                    value: effort.into(),
                }]
            })
            .unwrap_or_default();
        let run = inf::RunInferenceClientMessage {
            message: Some(inf::run_inference_client_message::Message::RunRequest(
                inf::RunInferenceRunRequest {
                    conversation_id: "child-conversation".into(),
                    requested_model: Some(inf::InferenceRequestedModel {
                        model_id: task_model.into(),
                        parameters: parameters.clone(),
                        ..Default::default()
                    }),
                    // A real Task child always names its subagent type; this is
                    // the only signal that makes the engine treat the run as a
                    // child (`is_subagent`).
                    subagent_type_name: Some("generalPurpose".into()),
                    ..Default::default()
                },
            )),
        };
        registry.append("child-run", run).await.unwrap();
        let mut events = registry.events_for_test("child-run").await;
        let mut request = inf::InferenceStreamRequest {
            conversation_id: Some("child-conversation".into()),
            messages: vec![text_message(1, "do the work".into())],
            ..Default::default()
        };
        request.model_id = Some(task_model.into());
        request.requested_model = Some(inf::InferenceRequestedModel {
            model_id: task_model.into(),
            parameters,
            ..Default::default()
        });
        registry
            .append(
                "child-run",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::InvokeModel(
                        inf::RunInferenceInvokeModel {
                            invocation_id: "child-run-0".into(),
                            request: Some(request),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        loop {
            let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
                .await
                .expect("the invocation must finish")
                .expect("event");
            if matches!(
                event,
                SessionEvent::Message(inf::RunInferenceServerMessage {
                    message: Some(inf::run_inference_server_message::Message::InvocationEnd(_)),
                })
            ) {
                break;
            }
        }
        let seen = seen.lock().unwrap();
        let spec = seen.first().cloned().expect("the provider was never called");
        (spec, row)
    }

    /// A Go row with no configured effort, so its catalogue default is `off`.
    fn go_row(display: &str) -> crate::model::ModelConfigInput {
        let mut input = fallback_model_input(display, "deepseek-v4.1-flash");
        input.hidden = false;
        input.context_window_tokens = Some(1_000_000);
        input
    }

    /// A Claude row whose configured level is `xhigh`.
    fn claude_row(display: &str) -> crate::model::ModelConfigInput {
        let mut input =
            fallback_model_input_at("http://127.0.0.1:8771", display, "claude-opus-5-5");
        input.hidden = false;
        input.model_type = ModelType::Anthropic;
        input.anthropic_thinking_effort = Some("xhigh".into());
        input
    }

    /// The owner's question ("why are you not using deepseek v4.1 flash
    /// subagents in max effort?"): a Task call whose model slug names `max`
    /// must reach the Go row as `max`, not the row default.
    #[tokio::test]
    async fn a_task_child_asking_for_max_sends_max_to_a_go_row() {
        let (spec, _) = child_model_spec(
            go_row("DeepSeek V4.1 Flash"),
            "2d8a5bfb585a2eb4-1m-max",
            None,
        )
        .await;
        assert_eq!(spec.reasoning.effort.as_deref(), Some("max"));
        assert!(spec.reasoning.enabled, "max means thinking on");
    }

    /// The same call on a Claude row: `max` is one of the five levels Anthropic
    /// enumerates, so it must arrive as `output_config.effort = max`.
    #[tokio::test]
    async fn a_task_child_asking_for_max_sends_max_to_an_anthropic_row() {
        let (spec, _) = child_model_spec(
            claude_row("Opus 5.5"),
            "fba68fed6b7e9ef8-1m-max",
            None,
        )
        .await;
        assert_eq!(spec.reasoning.effort.as_deref(), Some("max"));
        let mut body = serde_json::json!({"model": "claude-opus-5-5", "messages": []});
        crate::provider::apply_anthropic_model_for_test(&mut body, &spec);
        assert_eq!(body["output_config"]["effort"], serde_json::json!("max"));
    }

    /// A child that names no level takes its own row's default, and must not
    /// inherit the parent chat's parameter. The row default is applied by
    /// `ModelConfig::configure` in the provider router, so this drives that
    /// step too.
    #[tokio::test]
    async fn a_task_child_with_no_level_uses_the_row_default_not_the_parents() {
        let (mut spec, row) =
            child_model_spec(go_row("DeepSeek V4.1 Flash"), "2d8a5bfb585a2eb4", Some("max")).await;
        assert_eq!(
            spec.reasoning.effort, None,
            "a child that asked for nothing must carry no level of its own"
        );
        row.configure(&mut spec);
        assert_eq!(
            spec.reasoning.effort, None,
            "the row's own default (no configured level) must apply, not the parent's max"
        );
        assert!(
            !spec.reasoning.enabled,
            "thinking must stay off when neither the child nor the row asks for it"
        );
    }

    /// A child that asks for `off` must never reach Anthropic with `off`: the
    /// API enumerates only low/medium/high/xhigh/max and refused the turn.
    #[tokio::test]
    async fn an_off_task_child_never_reaches_anthropic_with_off() {
        let (spec, _) =
            child_model_spec(claude_row("Opus 5.5"), "fba68fed6b7e9ef8-1m-off", None).await;
        let mut body = serde_json::json!({"model": "claude-opus-5-5", "messages": []});
        crate::provider::apply_anthropic_model_for_test(&mut body, &spec);
        assert!(
            body.get("output_config").is_none_or(|config| config["effort"] != "off"),
            "off reached Anthropic: {body}"
        );
    }

    /// The catalogue Cursor resolves a Task `model` against must list each
    /// row's effort slugs; without them a parent cannot express a level.
    #[test]
    fn the_subagent_catalogue_lists_every_effort_slug() {
        let models = vec![
            task_model("2d8a5bfb585a2eb4", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
            task_model("fba68fed6b7e9ef8", "claude-opus-5-5", "Opus 5.5"),
        ];
        let config = local_subagent_model_config(&models, "fba68fed6b7e9ef8");
        let slugs = config.models.iter().map(|model| model.slug.as_str()).collect::<Vec<_>>();
        assert!(slugs.contains(&"2d8a5bfb585a2eb4-1m-max"), "{slugs:?}");
        assert!(slugs.contains(&"fba68fed6b7e9ef8-1m-max"), "{slugs:?}");
        assert!(
            !slugs.iter().any(|slug| slug.ends_with("-off") && slug.starts_with("fba68")),
            "a Claude row must not advertise off: {slugs:?}"
        );
        assert!(slugs.contains(&"2d8a5bfb585a2eb4"), "{slugs:?}");
    }

    /// Runs one invocation and returns the first `InvocationId` payload's
    /// model name plus the message Cursor would render for the run, so a test
    /// can prove what the parent is told the child is running at.
    async fn run_ready_report(
        input: crate::model::ModelConfigInput,
        effort: &str,
    ) -> (Option<String>, Option<String>, String) {
        let store = retry_test_store().await;
        let row = store.create_model(&input).await.unwrap();
        // The bridge records what the provider publishes; a Go row is
        // OpenCode's flash card: a 1M window and off|low|high|max.
        store
            .set_reasoning_levels(&row.model_hash, crate::model::published::opencode_flash().as_deref())
            .await
            .unwrap();
        let task_model = format!("{}-1m-{effort}", row.model_hash);
        let models = configured_task_models(&store.visible_models().await.unwrap());
        let registry = InferenceRegistry::new(
            store,
            Arc::new(CapturingProvider {
                seen: Arc::new(std::sync::Mutex::new(Vec::new())),
            }),
            crate::api::cursor::beacon::RuntimeBeacon::headless(),
        );
        registry
            .append(
                "report-run",
                inf::RunInferenceClientMessage {
                    message: Some(inf::run_inference_client_message::Message::RunRequest(
                        inf::RunInferenceRunRequest {
                            conversation_id: "report-conversation".into(),
                            requested_model: Some(inf::InferenceRequestedModel {
                                model_id: task_model.clone(),
                                ..Default::default()
                            }),
                            subagent_type_name: Some("generalPurpose".into()),
                            ..Default::default()
                        },
                    )),
                },
            )
            .await
            .unwrap();
        let ready = registry
            .inner
            .sessions
            .lock()
            .await
            .get("report-run")
            .expect("session")
            .wait_run_ready()
            .await;
        let metadata = ready
            .and_then(|message| message.message)
            .and_then(|message| match message {
                inf::run_inference_server_message::Message::RunReady(ready) => {
                    ready.prompt_model_metadata
                }
                _ => None,
            });
        let resolved = metadata
            .as_ref()
            .and_then(|metadata| metadata.reasoning_effort.clone());
        let config = local_subagent_model_config(&models, &task_model);
        let advertised = config
            .models
            .iter()
            .find(|model| model.slug == task_model)
            .map(|model| model.slug.clone());
        (resolved, advertised, task_model)
    }

    /// Cursor routes on what RunReady reports. A child whose Task model names
    /// `max` must come back as `max`, or the parent's card and the provider
    /// disagree about the level.
    #[tokio::test]
    async fn run_ready_reports_the_level_the_child_model_names() {
        let (resolved, advertised, slug) =
            run_ready_report(go_row("DeepSeek V4.1 Flash"), "max").await;
        assert_eq!(
            advertised.as_deref(),
            Some(slug.as_str()),
            "the child's own model must be advertised by the catalogue it resolved against"
        );
        assert_eq!(
            resolved.as_deref(),
            Some("max"),
            "RunReady reported {resolved:?}, not the level the Task model named"
        );
    }

    /// The same child at the top of the native tool chain: Cursor's subagent
    /// catalogue is what makes a Task `model` slug legal, so a Task call for a
    /// Go row at `max` must find that exact slug there.
    #[test]
    fn a_task_call_can_name_the_max_slug_for_a_go_row() {
        let models = vec![task_model(
            "2d8a5bfb585a2eb4",
            "deepseek-v4.1-flash",
            "DeepSeek V4.1 Flash",
        )];
        let config = local_subagent_model_config(&models, "2d8a5bfb585a2eb4");
        let max = models[0].slug("max");
        assert_eq!(max, "2d8a5bfb585a2eb4-1m-max");
        assert!(
            config.models.iter().any(|model| model.slug == max),
            "Cursor rejects a Task model it cannot resolve: {max} is not in the catalogue"
        );
    }

    /// A row that answers once and then serves, or answers with a scripted
    /// body per attempt, is the shape every exhaustion proof below needs; the
    /// provider counts its own calls so a proof can assert that a cooling row
    /// was never called.
    struct CountingProvider {
        seen: Arc<std::sync::Mutex<Vec<(String, String)>>>,
        serve: Arc<dyn Fn(&str, &str) -> bool + Send + Sync>,
    }

    impl Provider for CountingProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            _cancellation: CancellationToken,
        ) -> ProviderStream {
            let model = invocation.request.model.model_id.clone();
            self.seen
                .lock()
                .unwrap()
                .push((model.clone(), invocation.call_id.clone()));
            if (self.serve)(&invocation.call_id, &model) {
                Box::pin(futures_util::stream::iter(vec![Ok::<ModelEvent, Error>(
                    ModelEvent::Done(crate::provider::FinishReason::Stop),
                )]))
            } else {
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(Error::Provider(
                        "OpenAI Chat 402 Payment Required: insufficient balance".into(),
                    ))
                }))
            }
        }
    }

    /// Owner, 2026-12-16: "Why would it divert to subq savant? that should not
    /// be an option/feature." Every DeepSeek account is out and another model
    /// (SubQ Savant) is configured and live: not one call goes to it. The turn
    /// holds for its own model and ends with the named reset.
    #[tokio::test]
    async fn an_exhausted_chain_never_switches_to_another_model() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        let go2 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 2)", 10)).await.unwrap();
        let other = store
            .create_model(&fallback_model_input_at(
                "https://opencode.ai/inference/go/openai/v1",
                "SubQ Savant 1.4 Free",
                "subq-savant-1.4-free",
            ))
            .await
            .unwrap();
        store
            .set_model_fallbacks(std::collections::BTreeMap::from([
                ("opencode.ai".to_string(), other.model_hash.clone()),
                (go1.model_hash.clone(), other.model_hash.clone()),
            ]))
            .await
            .unwrap();
        let health = Arc::new(crate::provider::RouteHealth::new());
        for row in [&go1, &go2] {
            health.refused(
                &row.model_hash,
                "OpenAI Chat 402 Payment Required: insufficient balance",
                crate::provider::unix_now_ms(),
            );
        }
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(CountingProvider {
                seen: seen.clone(),
                serve: Arc::new(|_, _| true),
            }),
            store,
            health,
        )
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming { cap: Duration::from_millis(200), recheck: Duration::from_millis(20) });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();

        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;

        let seen = seen.lock().unwrap().clone();
        assert!(seen.is_empty(), "no call, on any row and above all not on another model: {seen:?}");
        let Err(Error::Provider(message)) = events.last().expect("one terminal") else {
            panic!("the turn must end with the named reason: {events:?}");
        };
        assert!(message.starts_with(crate::provider::ALL_ROUTES_COOLING_PREFIX), "{message}");
        assert!(!message.contains("SubQ"), "{message}");
    }

    /// 2026-12-16: three subagents sat on "Planning next moves" for hours: a
    /// diverted turn re-sent a refused request to SubQ every two seconds. The
    /// divert is gone; this guards the remaining shape: one account out, the
    /// other live but refusing the request with a 400. The request is sent
    /// once and the turn ends with the provider's answer.
    #[tokio::test]
    async fn a_request_refusal_ends_the_turn_instead_of_resending_it() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        let go2 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 2)", 10)).await.unwrap();
        // The live shape: the chat's own account is out, another account of
        // the same model is live but refuses this request with a 400.
        let health = Arc::new(crate::provider::RouteHealth::new());
        health.refused(
            &go1.model_hash,
            "OpenAI Chat 402 Payment Required: insufficient balance",
            crate::provider::unix_now_ms(),
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        struct RefusesTheRequest {
            seen: Arc<std::sync::Mutex<Vec<String>>>,
        }
        impl Provider for RefusesTheRequest {
            fn stream(&self, invocation: ModelInvocation, _c: CancellationToken) -> ProviderStream {
                self.seen.lock().unwrap().push(invocation.request.model.model_id.clone());
                Box::pin(futures_util::stream::once(async {
                    Err::<ModelEvent, Error>(Error::Provider(
                        "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"Upstream request failed: [unsupported_value] Thinking cannot be disabled for this model.\",\"type\":\"server_error\"}}".into(),
                    ))
                }))
            }
        }
        let provider = PreEventRetryProvider::with_health(
            Arc::new(RefusesTheRequest { seen: seen.clone() }),
            store,
            health,
        )
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming { cap: Duration::from_secs(3), recheck: Duration::from_millis(20) });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();

        let events = tokio::time::timeout(
            Duration::from_secs(10),
            provider.stream(invocation, CancellationToken::new()).collect::<Vec<_>>(),
        )
        .await
        .expect("the turn must end, not spin");
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen, vec![go2.model_hash.clone()], "the refused request is sent once: {seen:?}");
        assert!(
            matches!(events.last(), Some(Err(Error::Provider(message))) if message.contains("Thinking cannot be disabled")),
            "the turn ends with the provider's own answer: {events:?}"
        );
    }

    #[tokio::test]
    async fn an_exhausted_chain_holds_then_serves_at_the_reset_without_a_rescue() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        let health = Arc::new(crate::provider::RouteHealth::new());
        // A real cooldown, but a short one: a cooldown can never be shorter
        // than ten seconds, so the hold is measurable and the proof is not a
        // fifteen-minute wait.
        let until = crate::provider::unix_now_ms() + 10_000;
        health.cool_until(
            &go1.model_hash,
            crate::provider::CooldownClass::Quota,
            until,
            "resets in 10s",
        );
        // The persisted table is the one the hold re-reads while it waits (it
        // is what survives a process); a `sqlite::memory:` pool gives each
        // connection its own empty schema, so this goes through the same store.
        store
            .set_route_cooldowns(health.persistable(crate::provider::unix_now_ms()))
            .await
            .unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(CountingProvider {
                seen: seen.clone(),
                serve: Arc::new(|_, _| true),
            }),
            store,
            health.clone(),
        )
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming {
            cap: Duration::from_secs(30),
            recheck: Duration::from_millis(50),
        });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();

        // The hold is bounded by the cooldown's real wall-clock instant, so the
        // proof waits the real ten seconds here: the hold's own cap is covered
        // by `a_capped_hold_ends_with_the_named_reason_and_no_call`.
        let events = tokio::time::timeout(
            Duration::from_secs(30),
            provider
                .stream(invocation, CancellationToken::new())
                .collect::<Vec<_>>(),
        )
        .await
        .expect("the hold must end once the reset passes");
        let seen = seen.lock().unwrap().clone();

        assert_eq!(
            seen,
            vec![(go1.model_hash.clone(), "call-1".to_string())],
            "the held row serves as soon as its cooldown ends: {seen:?}"
        );
        assert!(
            matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
            "the turn is served, not ended: {events:?}"
        );
        assert!(
            health
                .cooling(&go1.model_hash, crate::provider::unix_now_ms())
                .is_none(),
            "serving clears the cooldown"
        );
    }

    /// R3: a hold that reaches its cap ends with exactly the named, labelled
    /// message, spends no provider call, and never prints a hash or "(live)".
    /// The cap is millisecond-scale through the same seam the network hold
    /// uses, so the proof is the real hold loop and not a fifteen-minute wait.
    #[tokio::test]
    async fn a_capped_hold_ends_with_the_named_reason_and_no_call() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        let health = Arc::new(crate::provider::RouteHealth::new());
        // A cooldown far past the cap: a real 58 h reset is never held to its
        // end (contract `EXHAUSTION_HOLD_CAP_MS`).
        let now = crate::provider::unix_now_ms();
        health.cool_until(
            &go1.model_hash,
            crate::provider::CooldownClass::Quota,
            now + 58 * 60 * 60 * 1000,
            "OpenCode Go usage limit reached (resets in 58h)",
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(CountingProvider {
                seen: seen.clone(),
                serve: Arc::new(|_, _| true),
            }),
            store,
            health,
        )
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming {
            cap: Duration::from_millis(120),
            recheck: Duration::from_millis(20),
        });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();

        let started = tokio::time::Instant::now();
        let events = provider
            .stream(invocation, CancellationToken::new())
            .collect::<Vec<_>>()
            .await;

        assert!(
            started.elapsed() >= Duration::from_millis(100),
            "the turn is held for its cap, not ended at once: {:?}",
            started.elapsed()
        );
        assert!(
            seen.lock().unwrap().is_empty(),
            "a cooling row is never called: {:?}",
            seen.lock().unwrap()
        );
        assert_eq!(events.len(), 1, "exactly one outcome: {events:?}");
        let Err(Error::Provider(message)) = &events[0] else {
            panic!("the capped hold ends with the named reason: {events:?}");
        };
        assert!(
            message.starts_with(crate::provider::ALL_ROUTES_COOLING_PREFIX),
            "{message}"
        );
        assert!(
            message.contains("DeepSeek V4.1 Flash (Go 1) cooling until "),
            "{message}"
        );
        assert!(!message.contains(&go1.model_hash), "{message}");
        assert!(!message.contains("(live)"), "{message}");
        assert!(message.contains("Nothing was charged."), "{message}");
    }

    /// R3: Stop cancels an exhaustion hold at once, with no frame and no
    /// provider call.
    #[tokio::test]
    async fn a_client_stop_cancels_the_exhaustion_hold() {
        let store = retry_test_store().await;
        let go1 = store.create_model(&ordered_go("DeepSeek V4.1 Flash (Go 1)", 0)).await.unwrap();
        let health = Arc::new(crate::provider::RouteHealth::new());
        let now = crate::provider::unix_now_ms();
        health.cool_until(
            &go1.model_hash,
            crate::provider::CooldownClass::Quota,
            now + 58 * 60 * 60 * 1000,
            "OpenCode Go usage limit reached (resets in 58h)",
        );
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = PreEventRetryProvider::with_health(
            Arc::new(CountingProvider {
                seen: seen.clone(),
                serve: Arc::new(|_, _| true),
            }),
            store,
            health,
        )
        .with_network(crate::provider::NetworkWait::none())
        .with_hold_timing(HoldTiming {
            cap: Duration::from_secs(30),
            recheck: Duration::from_millis(50),
        });
        let mut invocation = retry_invocation();
        invocation.request.model.model_id = go1.model_hash.clone();
        let cancellation = CancellationToken::new();
        let mut events = provider.stream(invocation, cancellation.clone());

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(1), events.next())
                .await
                .is_err(),
            "a held turn emits no content frame"
        );
        cancellation.cancel();
        let ended = tokio::time::timeout(Duration::from_secs(2), events.next())
            .await
            .expect("Stop must wake the exhaustion hold")
            .is_none();
        assert!(ended, "a cancelled hold ends its stream without a frame");
        assert!(
            seen.lock().unwrap().is_empty(),
            "Stop spends no provider call: {:?}",
            seen.lock().unwrap()
        );
    }

    include!("routing_tests.rs");
}
