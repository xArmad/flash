//! Implements Cursor HTTP endpoints outside the Agent Run stream.
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Query, DefaultBodyLimit, Extension, State},
    http::{header, HeaderMap, HeaderValue, Request, Response, StatusCode},
    routing::{get, post},
    Router,
};
use serde::Deserialize;
use tower_http::decompression::RequestDecompressionLayer;

use crate::{
    api::cursor::{
        bidi,
        flash_status,
        inference,
        proxy::{self, CursorProxy},
        run_poll, run_sse,
    },
    cursor::{
        protocol::{
            connect,
            proto::{agent::v1 as agent, aiserver::v1 as ai, inference::v1 as inf},
        },
        services::{
            account, analytics, background_composer, cmdk, commit_message, compatibility,
            entitlement::FreeEntitlementCache,
            knowledge, model_catalog, server_config, tab, ux_stubs, voice,
        },
        transport::{TransportParent, TransportRegistry},
    },
    Result,
};

pub fn router(
    registry: TransportRegistry,
    clients: crate::network::NetworkClients,
    beacon: crate::api::cursor::beacon::RuntimeBeacon,
) -> Result<Router> {
    let proxy = CursorProxy::cursor(clients);
    let knowledge = knowledge::KnowledgeService::managed()?;
    let inference =
        inference::InferenceRegistry::new(registry.store().clone(), registry.provider(), beacon.clone());
    Ok(router_with_proxy(registry, proxy, knowledge, inference, beacon))
}

fn router_with_proxy(
    registry: TransportRegistry,
    proxy: CursorProxy,
    knowledge_service: knowledge::KnowledgeService,
    inference: inference::InferenceRegistry,
    beacon: crate::api::cursor::beacon::RuntimeBeacon,
) -> Router {
    let web_cache = registry.web_cache().router();
    let free_entitlements = FreeEntitlementCache::default();
    Router::new()
        .route("/__byok-api__/healthz", get(health))
        .route("/__byok-api__/api/beacon", get(beacon_state))
        .route("/__byok-api__/api/route-health", get(route_health))
        .route("/__byok-api__/api/routed-ask", post(routed_ask))
        .route("/__byok-api__/api/flash-status", get(flash_status))
        .route("/__byok-api__/api/engine-state", get(engine_state))
        .route("/agent.v1.AgentService/RunSSE", post(run_sse_handler))
        .route("/agent.v1.AgentService/RunPoll", post(run_poll_handler))
        .route(
            "/aiserver.v1.InferenceService/RunInferenceSSE",
            post(inference_sse_handler),
        )
        .route(
            "/aiserver.v1.InferenceService/RunInferencePoll",
            post(inference_poll_handler),
        )
        .route("/aiserver.v1.BidiService/BidiAppend", post(bidi_handler))
        .route(
            "/aiserver.v1.AiService/AvailableDocs",
            post(compatibility::available_docs),
        )
        .route(
            "/aiserver.v1.DashboardService/GetEffectiveUserPlugins",
            post(compatibility::effective_user_plugins),
        )
        .route(
            "/aiserver.v1.DashboardService/GetUserPrivacyMode",
            post(compatibility::user_privacy_mode),
        )
        .route(
            "/agent.v1.AgentService/UpdateConversationMetadata",
            post(compatibility::update_conversation_metadata),
        )
        .route(
            "/agent.v1.AgentService/NameAgent",
            post(compatibility::name_agent),
        )
        .route(
            "/agent.v1.AgentService/GetPromptContextUsage",
            post(compatibility::prompt_context_usage),
        )
        .route(
            "/aiserver.v1.AiService/GetServerConfig",
            post(server_config::get),
        )
        .route(
            "/aiserver.v1.ServerConfigService/GetServerConfig",
            post(server_config::get),
        )
        .route(
            "/aiserver.v1.AiService/AvailableModels",
            post(model_catalog::available_models),
        )
        .route(
            "/agent.v1.AgentService/GetUsableModels",
            post(model_catalog::usable_models),
        )
        .route(
            "/aiserver.v1.AiService/GetUsableModels",
            post(model_catalog::usable_models),
        )
        .route(
            "/aiserver.v1.AiService/WriteGitCommitMessage",
            post(commit_message::write_git_commit_message),
        )
        .route(
            "/aiserver.v1.NetworkService/IsConnected",
            post(is_connected),
        )
        .route(
            "/agent.v1.AgentService/GetDefaultModelForCli",
            post(model_catalog::default_model_for_cli),
        )
        .route(
            "/aiserver.v1.AiService/GetDefaultModelForCli",
            post(model_catalog::default_model_for_cli),
        )
        .route(
            "/aiserver.v1.AiService/GetDefaultModel",
            post(model_catalog::default_model),
        )
        .route(
            "/aiserver.v1.AiService/GetDefaultModelNudgeData",
            post(model_catalog::default_model_nudge),
        )
        .route(
            "/aiserver.v1.AuthService/GetEmail",
            post(account::get_email),
        )
        .route(
            "/aiserver.v1.AuthService/GetUserMeta",
            post(account::get_user_meta),
        )
        .route("/aiserver.v1.DashboardService/GetMe", post(account::get_me))
        .route(
            "/aiserver.v1.DashboardService/GetTeams",
            post(account::get_teams),
        )
        .route(
            "/aiserver.v1.DashboardService/GetUserProfile",
            post(account::get_user_profile),
        )
        .route(
            "/aiserver.v1.DashboardService/GetCurrentPeriodUsage",
            post(account::current_period_usage),
        )
        .route(
            "/aiserver.v1.DashboardService/GetUsageLimitStatusAndActiveGrants",
            post(account::usage_limit_status),
        )
        .route(
            "/aiserver.v1.DashboardService/GetHardLimit",
            post(account::hard_limit),
        )
        .route(
            "/aiserver.v1.AiService/KnowledgeBaseAdd",
            post(knowledge::add),
        )
        .route(
            "/aiserver.v1.AiService/KnowledgeBaseList",
            post(knowledge::list),
        )
        .route(
            "/aiserver.v1.AiService/KnowledgeBaseUpdate",
            post(knowledge::update),
        )
        .route(
            "/aiserver.v1.AiService/KnowledgeBaseRemove",
            post(knowledge::remove),
        )
        .route(
            analytics::BOOTSTRAP_STATSIG_PATH,
            post(analytics::bootstrap_statsig),
        )
        .route("/auth/full_stripe_profile", get(account::stripe_profile))
        .route("/auth/stripe_profile", get(account::stripe_profile))
        .merge(tab::router())
        .merge(cmdk::router())
        .merge(background_composer::router())
        .merge(voice::router())
        .merge(ux_stubs::router())
        .route_layer(DefaultBodyLimit::disable())
        .route_layer(RequestDecompressionLayer::new())
        .fallback(proxy::forward)
        .method_not_allowed_fallback(proxy::forward)
        .layer(Extension(proxy))
        .layer(Extension(inference))
        .layer(Extension(knowledge_service))
        .layer(Extension(free_entitlements))
        .layer(Extension(beacon))
        .with_state(registry)
        .merge(web_cache)
}

async fn health() -> StatusCode {
    StatusCode::NO_CONTENT
}

#[derive(Debug, Deserialize)]
struct RoutedAskRequest {
    /// A row hash, or a provider model id (`deepseek-v4.1-flash`): the id
    /// resolves to the visible row the picker shows for it, so a caller never
    /// needs to know a hash and a rename never breaks it.
    model: String,
    prompt: String,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    max_tokens: Option<u64>,
    /// The caller's own deadline for an all-accounts-out hold. Capped at the
    /// chat's fifteen minutes; default 60 s.
    #[serde(default)]
    hold_ms: Option<u64>,
}

/// One prompt through the chat's own route policy (`InferenceRegistry::ask`).
/// Guarded by the external-API key, like `/byok`.
async fn routed_ask(
    State(registry): State<TransportRegistry>,
    Extension(inference): Extension<inference::InferenceRegistry>,
    headers: HeaderMap,
    axum::Json(request): axum::Json<RoutedAskRequest>,
) -> Response<Body> {
    let json = |status: StatusCode, value: serde_json::Value| {
        let mut response = Response::new(Body::from(value.to_string()));
        *response.status_mut() = status;
        response.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        response
    };
    let store = registry.store();
    let settings = match store.external_api_settings().await {
        Ok(settings) => settings,
        Err(error) => return json(StatusCode::INTERNAL_SERVER_ERROR, serde_json::json!({"error": error.to_string()})),
    };
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default();
    if !settings.enabled || settings.api_key.is_empty() || supplied.as_bytes() != settings.api_key.as_bytes() {
        return json(StatusCode::UNAUTHORIZED, serde_json::json!({"error": "external API key required"}));
    }
    let rows = match store.models().await {
        Ok(rows) => rows,
        Err(error) => return json(StatusCode::INTERNAL_SERVER_ERROR, serde_json::json!({"error": error.to_string()})),
    };
    let wanted = request.model.trim();
    let row = rows.iter().find(|row| row.model_hash == wanted).or_else(|| {
        let mut same_id: Vec<_> = rows
            .iter()
            .filter(|row| row.model_id == wanted && !row.api_key.trim().is_empty())
            .collect();
        same_id.sort_by_key(|row| (row.hidden, row.sort_order));
        same_id.into_iter().next()
    });
    let Some(row) = row else {
        return json(StatusCode::NOT_FOUND, serde_json::json!({"error": format!("no configured row serves {wanted}")}));
    };
    let hold = std::time::Duration::from_millis(request.hold_ms.unwrap_or(60_000));
    match inference
        .ask(&row.model_hash, request.prompt, request.effort, request.max_tokens, hold)
        .await
    {
        Ok(answer) => json(StatusCode::OK, serde_json::json!({
            "text": answer.text,
            "route": answer.route,
            "label": answer.label,
            "requested": row.model_hash,
            "usage": answer.usage,
        })),
        Err(error) => {
            let keys: Vec<&str> = rows.iter().map(|row| row.api_key.as_str()).collect();
            let message = redact_row_keys(&crate::provider::redact_secrets(&error.to_string()), &keys);
            let exhausted = message.contains(crate::provider::ALL_ROUTES_COOLING_PREFIX);
            json(
                if exhausted { StatusCode::TOO_MANY_REQUESTS } else { StatusCode::BAD_GATEWAY },
                serde_json::json!({"error": message, "all_routes_cooling": exhausted, "requested": row.model_hash}),
            )
        }
    }
}

/// A provider may echo the key it was sent, wrapped or spaced. The caller of
/// `routed-ask` never holds a provider key, so the engine (which does) removes
/// every configured key from the message: exact, percent-encoded, base64, and
/// with any whitespace or zero-width characters between its characters.
fn redact_row_keys(message: &str, keys: &[&str]) -> String {
    use base64::Engine as _;
    let ignorable = |c: char| c.is_whitespace() || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2060}' | '\u{feff}');
    let mut text = message.to_owned();
    for key in keys.iter().map(|key| key.trim()).filter(|key| key.chars().count() >= 8) {
        for form in [
            key.to_owned(),
            url::form_urlencoded::byte_serialize(key.as_bytes()).collect::<String>(),
            base64::engine::general_purpose::STANDARD.encode(key),
        ] {
            text = text.replace(&form, "[redacted]");
        }
        let wanted: Vec<char> = key.chars().collect();
        let chars: Vec<char> = text.chars().collect();
        let mut out = String::with_capacity(text.len());
        let mut index = 0;
        while index < chars.len() {
            let (mut at, mut matched) = (index, 0);
            while at < chars.len() && matched < wanted.len() {
                if chars[at] == wanted[matched] {
                    matched += 1;
                    at += 1;
                } else if matched > 0 && ignorable(chars[at]) {
                    at += 1;
                } else {
                    break;
                }
            }
            if matched == wanted.len() {
                out.push_str("[redacted]");
                index = at;
            } else {
                out.push(chars[index]);
                index += 1;
            }
        }
        text = out;
    }
    text
}

#[cfg(test)]
mod routed_ask_tests {
    use super::redact_row_keys;

    #[test]
    fn a_provider_key_echoed_in_any_wrapping_never_leaves_the_engine() {
        let key = "sk-opencode-go-9f2c1e7a4b8d0c3e5f6a7b8c9d0e1f2a3b4c";
        let wraps = [
            key.to_owned(),
            format!("Bearer {key}"),
            key.chars().collect::<Vec<_>>().chunks(4).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>().join("\n"),
            key.chars().collect::<Vec<_>>().chunks(5).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>().join(" "),
            key.chars().collect::<Vec<_>>().chunks(6).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>().join("\u{200b}"),
            url::form_urlencoded::byte_serialize(key.as_bytes()).collect::<String>(),
            {
                use base64::Engine as _;
                base64::engine::general_purpose::STANDARD.encode(key)
            },
        ];
        for wrapped in wraps {
            let message = format!("OpenAI Chat 401: Incorrect API key provided: {wrapped}. Retry.");
            let out = redact_row_keys(&message, &[key, "short"]);
            let squashed: String = out.chars().filter(|c| !c.is_whitespace() && *c != '\u{200b}').collect();
            assert!(!squashed.contains(&key[3..20]), "a key fragment survived: {out}");
            assert!(out.contains("[redacted]"), "{out}");
            assert!(out.starts_with("OpenAI Chat 401") && out.ends_with("Retry."), "the message around the key must stay: {out}");
        }
        assert_eq!(redact_row_keys("nothing here", &[key]), "nothing here");
    }
}

/// The same verdict the beacon's own thread serves, so an owner or proof can
/// read it through the normal API too. This route proves the runtime polled;
/// `/__byok-api__/healthz` is deliberately still the cheapest possible answer.
async fn beacon_state(
    Extension(beacon): Extension<crate::api::cursor::beacon::RuntimeBeacon>,
) -> axum::Json<serde_json::Value> {
    axum::Json(beacon.state())
}

/// The cooldown table: which routes are out, why, and when each returns.
/// The same state the hand-over chain consults, so an owner can see why a turn
/// skipped a row instead of reading the log.
async fn route_health(
    Extension(inference): Extension<inference::InferenceRegistry>,
) -> axum::Json<serde_json::Value> {
    axum::Json(inference.route_health())
}

/// Bounded replay of the engine's status events. This is a read-only side
/// channel: no request body, no provider call, no state change. Cursor's own
/// protocol has no field for FlashStatus, so hosts/renderers poll this route.
async fn flash_status(
    Query(query): Query<FlashStatusQuery>,
) -> Result<axum::Json<flash_status::StatusSnapshot>> {
    let limit = query.limit.unwrap_or(flash_status::MAX_LIMIT);
    if !(1..=flash_status::MAX_LIMIT).contains(&limit) {
        return Err(crate::Error::Protocol(format!(
            "flash-status limit must be between 1 and {}",
            flash_status::MAX_LIMIT
        )));
    }
    Ok(axum::Json(flash_status::snapshot(
        query.after_seq.unwrap_or_default(),
        limit,
    )))
}

#[derive(Debug, Deserialize)]
struct FlashStatusQuery {
    after_seq: Option<u64>,
    limit: Option<usize>,
}

/// Whether a provider call is streaming, for the idle-gated engine swap. The
/// engine answers this itself, so the swap never has to guess from a log's
/// mtime (a streaming reply writes no log line until its next tool call).
async fn engine_state(
    Extension(inference): Extension<inference::InferenceRegistry>,
) -> axum::Json<serde_json::Value> {
    axum::Json(inference.idle().await)
}

/// `NetworkService/IsConnected` probe. Cursor's always-local extension checks
/// connectivity roughly 10s after any slow request starts; a 404/error here is
/// treated as "network disconnected" and aborts in-flight work (e.g. commit
/// message generation) even while the model is still streaming. Always answer
/// connected with an empty `IsConnectedResponse` so local BYOK generation is
/// never cancelled by this probe.
async fn is_connected() -> Result<Response<Body>> {
    let payload = connect::encode_message(&ai::IsConnectedResponse {})?;
    let mut response = Response::new(Body::from(payload));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    Ok(response)
}

async fn run_poll_handler(
    State(registry): State<TransportRegistry>,
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let (parts, body) = buffered(request).await?;
    let request: agent::BidiPollRequest = connect::decode_unary(&body)?;
    let request_id = request
        .request_id
        .as_ref()
        .map(|id| id.request_id.as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| crate::Error::Protocol("RunPoll request_id is required".into()))?;
    let route = registry.wait_route(request_id).await;
    match route {
        crate::cursor::transport::TransportRoute::Local => {
            run_poll::stream(&registry, request_id).await
        }
        crate::cursor::transport::TransportRoute::Upstream(_) => {
            proxy::forward(
                Extension(proxy),
                Request::from_parts(parts, Body::from(body)),
            )
            .await
        }
    }
}

async fn run_sse_handler(
    State(registry): State<TransportRegistry>,
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let (parts, body) = buffered(request).await?;
    let request: agent::BidiRequestId = connect::decode_unary(&body)?;
    let route = registry.wait_route(&request.request_id).await;
    let trace = registry.trace(&request.request_id);
    trace.resume();
    trace.request(
        "run_sse_request",
        body.clone(),
        serde_json::json!({"request_id": request.request_id}),
    );
    match route {
        crate::cursor::transport::TransportRoute::Local => {
            run_sse::stream(&registry, &request.request_id).await
        }
        crate::cursor::transport::TransportRoute::Upstream(generation) => {
            let response = proxy::forward(
                Extension(proxy),
                Request::from_parts(parts, Body::from(body)),
            )
            .await?;
            Ok(run_sse::upstream(
                registry,
                request.request_id,
                generation,
                response,
                Some(trace),
            )
            .await)
        }
    }
}

async fn inference_sse_handler(
    Extension(inference): Extension<inference::InferenceRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let (_, body) = buffered(request).await?;
    let request: ai::BidiRequestId = connect::decode_unary(&body)?;
    inference::stream(&inference, &request.request_id).await
}

async fn inference_poll_handler(
    Extension(inference): Extension<inference::InferenceRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let (_, body) = buffered(request).await?;
    let request: agent::BidiPollRequest = connect::decode_unary(&body)?;
    let request_id = request
        .request_id
        .as_ref()
        .map(|id| id.request_id.as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| crate::Error::Protocol("RunInferencePoll request_id is required".into()))?;
    inference::poll(&inference, request_id).await
}

/// Cursor 3.30.8 sends a `ConversationAction` variant our captured protobuf
/// does not describe. The live bytes are `22 02 10 01`: field 4 (the action),
/// length 2, then field 2 as a varint (1 for resume, 0 for the paired notice).
/// That single incompatibility must not turn the whole append into a 400: the
/// action is a legacy side channel, and the RunInference client already
/// delivered the child result in its own stream.
fn unreadable_conversation_action(error: &crate::Error) -> bool {
    let message = error.to_string();
    message.contains("ConversationAction.action")
        && message.contains("invalid wire type: Varint")
        && message.contains("expected LengthDelimited")
}

fn bounded_hex(payload: &[u8]) -> String {
    hex::encode(payload.get(..payload.len().min(4096)).unwrap_or(payload))
}

fn ok_proto_response() -> Response<Body> {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response
}

async fn bidi_handler(
    State(registry): State<TransportRegistry>,
    Extension(proxy): Extension<CursorProxy>,
    Extension(inference): Extension<inference::InferenceRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let (parts, body) = buffered(request).await?;
    let request: ai::BidiAppendRequest = connect::decode_unary(&body)?;
    let request_id = request
        .request_id
        .as_ref()
        .map(|id| id.request_id.as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| crate::Error::Protocol("BidiAppend request_id is required".into()))?;
    let known_inference = inference.contains(request_id).await;
    let decoded_inference = inference::decode_append(&request, known_inference);
    let has_decoded_inference = decoded_inference.is_some();
    tracing::debug!(
        request_id,
        known_inference,
        data_binary_bytes = request.data_binary.len(),
        decoded_inference = has_decoded_inference,
        "Cursor BidiAppend protocol classification"
    );
    if let Some(message) = decoded_inference {
        inference.append(&request_id, message).await?;
        return Ok(ok_proto_response());
    }
    let legacy = bidi::decode(&request);
    if known_inference {
        // The live RunInference session has no legacy transport to receive
        // this append. A malformed subagent completion still has to end an
        // idle session, otherwise the child's tab stays on "Planning next
        // moves" forever; other side-channel appends remain acknowledgements.
        let (error, finished) = match legacy {
            Err(error) if unreadable_conversation_action(&error) => {
                let finished = inference
                    .finish_idle_after_subagent_completion(request_id)
                    .await;
                (Some(error), finished)
            }
            _ => (None, false),
        };
        tracing::warn!(
            request_id,
            data_binary_bytes = request.data_binary.len(),
            data_binary_hex = %bounded_hex(&request.data_binary),
            error = error.as_ref().map(ToString::to_string),
            finished,
            "acknowledging an append that is not a RunInference message on a live session"
        );
        return Ok(ok_proto_response());
    }
    let mut decoded = match legacy {
        Ok(decoded) => decoded,
        Err(error) if unreadable_conversation_action(&error) => {
            let finished = inference
                .finish_idle_after_subagent_completion(request_id)
                .await;
            tracing::warn!(
                request_id,
                error = %error,
                append_seqno = request.append_seqno,
                data_binary_hex = %bounded_hex(&request.data_binary),
                finished,
                "acknowledging an unreadable subagent completion append"
            );
            return Ok(ok_proto_response());
        }
        Err(error) => return Err(error),
    };
    let requested_model = decoded.model_id().map(str::to_owned);
    let conversation_id = decoded.conversation_id().map(str::to_owned);
    let trace_metadata = decoded.trace_metadata();
    let trace = registry.trace(&decoded.request_id);
    // Cursor may send `default`, a cloud leftover (grok-*), or the vendor
    // model_id string. The store keys by model_hash. Resolve to a local
    // channel before deciding upstream vs BYOK. Owner 2026-10-22: the whole
    // Cursor app stays, but the model call is Pi — with one configured
    // channel, unknown selections map to that channel instead of api2.
    let resolved_hash = match requested_model.as_deref() {
        Some(model_id) => resolve_local_model_hash(registry.store(), model_id).await?,
        None => None,
    };
    if let Some(hash) = resolved_hash.as_deref() {
        let local_model = local_model_selection(
            requested_model.as_deref().unwrap_or(""),
            hash,
        );
        if requested_model.as_deref() != Some(local_model.as_str()) {
            tracing::info!(
                request_id = decoded.request_id,
                requested = requested_model.as_deref().unwrap_or(""),
                resolved = local_model.as_str(),
                hash,
                "remapping Cursor model selection to local BYOK channel"
            );
            decoded.rewrite_model_id(&local_model);
        }
    }
    let first_model = decoded.model_id().map(str::to_owned);
    let local = if resolved_hash.is_some() {
        tracing::info!(
            request_id = decoded.request_id,
            model_id = first_model.as_deref().unwrap_or(""),
            "routing Cursor Run to BYOK provider"
        );
        true
    } else if requested_model.is_some() {
        tracing::info!(
            request_id = decoded.request_id,
            model_id = requested_model.as_deref().unwrap_or(""),
            "routing Cursor Run to Cursor upstream"
        );
        false
    } else if registry.local(&decoded.request_id).await.is_some() {
        true
    } else if registry.upstream(&decoded.request_id).await {
        false
    } else {
        trace.resume();
        trace.request(
            "bidi_request",
            body.clone(),
            trace_outcome(trace_metadata, false, "missing_transport", None),
        );
        return Err(crate::Error::Protocol(
            "first BidiAppend message must select a model".into(),
        ));
    };
    if first_model.is_some() {
        trace.begin(
            conversation_id.as_deref(),
            if local {
                "local_byok"
            } else {
                "cursor_official"
            },
            first_model.as_deref(),
        );
    } else {
        trace.resume();
    }
    if !local {
        if first_model.is_some() {
            registry.mark_upstream(&decoded.request_id).await;
        }
        trace.request(
            "bidi_request",
            body.clone(),
            trace_outcome(trace_metadata, true, "upstream", None),
        );
        return proxy::forward(
            Extension(proxy),
            Request::from_parts(parts, Body::from(body)),
        )
        .await;
    }
    let parent = match parent_headers(&parts.headers) {
        Ok(parent) => parent,
        Err(error) => {
            trace.request(
                "bidi_request",
                body,
                trace_outcome(
                    trace_metadata,
                    false,
                    "invalid_parent",
                    Some(error.to_string()),
                ),
            );
            return Err(error);
        }
    };
    match bidi::append(&registry, decoded, parent).await {
        Ok(_) => trace.request(
            "bidi_request",
            body,
            trace_outcome(trace_metadata, true, "local", None),
        ),
        Err(error) => {
            trace.request(
                "bidi_request",
                body,
                trace_outcome(
                    trace_metadata,
                    false,
                    "command_rejected",
                    Some(error.to_string()),
                ),
            );
            return Err(error);
        }
    }
    let mut response = Response::new(axum::body::Body::empty());
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    Ok(response)
}

/// §101: the row hash at the front of a comma-free legacy slug
/// (`95bf3354d15daa24-1m-max`), or None for a plain id.
fn legacy_slug_hash(bare: &str) -> Option<&str> {
    let (head, _) = bare.split_once('-')?;
    (head.len() == 16 && head.chars().all(|c| c.is_ascii_hexdigit())).then_some(head)
}

#[cfg(test)]
mod legacy_slug_tests {
    use super::{legacy_slug_hash, local_model_selection, normalized_model_name};

    #[test]
    fn a_legacy_slug_names_its_hash() {
        assert_eq!(legacy_slug_hash("95bf3354d15daa24-1m-max"), Some("95bf3354d15daa24"));
        assert_eq!(legacy_slug_hash("deepseek-v4.1-flash"), None);
        assert_eq!(legacy_slug_hash("95bf3354d15daa24"), None);
    }

    #[test]
    fn cursor_model_revision_normalizes_to_the_configured_id() {
        assert_eq!(normalized_model_name("deepseek-v41-flash-1017"), "deepseekv41flash");
        assert_eq!(normalized_model_name("deepseek-v4.1-flash"), "deepseekv41flash");
        assert_eq!(normalized_model_name("claude-sonnet-4-5-20250929"), "claudesonnet45");
        assert_eq!(normalized_model_name("claude-sonnet-4-5"), "claudesonnet45");
        assert_eq!(normalized_model_name("DeepSeek V4.1 Flash"), "deepseekv41flash");
        assert_eq!(normalized_model_name("gpt-4"), "gpt4");
    }

    #[test]
    fn a_local_rewrite_keeps_the_requested_effort_suffix() {
        let hash = "fba68fed6b7e9ef8";
        assert_eq!(
            local_model_selection("fba68fed6b7e9ef8[context=1m,reasoning=medium]", hash),
            "fba68fed6b7e9ef8[context=1m,reasoning=medium]"
        );
        assert_eq!(
            local_model_selection("fba68fed6b7e9ef8-1m-max", hash),
            "fba68fed6b7e9ef8-1m-max"
        );
        assert_eq!(local_model_selection("Opus 5.5", hash), hash);
    }
}

fn normalized_model_name(value: &str) -> String {
    // Cursor's cloud aliases append a four-digit revision or date as the last
    // hyphen segment (`deepseek-v41-flash-1017`, `claude-...-20250929`). Trim
    // that segment before removing punctuation so Claude's `4-5` stays.
    let value = value
        .rsplit_once('-')
        .filter(|(_, suffix)| {
            suffix.len() >= 4 && suffix.bytes().all(|byte| byte.is_ascii_digit())
        })
        .map_or(value, |(prefix, _)| prefix);
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .map(|character| character.to_ascii_lowercase())
        .collect()
}

/// Keep the effort suffix the Task card chose when the requested id already
/// names this local row. Rewriting a child's `hash-1m-max` or
/// `hash[reasoning=medium]` down to the bare hash dropped the requested level
/// and let the row default win.
pub(crate) fn local_model_selection(requested: &str, hash: &str) -> String {
    if crate::model::split_task_variant(requested).0 == hash {
        requested.to_owned()
    } else {
        hash.to_owned()
    }
}

pub(super) async fn resolve_local_model_hash(
    store: &crate::store::Store,
    requested: &str,
) -> Result<Option<String>> {
    if requested.starts_with(crate::plugin::ADAPTER_ID_PREFIX) {
        return Ok(Some(requested.to_owned()));
    }
    // Cursor sends hash[context=1m,reasoning=off]. The row key is the hash.
    // Strip the suffix before lookup so a second model does not break Flash.
    let bare = requested.split('[').next().unwrap_or(requested).trim();
    if bare.is_empty() {
        return Ok(None);
    }
    let models = store.models().await?;
    if let Some(model) = models.iter().find(|model| {
        model.model_hash == bare
            || model.model_id == bare
            || model.display_name.eq_ignore_ascii_case(bare)
    }) {
        return Ok(Some(model.model_hash.clone()));
    }
    // §101 2026-11-11: Cursor's Task card matches a model by its comma-free
    // legacy slug (`<hash>-<context>-<effort>`), so a subagent can carry both
    // its name and its effort. The request path used to resolve only the hash
    // before `[`; resolve the 16-hex prefix of a slug too.
    if let Some(hash) = legacy_slug_hash(bare) {
        if let Some(model) = models.iter().find(|model| model.model_hash == hash) {
            return Ok(Some(model.model_hash.clone()));
        }
    }
    // 3.30.8 drops punctuation from the configured id and appends its own
    // revision. Compare the normalized forms before falling back upstream.
    let normalized = normalized_model_name(bare);
    if !normalized.is_empty() {
        if let Some(model) = models.iter().find(|model| {
            normalized_model_name(&model.model_id) == normalized
                || normalized_model_name(&model.display_name) == normalized
        }) {
            return Ok(Some(model.model_hash.clone()));
        }
    }
    // A sole channel resolves leftover cloud ids; `default` picks the first
    // row when several are configured.
    if models.len() == 1 || bare == "default" {
        return Ok(models.first().map(|model| model.model_hash.clone()));
    }
    Ok(None)
}

fn trace_outcome(
    mut metadata: serde_json::Value,
    accepted: bool,
    route_outcome: &str,
    error: Option<String>,
) -> serde_json::Value {
    if let Some(metadata) = metadata.as_object_mut() {
        metadata.insert("accepted".into(), accepted.into());
        metadata.insert("route_outcome".into(), route_outcome.into());
        if let Some(error) = error {
            metadata.insert("error".into(), error.into());
        }
    }
    metadata
}

async fn buffered(request: Request<Body>) -> Result<(axum::http::request::Parts, Bytes)> {
    let (parts, body) = request.into_parts();
    let body = to_bytes(body, usize::MAX)
        .await
        .map_err(|error| crate::Error::Protocol(format!("cannot read request body: {error}")))?;
    Ok((parts, body))
}

fn parent_headers(headers: &HeaderMap) -> Result<Option<TransportParent>> {
    let request_id = header_text(headers, "x-parent-request-id")?;
    let tool_call_id = header_text(headers, "x-parent-agent-tool-call-id")?;
    match (request_id, tool_call_id) {
        (None, None) => Ok(None),
        (Some(request_id), Some(tool_call_id)) => Ok(Some(TransportParent {
            request_id: request_id.into(),
            tool_call_id: tool_call_id.into(),
        })),
        _ => Err(crate::Error::Protocol(
            "Cursor subagent request must include both parent headers".into(),
        )),
    }
}

fn header_text<'a>(headers: &'a HeaderMap, name: &str) -> Result<Option<&'a str>> {
    headers
        .get(name)
        .map(|value| value.to_str())
        .transpose()
        .map_err(|error| crate::Error::Protocol(format!("invalid {name} header: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    fn live_finish_run_append() -> ai::BidiAppendRequest {
        // Exact live bytes from request 328f8505: AgentClientMessage.message =
        // ConversationAction (field 4), whose field 2 is a varint rather than
        // the captured ResumeAction message. 1 and 0 both occur in one turn.
        let message = vec![0x22, 0x02, 0x10, 0x01];
        ai::BidiAppendRequest {
            data: String::new(),
            request_id: Some(ai::BidiRequestId {
                request_id: "test-request".into(),
            }),
            append_seqno: 1,
            data_binary: message,
        }
    }

    #[tokio::test]
    async fn a_flash_status_get_returns_json_and_post_is_not_allowed() {
        let app = Router::new().route(
            "/__byok-api__/api/flash-status",
            get(flash_status),
        );
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/__byok-api__/api/flash-status?after_seq=0&limit=10")
                    .body(Body::empty())
                    .expect("a GET has no body"),
            )
            .await
            .expect("the GET route answers without a running provider");
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("the JSON body is readable");
        let snapshot: flash_status::StatusSnapshot =
            serde_json::from_slice(&body).expect("the body is a StatusSnapshot");
        assert!(snapshot.events.iter().all(|event| event.seq() > 0));

        let response = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/__byok-api__/api/flash-status")
                    .body(Body::empty())
                    .expect("a POST has no body"),
            )
            .await
            .expect("the read-only route rejects a POST");
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[test]
    fn a_live_finish_run_append_is_recognized_without_a_session() {
        let request = live_finish_run_append();
        let decoded = inference::decode_append(&request, false)
            .expect("FinishRun must be recognized even after the session is gone");
        match decoded.message {
            Some(inf::run_inference_client_message::Message::FinishRun(finish)) => {
                assert_eq!(finish.turn_completed, Some(true));
            }
            other => panic!("expected FinishRun, got {other:?}"),
        }
    }

    #[test]
    fn an_unreadable_conversation_action_is_acknowledged_not_rejected() {
        let request = live_finish_run_append();
        let error = match bidi::decode(&request) {
            Ok(_) => panic!("the malformed subagent completion must not decode"),
            Err(error) => error,
        };
        assert!(
            unreadable_conversation_action(&error),
            "the wire mismatch must be recognised as the ackable side channel: {error}"
        );
    }
}
