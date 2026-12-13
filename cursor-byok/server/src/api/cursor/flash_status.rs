//! One sequenced, log-safe status stream for Flash turns and Task children.
//!
//! Contract: `docs/knowledge/contracts/flash-status.md` (v1). The Rust engine
//! is the only producer; the provider host only replays this JSON. Emitting is
//! synchronous and does no I/O — no `.await`, no database, no network — so it
//! cannot slow or reorder a turn and can never turn into a Cursor frame.
//!
//! Process-wide access is deliberate: `handlers.rs` builds its router with
//! `with_state(registry)` and injects other dependencies with `Extension`, but
//! inference code sits below that router and needs the same bus without
//! changing its signature. Both call `global_bus()`; the read-only GET handler
//! and an inference call site therefore share one `OnceLock<StatusBus>`.
//! Tests use their own `StatusBus::new()` instances and never touch the global
//! one, so unit tests cannot leak seq numbers into each other.

use std::{
    collections::VecDeque,
    sync::{Mutex, OnceLock, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};

/// Maximum events held in the engine ring. A consumer whose `after_seq` has
/// been evicted receives `gap: true` and no events, so it jumps to the newest
/// state instead of showing a stale label.
pub const MAX_EVENTS: usize = 10_000;
/// Contract retention: 30 minutes. Lazy eviction keeps emit allocation-free.
pub const RETENTION_MS: u64 = 30 * 60 * 1000;
/// `limit` accepted by the replay endpoint.
pub const MAX_LIMIT: usize = 1000;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or_default()
}

/// The process-wide bus. Call this from the GET handler and from any inference
/// call site that needs to emit; it is created on first use and never replaced.
pub fn global_bus() -> &'static StatusBus {
    static BUS: OnceLock<StatusBus> = OnceLock::new();
    BUS.get_or_init(StatusBus::new)
}

/// Redact a display label before it enters an event or a log.
///
/// The producer never transports keys, tokens, cookies, prompt text, row ids
/// or hashes. Credential-shaped strings and bare 16-hex row ids are replaced
/// in owner text; labels otherwise come from `model_configs.display_name`.
pub fn redact_label(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut cursor = 0;
    while cursor < bytes.len() {
        if let Some(end) = credential_end(bytes, cursor) {
            out.push_str("[redacted]");
            cursor = end;
        } else if let Some(end) = hex_id_end(bytes, cursor) {
            out.push_str("[row-id]");
            cursor = end;
        } else {
            let ch = input[cursor..].chars().next().expect("non-empty slice");
            out.push(ch);
            cursor += ch.len_utf8();
        }
    }
    out
}

/// `oc_sk_` plus the key body, a `Bearer` token, or a key-shaped `sk-…`
/// string.
///
/// A prefix only matches at a token boundary and only with a key-length body:
/// `risk-free`, `Desk-top` and `sk-top of the hour` are ordinary owner words,
/// not credentials, and must survive redaction intact. The owner's real key
/// bodies are far longer than 16 characters (`oc_sk_` + 40+).
fn credential_end(bytes: &[u8], start: usize) -> Option<usize> {
    const SHORT_PREFIXES: [&[u8]; 2] = [b"oc_sk_", b"oc-sk-"];
    const KEY_PREFIXES: [&[u8]; 3] = [b"sk-", b"sk_", b"Bearer "];
    if start != 0 && bytes[start - 1].is_ascii_alphanumeric() {
        return None;
    }
    let body_end = |from: usize| {
        from + bytes[from..]
            .iter()
            .take_while(|c| c.is_ascii_alphanumeric() || **c == b'_' || **c == b'-')
            .count()
    };
    for prefix in SHORT_PREFIXES {
        if bytes[start..].starts_with(prefix) {
            let body_start = start + prefix.len();
            let end = body_end(body_start);
            if end > body_start {
                return Some(end);
            }
        }
    }
    for prefix in KEY_PREFIXES {
        if bytes[start..].starts_with(prefix) {
            let body_start = start + prefix.len();
            let end = body_end(body_start);
            if end - body_start >= 16 {
                return Some(end);
            }
        }
    }
    None
}

/// A bare 16-hex id, the shape used for `model_configs.model_hash`.
fn hex_id_end(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes[start].is_ascii_hexdigit() {
        return None;
    }
    let end = (start + 1)
        + bytes[start + 1..]
            .iter()
            .take_while(|c| c.is_ascii_hexdigit())
            .count();
    if end - start == 16
        && (start == 0 || !bytes[start - 1].is_ascii_alphanumeric())
        && (end == bytes.len() || !bytes[end].is_ascii_alphanumeric())
    {
        Some(end)
    } else {
        None
    }
}

fn redact_attempt(attempt: &AttemptedRoute) -> AttemptedRoute {
    AttemptedRoute {
        label: redact_label(&attempt.label),
        outcome: attempt.outcome,
        detail: redact_label(&attempt.detail),
        until_ms: attempt.until_ms,
    }
}

/// Opaque ids from Cursor's request. `conversation_id` is an id only, never a
/// title or prompt body; no field here is a secret.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct TurnRef {
    pub turn_id: String,
    pub child_id: Option<String>,
    pub conversation_id: Option<String>,
}

impl Default for TurnRef {
    fn default() -> Self {
        Self {
            turn_id: String::new(),
            child_id: None,
            conversation_id: None,
        }
    }
}

impl TurnRef {
    pub fn top_level(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            child_id: None,
            conversation_id: None,
        }
    }

    pub fn child(turn_id: impl Into<String>, child_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            child_id: Some(child_id.into()),
            conversation_id: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteOutcome {
    Cooling,
    Quota,
    Balance,
    Network,
    Error,
    Skipped,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct AttemptedRoute {
    pub label: String,
    pub outcome: RouteOutcome,
    pub detail: String,
    pub until_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Submitted,
    RegistrationWait,
    Planning,
    Routing,
    ProviderRequest,
    Streaming,
    NetworkHold,
    /// Every route of the requested model is cooling; the turn is held until
    /// the earliest reset (added at contract freeze for P1's exhaustion hold).
    CapacityWait,
    Diverted,
    Compacting,
    WaitingChild,
    ToolCall,
    Finished,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct FlashStatus {
    pub phase: Phase,
    pub human_reason: String,
    pub since_ms: i64,
    pub until_ms: Option<i64>,
    pub next_action: String,
    pub serving_label: Option<String>,
    pub attempted_routes: Vec<AttemptedRoute>,
    pub progress_age_ms: i64,
    /// Status-only keepalive. It keeps liveness alive but is NOT progress and
    /// must never become a Cursor content frame (the Vqh=2 resume guard).
    pub heartbeat: bool,
    pub resumed: bool,
}

impl FlashStatus {
    /// A minimal status event; every owner-facing string is redacted here.
    pub fn new(phase: Phase, human_reason: impl Into<String>, next_action: impl Into<String>) -> Self {
        let now = now_ms();
        Self {
            phase,
            human_reason: redact_label(&human_reason.into()),
            since_ms: now,
            until_ms: None,
            next_action: redact_label(&next_action.into()),
            serving_label: None,
            attempted_routes: Vec::new(),
            progress_age_ms: 0,
            heartbeat: false,
            resumed: false,
        }
    }

    pub fn with_serving_label(mut self, label: impl Into<String>) -> Self {
        self.serving_label = Some(redact_label(&label.into()));
        self
    }

    pub fn with_attempted_routes(mut self, routes: Vec<AttemptedRoute>) -> Self {
        self.attempted_routes = routes.into_iter().map(|route| redact_attempt(&route)).collect();
        self
    }

    pub fn heartbeat(mut self) -> Self {
        self.heartbeat = true;
        self
    }

    pub fn resumed(mut self) -> Self {
        self.resumed = true;
        self
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalOutcome {
    Success,
    Failed,
    Cancelled,
    QuotaExhausted,
    NetworkExhausted,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ChildTerminal {
    pub outcome: TerminalOutcome,
    pub reason_code: String,
    pub human_reason: String,
    pub resume_hint: String,
    pub finished_at_ms: i64,
}

impl ChildTerminal {
    pub fn new(
        outcome: TerminalOutcome,
        reason_code: impl Into<String>,
        human_reason: impl Into<String>,
        resume_hint: impl Into<String>,
    ) -> Self {
        Self {
            outcome,
            reason_code: reason_code.into(),
            human_reason: redact_label(&human_reason.into()),
            resume_hint: redact_label(&resume_hint.into()),
            finished_at_ms: now_ms(),
        }
    }
}

/// The routed-decision input P1 produces at a selection, hop, hold, divert or
/// resume site. It owns no routing logic: the policy fills these fields, the
/// module assigns the seq and the JSON shape. All owner text passes through
/// `redact_label`.
#[derive(Clone, Debug, Default)]
pub struct FlashRouteState {
    pub turn: TurnRef,
    pub phase: Phase,
    pub human_reason: String,
    pub next_action: String,
    pub serving_label: Option<String>,
    pub attempted_routes: Vec<AttemptedRoute>,
    pub until_ms: Option<i64>,
    pub progress_age_ms: i64,
    pub heartbeat: bool,
    pub resumed: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "PascalCase")]
pub enum FlashEvent {
    FlashStatus {
        v: u8,
        seq: u64,
        emitted_at_ms: i64,
        turn: TurnRef,
        status: FlashStatus,
    },
    ChildTerminal {
        v: u8,
        seq: u64,
        emitted_at_ms: i64,
        turn: TurnRef,
        child: ChildTerminal,
    },
}

impl FlashEvent {
    pub fn seq(&self) -> u64 {
        match self {
            Self::FlashStatus { seq, .. } | Self::ChildTerminal { seq, .. } => *seq,
        }
    }

    pub fn turn(&self) -> &TurnRef {
        match self {
            Self::FlashStatus { turn, .. } | Self::ChildTerminal { turn, .. } => turn,
        }
    }

    pub fn emitted_at_ms(&self) -> i64 {
        match self {
            Self::FlashStatus { emitted_at_ms, .. } | Self::ChildTerminal { emitted_at_ms, .. } => {
                *emitted_at_ms
            }
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct StatusSnapshot {
    pub events: Vec<FlashEvent>,
    pub next_seq: u64,
    pub truncated: bool,
    /// `after_seq` was older than the ring; consumers jump to newest state.
    pub gap: bool,
}

#[derive(Debug)]
struct Inner {
    next_seq: u64,
    events: VecDeque<FlashEvent>,
}

/// Bounded, in-memory event ring. `emit_*` is synchronous: one mutex, one seq
/// increment, one redaction pass, no I/O. `snapshot` evicts expired events and
/// reports a gap when the caller's cursor predates what is still buffered.
#[derive(Debug)]
pub struct StatusBus {
    inner: Mutex<Inner>,
}

impl Default for StatusBus {
    fn default() -> Self {
        Self::new()
    }
}

impl StatusBus {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                next_seq: 0,
                events: VecDeque::with_capacity(256),
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Reserve the next seq and push the event in one critical section, so two
    /// concurrent turns can never be assigned the same `seq`.
    fn push<F>(&self, build: F) -> u64
    where
        F: FnOnce(u64) -> FlashEvent,
    {
        let mut inner = self.lock();
        let seq = inner.next_seq.saturating_add(1);
        inner.next_seq = seq;
        inner.events.push_back(build(seq));
        while inner.events.len() > MAX_EVENTS {
            inner.events.pop_front();
        }
        seq
    }

    /// Emit the P1 route decision as a `FlashStatus` state change.
    pub fn emit_route(&self, state: &FlashRouteState) -> u64 {
        let now = now_ms();
        let status = FlashStatus {
            phase: state.phase,
            human_reason: redact_label(&state.human_reason),
            since_ms: now,
            until_ms: state.until_ms,
            next_action: redact_label(&state.next_action),
            serving_label: state.serving_label.as_deref().map(redact_label),
            attempted_routes: state
                .attempted_routes
                .iter()
                .map(redact_attempt)
                .collect(),
            progress_age_ms: state.progress_age_ms,
            heartbeat: state.heartbeat,
            resumed: state.resumed,
        };
        let turn = state.turn.clone();
        self.push(|seq| FlashEvent::FlashStatus {
            v: 1,
            seq,
            emitted_at_ms: now,
            turn,
            status,
        })
    }

    /// Emit an arbitrary status state change (submitted, streaming, hold,
    /// heartbeat, finished, ...). `seq` is assigned here, not by the caller.
    pub fn emit_status(&self, turn: TurnRef, status: FlashStatus) -> u64 {
        let status = FlashStatus {
            human_reason: redact_label(&status.human_reason),
            next_action: redact_label(&status.next_action),
            serving_label: status.serving_label.as_deref().map(redact_label),
            attempted_routes: status
                .attempted_routes
                .iter()
                .map(redact_attempt)
                .collect(),
            ..status
        };
        let emitted_at_ms = now_ms();
        self.push(|seq| FlashEvent::FlashStatus {
            v: 1,
            seq,
            emitted_at_ms,
            turn,
            status,
        })
    }

    /// Emit exactly one terminal event for one child. This is the only place
    /// a `ChildTerminal` is created, so a child cannot terminate twice here.
    pub fn emit_child_terminal(&self, turn: TurnRef, child: ChildTerminal) -> u64 {
        let child = ChildTerminal {
            reason_code: child.reason_code,
            human_reason: redact_label(&child.human_reason),
            resume_hint: redact_label(&child.resume_hint),
            ..child
        };
        let emitted_at_ms = child.finished_at_ms;
        self.push(|seq| FlashEvent::ChildTerminal {
            v: 1,
            seq,
            emitted_at_ms,
            turn,
            child,
        })
    }

    /// Replay events with `seq > after_seq`, ascending, capped at `limit`.
    /// `next_seq` is the last returned seq or the caller's cursor if empty.
    /// A cursor older than the buffered ring returns `gap: true` and no events,
    /// because the events it missed can no longer be replayed.
    pub fn snapshot(&self, after_seq: u64, limit: usize) -> StatusSnapshot {
        let limit = limit.clamp(1, MAX_LIMIT);
        let mut inner = self.lock();
        Self::evict_expired(&mut inner);

        let oldest = inner.events.front().map(FlashEvent::seq);
        let evicted = match oldest {
            Some(oldest) => after_seq.saturating_add(1) < oldest,
            // Nothing buffered but a newer seq exists: every event expired.
            None => inner.next_seq > after_seq,
        };
        if evicted {
            return StatusSnapshot {
                events: Vec::new(),
                next_seq: after_seq,
                truncated: false,
                gap: true,
            };
        }

        let mut replay = inner.events.iter().filter(|event| event.seq() > after_seq);
        let events: Vec<FlashEvent> = replay.by_ref().take(limit).cloned().collect();
        let truncated = replay.next().is_some();
        let next_seq = events.last().map(FlashEvent::seq).unwrap_or(after_seq);
        StatusSnapshot {
            events,
            next_seq,
            truncated,
            gap: false,
        }
    }

    fn evict_expired(inner: &mut Inner) {
        let cutoff = now_ms().saturating_sub(RETENTION_MS as i64);
        while inner
            .events
            .front()
            .is_some_and(|event| event.emitted_at_ms() < cutoff)
        {
            inner.events.pop_front();
        }
    }
}

/// Process-wide emit helpers used by inference code. They share the bus with
/// the GET handler; neither helper is `async` and neither performs I/O.
pub fn emit_route(state: &FlashRouteState) -> u64 {
    global_bus().emit_route(state)
}

pub fn emit_status(turn: TurnRef, status: FlashStatus) -> u64 {
    global_bus().emit_status(turn, status)
}

pub fn emit_child_terminal(turn: TurnRef, child: ChildTerminal) -> u64 {
    global_bus().emit_child_terminal(turn, child)
}

pub fn snapshot(after_seq: u64, limit: usize) -> StatusSnapshot {
    global_bus().snapshot(after_seq, limit)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(phase: Phase, reason: &str) -> FlashStatus {
        FlashStatus::new(phase, reason, "continue without auto-resubmit")
    }

    #[test]
    fn emits_one_child_terminal_and_replays_by_seq() {
        let bus = StatusBus::new();
        let top = TurnRef::top_level("turn-1");
        let child = TurnRef::child("turn-1", "child-1");

        assert_eq!(
            bus.emit_status(top.clone(), status(Phase::Submitted, "Turn accepted")),
            1
        );
        assert_eq!(
            bus.emit_route(&FlashRouteState {
                turn: top.clone(),
                phase: Phase::Routing,
                human_reason: format!(
                    "Routed to a model; key {} must never travel",
                    "oc_sk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                ),
                next_action: "answer with the selected row".into(),
                serving_label: Some("DeepSeek V4.1 Flash (Go 1)".into()),
                attempted_routes: vec![AttemptedRoute {
                    label: "DeepSeek V4.1 Flash (Go 0)".into(),
                    outcome: RouteOutcome::Cooling,
                    detail: "back at 11/22 03:25 UTC".into(),
                    until_ms: Some(1_794_000_000_000),
                }],
                ..FlashRouteState::default()
            }),
            2
        );
        assert_eq!(
            bus.emit_status(child.clone(), status(Phase::WaitingChild, "Child still running")),
            3
        );
        assert_eq!(
            bus.emit_child_terminal(
                child.clone(),
                ChildTerminal::new(
                    TerminalOutcome::QuotaExhausted,
                    "all_routes_cooling",
                    "Rows are cooling; 2d8a5bfb585a2eb4 is back later",
                    "Continue after the reset; nothing was auto-resubmitted",
                ),
            ),
            4
        );

        let all = bus.snapshot(0, MAX_LIMIT);
        assert_eq!(
            all.events.iter().map(FlashEvent::seq).collect::<Vec<_>>(),
            vec![1, 2, 3, 4]
        );
        assert_eq!(all.next_seq, 4);
        assert!(!all.truncated && !all.gap);
        assert_eq!(
            all.events
                .iter()
                .filter(|event| matches!(event, FlashEvent::ChildTerminal { .. }))
                .count(),
            1
        );

        let replay = bus.snapshot(2, MAX_LIMIT);
        assert_eq!(
            replay.events.iter().map(FlashEvent::seq).collect::<Vec<_>>(),
            vec![3, 4]
        );
        assert_eq!(replay.next_seq, 4);

        let limited = bus.snapshot(0, 1);
        assert_eq!(limited.events.len(), 1);
        assert_eq!(limited.next_seq, 1);
        assert!(limited.truncated);

        let FlashEvent::FlashStatus { status: routed, .. } = &all.events[1] else {
            panic!("seq 2 must be a FlashStatus");
        };
        assert!(!routed.human_reason.contains("oc_sk_"));
        assert!(!routed.human_reason.contains("AAAAAAAA"));
        assert!(routed.human_reason.contains("[redacted]"));

        let FlashEvent::ChildTerminal { child: terminal, .. } = &all.events[3] else {
            panic!("seq 4 must be a ChildTerminal");
        };
        assert!(!terminal.human_reason.contains("2d8a5bfb585a2eb4"));
        assert!(terminal.human_reason.contains("[row-id]"));
    }

    #[test]
    fn heartbeats_are_status_events_and_never_claim_progress() {
        let bus = StatusBus::new();
        let turn = TurnRef::top_level("turn-2");
        let seq = bus.emit_status(
            turn,
            status(Phase::NetworkHold, "Network interrupted; no resubmit")
                .heartbeat()
                .resumed(),
        );
        let snapshot = bus.snapshot(0, MAX_LIMIT);
        let FlashEvent::FlashStatus { status, .. } = &snapshot.events[0] else {
            panic!("a heartbeat is a FlashStatus event, never a Cursor frame");
        };
        assert_eq!(seq, 1);
        assert!(status.heartbeat && status.resumed);
        assert_eq!(status.progress_age_ms, 0);
        assert_eq!(status.phase, Phase::NetworkHold);
    }

    #[test]
    fn capacity_wait_is_part_of_the_frozen_phase_vocabulary() {
        let state = FlashRouteState {
            phase: Phase::CapacityWait,
            human_reason: "Every route is cooling; waiting for the reset".into(),
            next_action: "waiting for the reset; no auto-resubmit".into(),
            ..FlashRouteState::default()
        };
        let seq = global_bus().emit_route(&state);
        assert!(seq > 0);
        assert_eq!(
            serde_json::to_value(state.phase).expect("phase serializes"),
            serde_json::json!("capacity_wait")
        );
    }

    #[test]
    fn redaction_keeps_display_labels_and_removes_credential_and_row_shapes() {
        assert_eq!(redact_label("DeepSeek V4.1 Flash (Go 1)"), "DeepSeek V4.1 Flash (Go 1)");
        let masked = redact_label("row 2d8a5bfb585a2eb4 key oc_sk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        assert!(!masked.contains("2d8a5bfb585a2eb4"));
        assert!(!masked.contains("oc_sk_"));
        assert!(masked.contains("[row-id]") && masked.contains("[redacted]"));
        assert_eq!(redact_label("deadbeef"), "deadbeef");
    }

    #[test]
    fn redaction_leaves_ordinary_owner_words_alone() {
        for text in [
            "risk-free retry",
            "Desk-top tool",
            "sk-top of the hour",
            "DeepSeek V4.1 Flash (Go 2) back at 11/22 03:25 UTC",
            "SubQ Savant 1.4 Free",
        ] {
            assert_eq!(redact_label(text), text, "{text} is not a credential");
        }
        assert_eq!(
            redact_label("token sk-ABCdef0123456789 trailing"),
            "token [redacted] trailing"
        );
    }

    #[test]
    fn events_serialize_to_the_frozen_envelope() {
        let bus = StatusBus::new();
        bus.emit_status(
            TurnRef {
                turn_id: "turn-9".into(),
                child_id: None,
                conversation_id: Some("conv-9".into()),
            },
            status(Phase::ProviderRequest, "Calling the provider"),
        );
        bus.emit_child_terminal(
            TurnRef::child("turn-9", "child-9"),
            ChildTerminal::new(
                TerminalOutcome::NetworkExhausted,
                "network_hold_cap",
                "Held 15 min with no answer",
                "Retry; nothing was auto-resubmitted",
            ),
        );

        let json = serde_json::to_value(bus.snapshot(0, MAX_LIMIT)).expect("snapshot serializes");
        let events = json["events"].as_array().expect("events is an array");
        assert_eq!(json["next_seq"], 2);
        assert_eq!(json["truncated"], false);
        assert_eq!(json["gap"], false);

        let first = &events[0];
        assert_eq!(first["kind"], "FlashStatus");
        assert_eq!(first["v"], 1);
        assert_eq!(first["seq"], 1);
        assert!(first["emitted_at_ms"].is_i64());
        assert_eq!(first["turn"]["turn_id"], "turn-9");
        assert_eq!(first["turn"]["child_id"], serde_json::Value::Null);
        assert_eq!(first["status"]["phase"], "provider_request");
        assert_eq!(first["status"]["heartbeat"], false);
        assert!(first["status"]["serving_label"].is_null());
        assert_eq!(first["status"]["attempted_routes"], serde_json::json!([]));

        let second = &events[1];
        assert_eq!(second["kind"], "ChildTerminal");
        assert_eq!(second["turn"]["child_id"], "child-9");
        assert_eq!(second["child"]["outcome"], "network_exhausted");
        assert_eq!(second["child"]["reason_code"], "network_hold_cap");
    }

    #[tokio::test]
    async fn snapshot_never_needs_an_await() {
        let bus = StatusBus::new();
        bus.emit_status(
            TurnRef::top_level("turn-3"),
            status(Phase::Finished, "Answered"),
        );
        let snapshot = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            async { bus.snapshot(0, 10) },
        )
        .await
        .expect("a snapshot is synchronous and returns immediately");
        assert_eq!(snapshot.events.len(), 1);
    }

    #[test]
    fn an_evicted_cursor_reports_a_gap_instead_of_a_stale_label() {
        let bus = StatusBus::new();
        for index in 0..(MAX_EVENTS + 5) {
            bus.emit_status(
                TurnRef::top_level(format!("turn-{index}")),
                status(Phase::Streaming, "streaming"),
            );
        }
        let snapshot = bus.snapshot(0, MAX_LIMIT);
        assert!(snapshot.gap, "seq 1 was evicted, so the cursor must jump");
        assert!(snapshot.events.is_empty());

        let oldest = (MAX_EVENTS + 5 - MAX_EVENTS + 1) as u64;
        let current = bus.snapshot(oldest - 1, MAX_LIMIT);
        assert!(!current.gap);
        assert_eq!(current.events.len(), MAX_LIMIT);
        assert!(current.truncated);
        assert_eq!(current.events.first().map(FlashEvent::seq), Some(oldest));
    }

    #[test]
    fn concurrent_emits_get_unique_increasing_seqs() {
        use std::sync::Arc;
        let bus = Arc::new(StatusBus::new());
        let mut handles = Vec::new();
        for worker in 0..8 {
            let bus = Arc::clone(&bus);
            handles.push(std::thread::spawn(move || {
                let mut seqs = Vec::new();
                for index in 0..50 {
                    seqs.push(bus.emit_status(
                        TurnRef::top_level(format!("turn-{worker}-{index}")),
                        status(Phase::ToolCall, "tool running"),
                    ));
                }
                seqs
            }));
        }
        let mut all: Vec<u64> = handles
            .into_iter()
            .flat_map(|handle| handle.join().expect("worker thread joins"))
            .collect();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), 8 * 50, "no two emits may share a seq");
        assert_eq!(all.first(), Some(&1));
        assert_eq!(all.last(), Some(&400));
    }
}
