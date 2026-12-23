fn keyed_go(name: &str, order: i64) -> crate::model::ModelConfigInput {
    let mut row = ordered_go(name, order);
    row.api_key = format!("key-{name}");
    row
}

fn invocation_for(model: &str) -> ModelInvocation {
    let mut invocation = retry_invocation();
    invocation.request.model.model_id = model.to_owned();
    invocation
}

const SHORT_HOLD: HoldTiming = HoldTiming {
    cap: Duration::from_millis(1500),
    recheck: Duration::from_millis(20),
};

const GO_402: &str = "OpenAI Chat 402 Payment Required: {\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your OpenCode Go limit is used up. Use balance is on, but your balance is empty. Add balance at https://opencode.ai/console/org/billing?credits=1 to keep going, or wait until the limit resets.\"}}";
const DIRECT_402: &str = "OpenAI Chat 402 Payment Required: {\"error\":{\"message\":\"Insufficient Balance (request_id: d080a844)\",\"type\":\"insufficient_balance_error\",\"param\":null,\"code\":\"invalid_request_error\"}}";

#[tokio::test]
async fn the_real_go_402_moves_to_the_next_account() {
    let store = retry_test_store().await;
    let go1 = store.create_model(&keyed_go("Go 1", 0)).await.unwrap();
    let go2 = store.create_model(&keyed_go("Go 2", 10)).await.unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let dry = go1.model_hash.clone();
    let provider = PreEventRetryProvider::new(
        Arc::new(PhasedProvider {
            seen: seen.clone(),
            script: Arc::new(move |_, model| if model == dry { Phase::Refuse(GO_402) } else { Phase::Serve }),
        }),
        store,
    )
    .with_network(crate::provider::NetworkWait::none());
    let events = provider
        .stream(invocation_for(&go1.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    let kinds = [GO_402, DIRECT_402]
        .map(|body| crate::provider::classify_failure(&Error::Provider(body.into()), None, None, "row").kind);
    assert_eq!(
        served_model(&seen.lock().unwrap()),
        Some(go2.model_hash),
        "Go 2 is live and must serve; kinds={kinds:?} events={events:?}"
    );
}

#[tokio::test]
async fn a_metered_out_row_is_probed_or_waited_for() {
    let store = retry_test_store().await;
    let go1 = store.create_model(&keyed_go("Go 1", 0)).await.unwrap();
    let go2 = store.create_model(&keyed_go("Go 2", 10)).await.unwrap();
    let now = crate::provider::unix_now_ms();
    let health = Arc::new(crate::provider::RouteHealth::new());
    for row in [&go1, &go2] {
        health.cool_until(&row.model_hash, crate::provider::CooldownClass::Quota, now + 600_000, "meter: monthly 100%");
    }
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let provider = PreEventRetryProvider::with_health(
        Arc::new(CountingProvider { seen: seen.clone(), serve: Arc::new(|_, _| true) }),
        store,
        health,
    )
    .with_network(crate::provider::NetworkWait::none())
    .with_hold_timing(SHORT_HOLD);
    let started = std::time::Instant::now();
    let events = provider
        .stream(invocation_for(&go1.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    let waited = started.elapsed();
    let calls = seen.lock().unwrap().len();
    assert!(
        calls > 0 || waited >= Duration::from_millis(1400),
        "neither probed nor held: calls={calls} waited={waited:?} events={events:?}"
    );
}

#[tokio::test]
async fn a_meter_that_says_available_beats_the_saved_meter_cooldown() {
    let store = retry_test_store().await;
    let go1 = store.create_model(&keyed_go("Go 1", 0)).await.unwrap();
    let now = crate::provider::unix_now_ms();
    store
        .set_route_cooldowns(std::collections::BTreeMap::from([(
            go1.model_hash.clone(),
            crate::store::PersistedCooldown {
                class: "quota".into(),
                until_ms: now + 10 * 24 * 3_600_000,
                message: "meter: monthly 100% rate-limited".into(),
                source: "meter".into(),
                probes: false,
            },
        )]))
        .await
        .unwrap();
    let meters = Arc::new(crate::provider::Meters::new());
    meters.record(
        &go1.model_hash,
        crate::provider::parse_meter(
            crate::provider::MeterKind::Go,
            &serde_json::json!({"usage": {"monthly": {"status": "ok", "percent": 3.0}}}),
            now,
        )
        .unwrap(),
    );
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let provider = PreEventRetryProvider::with_health(
        Arc::new(CountingProvider { seen: seen.clone(), serve: Arc::new(|_, _| true) }),
        store,
        Arc::new(crate::provider::RouteHealth::new()),
    )
    .with_meters(meters)
    .with_network(crate::provider::NetworkWait::none())
    .with_hold_timing(SHORT_HOLD);
    let events = provider
        .stream(invocation_for(&go1.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    assert_eq!(seen.lock().unwrap().len(), 1, "the account has 97% left and must be called: {events:?}");
}

/// Answers after 5 ms, so the runtime's timers keep running.
struct FakeUpstreamFault(Arc<std::sync::atomic::AtomicUsize>);

impl Provider for FakeUpstreamFault {
    fn stream(&self, _invocation: ModelInvocation, _c: CancellationToken) -> ProviderStream {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(futures_util::stream::once(async {
            tokio::time::sleep(Duration::from_millis(5)).await;
            Err::<ModelEvent, Error>(Error::Provider(
                "OpenAI Chat 400 Bad Request: {\"error\":{\"message\":\"Upstream request failed: [unsupported_value] Thinking cannot be disabled for this model.\",\"type\":\"server_error\"}}".into(),
            ))
        }))
    }
}

#[tokio::test]
async fn a_refused_request_is_not_resent_in_a_loop() {
    let store = retry_test_store().await;
    let go1 = store.create_model(&keyed_go("Go 1 (live)", 0)).await.unwrap();
    let go2 = store.create_model(&keyed_go("Go 2 (out)", 10)).await.unwrap();
    let health = Arc::new(crate::provider::RouteHealth::new());
    health.refused(
        &go2.model_hash,
        "OpenAI Chat 402 Payment Required: insufficient balance",
        crate::provider::unix_now_ms(),
    );
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let provider = PreEventRetryProvider::with_health(Arc::new(FakeUpstreamFault(calls.clone())), store, health)
        .with_network(crate::provider::NetworkWait::none());
    let ended = tokio::time::timeout(
        Duration::from_secs(3),
        provider
            .stream(invocation_for(&go1.model_hash), CancellationToken::new())
            .collect::<Vec<_>>(),
    )
    .await;
    let calls = calls.load(std::sync::atomic::Ordering::SeqCst);
    assert!(calls <= 3, "sent {calls} times in 3 s; turn ended={}", ended.is_ok());
}

#[tokio::test]
async fn the_fifth_account_is_reached() {
    let store = retry_test_store().await;
    let mut rows = Vec::new();
    for index in 0..5 {
        rows.push(store.create_model(&keyed_go(&format!("Go {}", index + 1), index)).await.unwrap().model_hash);
    }
    let live = rows[4].clone();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let provider = PreEventRetryProvider::new(
        Arc::new(CountingProvider { seen: seen.clone(), serve: Arc::new(move |_, model| model == live) }),
        store,
    )
    .with_network(crate::provider::NetworkWait::none())
    .with_hold_timing(SHORT_HOLD);
    let events = provider
        .stream(invocation_for(&rows[0]), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    assert!(
        matches!(events.last(), Some(Ok(ModelEvent::Done(_)))),
        "Go 5 is live; {} rows were tried: {events:?}",
        seen.lock().unwrap().len()
    );
}

/// HTTP 200, then an error event before any content.
struct FakeStartThenError {
    broken: String,
    seen: Arc<std::sync::Mutex<Vec<String>>>,
}

impl Provider for FakeStartThenError {
    fn stream(&self, invocation: ModelInvocation, _c: CancellationToken) -> ProviderStream {
        let model = invocation.request.model.model_id.clone();
        self.seen.lock().unwrap().push(model.clone());
        let start = Ok(ModelEvent::Start { model_call_id: invocation.call_id.clone() });
        Box::pin(futures_util::stream::iter(if model == self.broken {
            vec![start, Err(Error::Provider("OpenAI Chat error: Upstream request failed: [model_backend_error] The model is temporarily unavailable".into()))]
        } else {
            vec![start, Ok(ModelEvent::TextDelta("hi".into())), Ok(ModelEvent::Done(crate::provider::FinishReason::Stop))]
        }))
    }
}

#[tokio::test]
async fn an_error_before_any_content_still_moves_to_the_next_account() {
    let store = retry_test_store().await;
    let go1 = store.create_model(&keyed_go("Go 1", 0)).await.unwrap();
    let go2 = store.create_model(&keyed_go("Go 2", 10)).await.unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let provider = PreEventRetryProvider::new(
        Arc::new(FakeStartThenError { broken: go1.model_hash.clone(), seen: seen.clone() }),
        store,
    )
    .with_network(crate::provider::NetworkWait::none());
    let events = provider
        .stream(invocation_for(&go1.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    assert_eq!(
        seen.lock().unwrap().last(),
        Some(&go2.model_hash),
        "no content was shown, so Go 2 can answer: {events:?}"
    );
}

struct FakeEvents(Vec<ModelEvent>);

impl Provider for FakeEvents {
    fn stream(&self, _invocation: ModelInvocation, _c: CancellationToken) -> ProviderStream {
        Box::pin(futures_util::stream::iter(self.0.clone().into_iter().map(Ok).collect::<Vec<_>>()))
    }
}

fn client_message(message: inf::run_inference_client_message::Message) -> inf::RunInferenceClientMessage {
    inf::RunInferenceClientMessage { message: Some(message) }
}

async fn registry_for(provider: Arc<dyn Provider>, id: &str) -> (InferenceRegistry, String) {
    let store = retry_test_store().await;
    let mut row = fallback_model_input_at("http://127.0.0.1:1", "Only row", "only-model");
    row.hidden = false;
    let row = store.create_model(&row).await.unwrap().model_hash;
    let registry = InferenceRegistry::new(store, provider, crate::api::cursor::beacon::RuntimeBeacon::headless());
    registry
        .append(
            id,
            client_message(inf::run_inference_client_message::Message::RunRequest(inf::RunInferenceRunRequest {
                conversation_id: format!("conversation-{id}"),
                requested_model: Some(inf::InferenceRequestedModel { model_id: row.clone(), ..Default::default() }),
                ..Default::default()
            })),
        )
        .await
        .unwrap();
    (registry, row)
}

async fn invoke_on(registry: &InferenceRegistry, id: &str, row: &str, invocation: &str) {
    let mut request = inf::InferenceStreamRequest { model_id: Some(row.into()), ..Default::default() };
    request.messages.push(text_message(0, "hello".into()));
    registry
        .append(
            id,
            client_message(inf::run_inference_client_message::Message::InvokeModel(inf::RunInferenceInvokeModel {
                invocation_id: invocation.into(),
                request: Some(request),
                ..Default::default()
            })),
        )
        .await
        .unwrap();
}

/// Everything Cursor receives up to the end of the invocation.
async fn until_end(
    events: &mut broadcast::Receiver<SessionEvent>,
) -> (Vec<inf::inference_stream_response::Response>, Option<inf::RunInferenceInvocationError>) {
    let mut frames = Vec::new();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv()).await.expect("ends").expect("open");
        let SessionEvent::Message(message) = event else { return (frames, None) };
        match message.message {
            Some(inf::run_inference_server_message::Message::InvocationEnd(end)) => return (frames, end.error),
            Some(inf::run_inference_server_message::Message::InvocationResponse(response)) => {
                frames.extend(response.response.and_then(|response| response.response));
            }
            _ => {}
        }
    }
}

fn text_of(frames: &[inf::inference_stream_response::Response]) -> String {
    frames
        .iter()
        .filter_map(|frame| match frame {
            inf::inference_stream_response::Response::TextPart(part) => Some(part.text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn an_answer_cut_by_the_output_limit_is_not_reported_as_finished() {
    let provider = FakeEvents(vec![
        ModelEvent::TextDelta("The three causes are: first, the".into()),
        ModelEvent::Done(crate::provider::FinishReason::Length),
    ]);
    let (registry, row) = registry_for(Arc::new(provider), "length").await;
    let mut events = registry.events_for_test("length").await;
    invoke_on(&registry, "length", &row, "length-0").await;
    let (frames, error) = until_end(&mut events).await;
    let told = error.is_some()
        || frames.iter().any(|frame| {
            matches!(frame, inf::inference_stream_response::Response::Error(error) if error.is_output_token_limit_error)
        });
    assert!(told, "Cursor got a clean end for a cut answer: text={:?} error={error:?}", text_of(&frames));
}

#[tokio::test]
async fn a_tool_call_cut_by_the_output_limit_is_not_sent_as_complete() {
    let provider = FakeEvents(vec![
        ModelEvent::ToolCallStart { index: 0, call_id: "w1".into(), name: "Write".into() },
        ModelEvent::ToolCallArgumentsDelta { index: 0, delta: "{\"path\":\"a.rs\",\"contents\":\"fn ma".into() },
        ModelEvent::ToolCallEnd { index: 0 },
        ModelEvent::Done(crate::provider::FinishReason::Length),
    ]);
    let (registry, row) = registry_for(Arc::new(provider), "length-tool").await;
    let mut events = registry.events_for_test("length-tool").await;
    invoke_on(&registry, "length-tool", &row, "length-tool-0").await;
    let (frames, error) = until_end(&mut events).await;
    let complete = frames
        .iter()
        .filter_map(|frame| match frame {
            inf::inference_stream_response::Response::ToolCallPart(part) if part.is_complete => Some(part.args.clone()),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(
        complete.iter().all(|args| serde_json::from_str::<serde_json::Value>(args).is_ok()),
        "a half-written call was marked complete: {complete:?} error={error:?}"
    );
}

#[tokio::test]
async fn an_outage_behind_the_local_bridge_is_held_like_any_outage() {
    let store = retry_test_store().await;
    let row = store
        .create_model(&fallback_model_input_at("http://127.0.0.1:8771", "Opus 5.6", "claude-opus-5-6"))
        .await
        .unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let provider = PreEventRetryProvider::new(
        Arc::new(PhasedProvider {
            seen: seen.clone(),
            script: Arc::new(|call, _| {
                if call == "call-1" {
                    Phase::Refuse("Anthropic 502 Bad Gateway: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"fetch failed\"}}")
                } else {
                    Phase::Serve
                }
            }),
        }),
        store,
    )
    .with_network(
        crate::provider::NetworkWait::driven(Duration::from_secs(5), crate::provider::Probe::from_fn(|_| async { true }))
            .with_delays(Duration::from_millis(10), Duration::from_millis(20)),
    );
    let events = provider
        .stream(invocation_for(&row.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    assert!(matches!(events.last(), Some(Ok(ModelEvent::Done(_)))), "the turn died on a blip: {events:?}");
}

#[tokio::test]
async fn a_refusal_whose_request_id_spells_tls_is_not_an_outage() {
    let store = retry_test_store().await;
    let row = store
        .create_model(&fallback_model_input_at("http://127.0.0.1:8771", "Opus 5.6", "claude-opus-5-6"))
        .await
        .unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let provider = PreEventRetryProvider::new(
        Arc::new(PhasedProvider {
            seen: seen.clone(),
            script: Arc::new(|_, _| {
                Phase::Refuse("Anthropic 502 Bad Gateway: {\"type\":\"error\",\"error\":{\"type\":\"api_error\",\"message\":\"Claude Messages API refused (400): prompt is too long: 1150262 tokens > 1000000 maximum, request_id: req_011ChGtLs4\"}}")
            }),
        }),
        store,
    )
    .with_network(
        crate::provider::NetworkWait::driven(Duration::from_millis(400), crate::provider::Probe::from_fn(|_| async { true }))
            .with_delays(Duration::from_millis(10), Duration::from_millis(20)),
    );
    let events = provider
        .stream(invocation_for(&row.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    assert_eq!(seen.lock().unwrap().len(), 1, "the refused prompt was resent: {events:?}");
}

/// "one", 300 ms of silence, " two", done. Stops when cancelled.
struct FakeSlow(Arc<std::sync::atomic::AtomicUsize>);

impl Provider for FakeSlow {
    fn stream(&self, _invocation: ModelInvocation, cancellation: CancellationToken) -> ProviderStream {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Box::pin(async_stream::stream! {
            yield Ok(ModelEvent::TextDelta("one".into()));
            tokio::select! {
                _ = cancellation.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_millis(300)) => {}
            }
            yield Ok(ModelEvent::TextDelta(" two".into()));
            yield Ok(ModelEvent::Done(crate::provider::FinishReason::Stop));
        })
    }
}

fn cancel_message(invocation: &str) -> inf::RunInferenceClientMessage {
    client_message(inf::run_inference_client_message::Message::CancelInvocation(inf::RunInferenceCancelInvocation {
        invocation_id: invocation.into(),
        ..Default::default()
    }))
}

#[tokio::test]
async fn a_late_cancel_for_an_old_invocation_leaves_the_new_one_running() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (registry, row) = registry_for(Arc::new(FakeSlow(calls)), "late").await;
    let mut events = registry.events_for_test("late").await;
    invoke_on(&registry, "late", &row, "late-2").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    registry.append("late", cancel_message("late-1")).await.unwrap();
    let (frames, error) = until_end(&mut events).await;
    assert_eq!(text_of(&frames), "one two", "late-1 was cancelled, not late-2; error={error:?}");
}

#[tokio::test]
async fn a_cancel_that_arrives_before_the_provider_call_stops_it() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (registry, row) = registry_for(Arc::new(FakeSlow(calls.clone())), "early").await;
    let session = registry.get_or_create("early").await;
    let gate = session.invoke_gate.lock().await;
    invoke_on(&registry, "early", &row, "early-1").await;
    registry.append("early", cancel_message("early-1")).await.unwrap();
    drop(gate);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0, "a stopped invocation still called the provider");
}

#[tokio::test]
async fn closing_the_old_stream_after_a_reconnect_keeps_the_answer_running() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (registry, row) = registry_for(Arc::new(FakeSlow(calls)), "again").await;
    let mut events = registry.events_for_test("again").await;
    let mut first = stream(&registry, "again").await.unwrap().into_body().into_data_stream();
    first.next().await.unwrap().unwrap();
    invoke_on(&registry, "again", &row, "again-1").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let mut second = stream(&registry, "again").await.unwrap().into_body().into_data_stream();
    second.next().await.unwrap().unwrap();
    drop(first);
    let (frames, error) = until_end(&mut events).await;
    assert_eq!(text_of(&frames), "one two", "the second stream is still reading; error={error:?}");
}

#[tokio::test]
async fn a_dropped_stream_releases_its_session() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (registry, _) = registry_for(Arc::new(FakeSlow(calls)), "gone").await;
    let mut body = stream(&registry, "gone").await.unwrap().into_body().into_data_stream();
    body.next().await.unwrap().unwrap();
    drop(body);
    registry
        .append(
            "gone",
            client_message(inf::run_inference_client_message::Message::FinishRun(inf::RunInferenceFinishRun {
                turn_completed: Some(true),
                aborted: true,
            })),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!registry.contains("gone").await, "stream closed and run finished, but the session is still held");
}

#[tokio::test]
async fn each_attempt_keeps_its_own_call_record() {
    let store = retry_test_store().await;
    let go1 = store.create_model(&keyed_go("Go 1", 0)).await.unwrap();
    let go2 = store.create_model(&keyed_go("Go 2", 10)).await.unwrap();
    let health = Arc::new(crate::provider::RouteHealth::new());
    health.refused(
        &go2.model_hash,
        "OpenAI Chat 429 Too Many Requests: GoUsageLimitError usage limit reached, resets in 10s",
        crate::provider::unix_now_ms() - 2_000,
    );
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let live = go2.model_hash.clone();
    let provider = PreEventRetryProvider::with_health(
        Arc::new(CountingProvider { seen: seen.clone(), serve: Arc::new(move |_, model| model == live) }),
        store.clone(),
        health,
    )
    .with_network(crate::provider::NetworkWait::none())
    .with_hold_timing(HoldTiming { cap: Duration::from_secs(12), recheck: Duration::from_millis(20) });
    provider
        .stream(invocation_for(&go1.model_hash), CancellationToken::new())
        .collect::<Vec<_>>()
        .await;
    let seen = seen.lock().unwrap().clone();
    // What the recorder writes for exactly those attempts.
    for (index, (model, call)) in seen.iter().enumerate() {
        store
            .start_llm_call(&crate::model::NewLlmCall {
                call_id: call.clone(),
                run_id: "run".into(),
                conversation_id: "conversation".into(),
                provider_call_index: 0,
                model_hash: model.clone(),
                provider_type: crate::model::ProviderType::OpenAiChat,
                provider_url: String::new(),
                request_type: crate::model::ProviderType::OpenAiChat,
                request_url: String::new(),
                model_id: "deepseek-v4.1-flash".into(),
                display_name: String::new(),
                reasoning_effort: None,
                fast: false,
                message_count: 0,
                tool_count: 0,
                detailed: false,
            })
            .await
            .unwrap();
        let status = if index + 1 == seen.len() { "completed" } else { "error" };
        store.finish_llm_call(call, status, None, 1, None, None).await.unwrap();
    }
    assert_eq!(
        store.answered_route("call-1").await.unwrap(),
        Some(go2.model_hash.clone()),
        "Go 2 answered, but the record names another row; attempts={seen:?}"
    );
}

#[tokio::test]
async fn malformed_arguments_of_a_finished_call_still_reach_cursor() {
    let provider = FakeEvents(vec![
        ModelEvent::ToolCallStart { index: 0, call_id: "r1".into(), name: "Read".into() },
        ModelEvent::ToolCallArgumentsDelta { index: 0, delta: "{\"path\": a.rs}".into() },
        ModelEvent::ToolCallEnd { index: 0 },
        ModelEvent::Done(crate::provider::FinishReason::ToolUse),
    ]);
    let (registry, row) = registry_for(Arc::new(provider), "malformed").await;
    let mut events = registry.events_for_test("malformed").await;
    invoke_on(&registry, "malformed", &row, "malformed-0").await;
    let (frames, error) = until_end(&mut events).await;
    let finished = frames
        .iter()
        .filter(|frame| matches!(frame, inf::inference_stream_response::Response::ToolCallPart(part) if part.is_complete))
        .count();
    assert_eq!(finished, 1, "Cursor never learned the call was made; error={error:?}");
}

#[tokio::test]
async fn a_session_nobody_has_read_for_an_hour_is_dropped() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let (registry, _) = registry_for(Arc::new(FakeSlow(calls)), "old").await;
    registry.get_or_create("recent").await;
    registry
        .get_or_create("old")
        .await
        .client_seen_at_ms
        .store(0, std::sync::atomic::Ordering::Release);
    registry.get_or_create("next").await;
    assert!(!registry.contains("old").await, "an abandoned session is still held");
    assert!(registry.contains("recent").await, "a session in use was dropped");
}

#[tokio::test]
async fn the_picked_account_answers_and_the_mode_decides_what_follows() {
    let store = retry_test_store().await;
    let listed = store.create_model(&keyed_go("Go 1", 0)).await.unwrap().model_hash;
    let roomy = store.create_model(&keyed_go("Go 2", 1001)).await.unwrap().model_hash;
    let picked = store.create_model(&keyed_go("Go 3", 1002)).await.unwrap().model_hash;
    let now = crate::provider::unix_now_ms();
    let meters = crate::provider::Meters::new();
    for (row, percent) in [(&listed, 80.0), (&roomy, 10.0)] {
        let body = serde_json::json!({"usage": {"monthly": {"status": "ok", "percent": percent}}});
        meters.record(row, crate::provider::parse_meter(crate::provider::MeterKind::Go, &body, now).unwrap());
    }
    for (mode, expected) in [
        ("order", vec![&picked, &listed, &roomy]),
        ("smart", vec![&picked, &roomy, &listed]),
        ("off", vec![&picked]),
    ] {
        store.set_go_routing(&picked, mode).await;
        let chain = resolve_chain(&store, &invocation_for(&listed), None, &meters, now).await.unwrap();
        assert_eq!(chain.iter().collect::<Vec<_>>(), expected, "{mode}");
    }
}
