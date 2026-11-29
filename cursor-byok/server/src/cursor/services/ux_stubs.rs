//! Local stubs for high-frequency Cursor UX RPCs that used to `proxy::forward`
//! under takeover (Waves 18–20).
//!
//! Empty protobuf (all defaults) is enough for most ack/report responses.
//! A few need non-default fields so the UI does not treat the feature as
//! hard-off — those use tiny local prost messages (aiserver_v1 is not fully
//! compiled; see `proto.rs`).

use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderValue, Response, StatusCode},
    routing::post,
    Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::StreamExt;
use prost::Message;

use crate::cursor::protocol::connect;

use crate::cursor::transport::TransportRegistry;

/// Paths served locally under MITM (`is_ux_stub_path` / this router).
pub const UX_STUB_PATHS: [&str; 43] = [
    "/aiserver.v1.AiService/GetChatTitle",
    "/aiserver.v1.AiService/WarmComposerCache",
    "/aiserver.v1.AiService/KeepComposerCacheWarm",
    "/aiserver.v1.AiService/WarmChatCache",
    "/aiserver.v1.AiService/CheckFeatureStatus",
    "/aiserver.v1.AiService/CheckFeaturesStatus",
    "/aiserver.v1.AiService/CheckFeatureStatusUnauthenticated",
    "/aiserver.v1.AiService/CountTokens",
    "/aiserver.v1.AiService/RunGenerateImage",
    "/aiserver.v1.AiService/ReportFeedback",
    "/aiserver.v1.AiService/ReportBug",
    "/aiserver.v1.AiService/ReportGenerationFeedback",
    "/aiserver.v1.AiService/ReportAgentFeedback",
    "/aiserver.v1.AiService/ReportAgentMessageFeedback",
    "/aiserver.v1.AiService/ReportInlineAction",
    "/aiserver.v1.AiService/ReportCmdKFate",
    "/aiserver.v1.AiService/GenerateTldr",
    "/aiserver.v1.AiService/GetChatSuggestions",
    "/aiserver.v1.AiService/CheckNumberConfig",
    "/aiserver.v1.AiService/CheckNumberConfigs",
    "/aiserver.v1.AiService/GetEffectiveTokenLimit",
    "/aiserver.v1.AiService/AcknowledgeGracePeriodDisclaimer",
    "/aiserver.v1.AiService/SuggestQuickActions",
    "/aiserver.v1.AiService/DoThisForMeCheck",
    "/aiserver.v1.AiService/IsCursorPredictionEnabled",
    "/aiserver.v1.AiService/CheckNumberConfigUnauthenticated",
    // Wave 20: more api2 401/404 under takeover without cloud auth.
    "/aiserver.v1.AiService/CheckUsageBasedPrice",
    "/aiserver.v1.AiService/CheckQueuePosition",
    "/aiserver.v1.AiService/GetUserInstructions",
    "/aiserver.v1.AiService/GetCodebaseQuestions",
    "/aiserver.v1.AiService/CheckLongFilesFit",
    "/aiserver.v1.AiService/GetComposerAutocomplete",
    "/aiserver.v1.AiService/GetThoughtAnnotation",
    "/aiserver.v1.AiService/PrivacyCheck",
    "/aiserver.v1.AiService/TimeLeftHealthCheck",
    "/aiserver.v1.AiService/IsGitGraphEnabled",
    "/aiserver.v1.AiService/ReportModeSelection",
    "/aiserver.v1.AiService/RecordAcceptedPatch",
    // Wave 23
    "/aiserver.v1.AiService/ShouldTurnOnCppOnboarding",
    "/aiserver.v1.AiService/BulkEmbed",
    "/aiserver.v1.AiService/DocumentationQuery",
    "/aiserver.v1.AiService/GetAtSymbolSuggestions",
    "/aiserver.v1.AiService/CalculateAutoSelection",
];

pub fn is_ux_stub_path(path: &str) -> bool {
    UX_STUB_PATHS.contains(&path)
}

pub fn router() -> Router<TransportRegistry> {
    let mut router = Router::<TransportRegistry>::new()
        .route(
            "/aiserver.v1.AiService/GetChatTitle",
            post(chat_title),
        )
        .route(
            "/aiserver.v1.AiService/WarmComposerCache",
            post(warm_ok),
        )
        .route(
            "/aiserver.v1.AiService/WarmChatCache",
            post(warm_ok),
        )
        .route(
            "/aiserver.v1.AiService/CheckFeatureStatus",
            post(feature_enabled),
        )
        .route(
            "/aiserver.v1.AiService/CheckFeatureStatusUnauthenticated",
            post(feature_enabled),
        )
        .route(
            "/aiserver.v1.AiService/IsCursorPredictionEnabled",
            post(feature_enabled),
        )
        .route(
            "/aiserver.v1.AiService/IsGitGraphEnabled",
            post(git_graph_enabled),
        )
        .route(
            "/aiserver.v1.AiService/RunGenerateImage",
            post(generate_image_error),
        )
        .route(
            "/aiserver.v1.AiService/CheckNumberConfig",
            post(number_config_zero),
        )
        .route(
            "/aiserver.v1.AiService/CheckNumberConfigUnauthenticated",
            post(number_config_zero),
        )
        .route(
            "/aiserver.v1.AiService/GetEffectiveTokenLimit",
            post(token_limit),
        );

    for path in UX_STUB_PATHS {
        // Skip paths that already have specialized handlers above.
        if matches!(
            path,
            "/aiserver.v1.AiService/GetChatTitle"
                | "/aiserver.v1.AiService/WarmComposerCache"
                | "/aiserver.v1.AiService/WarmChatCache"
                | "/aiserver.v1.AiService/CheckFeatureStatus"
                | "/aiserver.v1.AiService/CheckFeatureStatusUnauthenticated"
                | "/aiserver.v1.AiService/IsCursorPredictionEnabled"
                | "/aiserver.v1.AiService/IsGitGraphEnabled"
                | "/aiserver.v1.AiService/RunGenerateImage"
                | "/aiserver.v1.AiService/CheckNumberConfig"
                | "/aiserver.v1.AiService/CheckNumberConfigUnauthenticated"
                | "/aiserver.v1.AiService/GetEffectiveTokenLimit"
        ) {
            continue;
        }
        router = router.route(path, post(empty_ok));
    }
    router
}

#[derive(Clone, PartialEq, Message)]
struct GetChatTitleResponse {
    #[prost(string, tag = "1")]
    title: String,
}

#[derive(Clone, Copy, PartialEq, Message)]
struct WarmCacheResponse {
    #[prost(bool, tag = "1")]
    did_warm_cache: bool,
}

#[derive(Clone, Copy, PartialEq, Message)]
struct CheckFeatureStatusResponse {
    #[prost(bool, tag = "1")]
    enabled: bool,
}

#[derive(Clone, Copy, PartialEq, Message)]
struct IsGitGraphEnabledResponse {
    #[prost(bool, tag = "1")]
    is_enabled: bool,
}

#[derive(Clone, PartialEq, Message)]
struct RunGenerateImageSuccess {
    #[prost(string, tag = "1")]
    image_data: String,
    #[prost(string, tag = "2")]
    mime_type: String,
}

/// `RunGenerateImageResponse` oneof: success=1, error=2.
#[derive(Clone, PartialEq, Message)]
struct RunGenerateImageError {
    #[prost(string, tag = "1")]
    error: String,
    #[prost(bool, tag = "2")]
    model_restricted: bool,
}

#[derive(Clone, PartialEq, Message)]
struct RunGenerateImageResponse {
    #[prost(message, tag = "1")]
    success: Option<RunGenerateImageSuccess>,
    #[prost(message, tag = "2")]
    error: Option<RunGenerateImageError>,
}

#[derive(Clone, Copy, PartialEq, Message)]
struct CheckNumberConfigResponse {
    #[prost(int32, tag = "1")]
    value: i32,
}

#[derive(Clone, PartialEq, Message)]
struct GetEffectiveTokenLimitRequest {
    #[prost(message, optional, tag = "1")]
    model_details: Option<TokenLimitModel>,
}

#[derive(Clone, PartialEq, Message)]
struct TokenLimitModel {
    #[prost(string, optional, tag = "1")]
    model_name: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Message)]
struct GetEffectiveTokenLimitResponse {
    #[prost(int32, tag = "1")]
    token_limit: i32,
}

#[derive(Clone, PartialEq, Message)]
struct GetChatTitleRequest {
    #[prost(message, repeated, tag = "2")]
    conversation: Vec<ChatTitleMessage>,
}

#[derive(Clone, PartialEq, Message)]
struct ChatTitleMessage {
    #[prost(string, tag = "1")]
    text: String,
    /// aiserver ConversationMessage.MessageType: human = 1, ai = 2.
    #[prost(int32, tag = "2")]
    role: i32,
}

async fn chat_title(
    State(registry): State<TransportRegistry>,
    request: Request<Body>,
) -> Response<Body> {
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .unwrap_or_default();
    let decoded = crate::cursor::protocol::connect::decode_unary::<GetChatTitleRequest>(&body)
        .unwrap_or_default();
    let source = first_user_text(&decoded.conversation);
    let title = match generate_title(&registry, &source).await {
        Some(title) => title,
        None => fallback_title(&source),
    };
    tracing::info!(%title, "GetChatTitle");
    proto(GetChatTitleResponse { title })
}

fn first_user_text(conversation: &[ChatTitleMessage]) -> String {
    conversation
        .iter()
        .find(|message| message.role == 1 && !message.text.trim().is_empty())
        .or_else(|| conversation.iter().find(|message| !message.text.trim().is_empty()))
        .map(|message| message.text.clone())
        .unwrap_or_default()
}

/// First line of the user message, at most 50 characters. Used when the model
/// call fails or exceeds 8 seconds.
pub(crate) fn fallback_title(text: &str) -> String {
    let line = text
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    let clipped = line.chars().take(50).collect::<String>();
    let clipped = clipped.trim().trim_end_matches(['.', ',', ';', ':']).trim();
    if clipped.is_empty() {
        "Chat".into()
    } else {
        clipped.to_string()
    }
}

fn clean_model_title(raw: &str) -> Option<String> {
    let line = raw
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim()
        .trim_matches(|ch: char| matches!(ch, '"' | '\'' | '`'));
    let words = line.split_whitespace().take(6).collect::<Vec<_>>();
    if words.is_empty() {
        None
    } else {
        Some(words.join(" "))
    }
}

pub(crate) async fn generate_title_from_text(
    registry: &TransportRegistry,
    source: &str,
) -> Option<String> {
    generate_title(registry, source).await
}

async fn generate_title(registry: &TransportRegistry, source: &str) -> Option<String> {
    if source.trim().is_empty() {
        return None;
    }
    let models = registry.store().models().await.ok()?;
    let model_id = models.into_iter().next()?.model_hash;
    let provider = registry.conversations().dependencies().provider.clone();
    let call_id = format!("chat-title-{}", uuid::Uuid::new_v4());
    let invocation = crate::model::ModelInvocation {
        call_id: call_id.clone(),
        run_id: call_id.clone(),
        conversation_id: call_id,
        provider_call_index: 0,
        request: crate::model::ModelRequest {
            prompt: crate::model::PromptSpec {
                instructions: "Write a 3-6 word title for the chat. Reply with the title only, no quotes.".into(),
                tools: Vec::new(),
            },
            model: crate::model::ModelSpec {
                max_output_tokens: Some(32),
                reasoning: crate::model::ReasoningSpec {
                    enabled: false,
                    effort: None,
                },
                ..crate::model::ModelSpec::new(model_id)
            },
            history: vec![crate::model::ProjectedMessage {
                message_id: "chat-title".into(),
                role: crate::model::Role::User,
                content: crate::model::ProjectedContent::Parts(vec![
                    crate::model::ContentPart::Text {
                        text: source.chars().take(2_000).collect(),
                    },
                ]),
            }],
        },
    };
    let cancellation = tokio_util::sync::CancellationToken::new();
    let stream = provider.stream(invocation, cancellation.clone());
    let collected = tokio::time::timeout(std::time::Duration::from_secs(8), async {
        futures_util::pin_mut!(stream);
        let mut text = String::new();
        while let Some(event) = stream.next().await {
            match event.ok()? {
                crate::provider::ModelEvent::TextDelta(delta) => text.push_str(&delta),
                crate::provider::ModelEvent::Done(_) => break,
                crate::provider::ModelEvent::ToolCallStart { .. } => return None,
                _ => {}
            }
        }
        clean_model_title(&text)
    })
    .await
    .ok()
    .flatten();
    cancellation.cancel();
    collected
}

async fn warm_ok() -> Response<Body> {
    tracing::info!("ux stub Warm*Cache (ack locally)");
    proto(WarmCacheResponse {
        did_warm_cache: true,
    })
}

async fn feature_enabled() -> Response<Body> {
    tracing::info!("ux stub CheckFeatureStatus/prediction enabled=true");
    proto(CheckFeatureStatusResponse { enabled: true })
}

async fn git_graph_enabled() -> Response<Body> {
    tracing::info!("ux stub IsGitGraphEnabled is_enabled=true");
    proto(IsGitGraphEnabledResponse { is_enabled: true })
}

#[derive(Clone, PartialEq, Message)]
struct RunGenerateImageRequest {
    #[prost(string, tag = "1")]
    description: String,
}

async fn generate_image_error(request: Request<Body>) -> Response<Body> {
    // Wave 29: paint the description. A 1×1 PNG was the Wave 22 stand-in the
    // owner rejected ("No more still open"). Flash still has no diffusion model.
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .unwrap_or_default();
    let decoded = connect::decode_unary::<RunGenerateImageRequest>(&body).unwrap_or_default();
    let description = if decoded.description.trim().is_empty() {
        "image"
    } else {
        decoded.description.trim()
    };
    tracing::info!(%description, "RunGenerateImage raster");
    let png = crate::cursor::image_paint::render_png(description);
    proto(RunGenerateImageResponse {
        error: None,
        success: Some(RunGenerateImageSuccess {
            image_data: STANDARD.encode(png),
            mime_type: "image/png".into(),
        }),
    })
}

async fn number_config_zero() -> Response<Body> {
    tracing::info!("ux stub CheckNumberConfig value=0 (local; avoids api2 401)");
    proto(CheckNumberConfigResponse { value: 0 })
}

async fn token_limit(
    State(registry): State<TransportRegistry>,
    request: Request<Body>,
) -> Response<Body> {
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .unwrap_or_default();
    let decoded =
        crate::cursor::protocol::connect::decode_unary::<GetEffectiveTokenLimitRequest>(&body)
            .unwrap_or_default();
    let name = decoded
        .model_details
        .as_ref()
        .and_then(|model| model.model_name.clone())
        .unwrap_or_default();
    let configured = if context_marker(&name).is_some() {
        None
    } else {
        registry
            .store()
            .model(name.trim())
            .await
            .ok()
            .flatten()
            .and_then(|model| model.context_window_tokens)
    };
    let token_limit = token_limit_for(&name, configured);
    tracing::info!(%name, token_limit, "GetEffectiveTokenLimit");
    proto(GetEffectiveTokenLimitResponse { token_limit })
}

/// Catalog default is 1M. A picker `context=` marker on the model name wins.
/// Otherwise a configured model window is used when the RPC names that model.
pub(crate) fn token_limit_for(model_name: &str, configured: Option<u64>) -> i32 {
    if let Some(tokens) = context_marker(model_name) {
        return clamp_tokens(tokens);
    }
    clamp_tokens(configured.unwrap_or(1_000_000))
}

fn context_marker(model_name: &str) -> Option<u64> {
    let rest = model_name.split("context=").nth(1)?;
    let token = rest.split([',', ']', ' ', '&']).next()?.trim();
    crate::model::parse_token_count(token)
}

fn clamp_tokens(tokens: u64) -> i32 {
    tokens.min(i32::MAX as u64) as i32
}

async fn empty_ok() -> Response<Body> {
    tracing::debug!("ux stub empty-OK RPC");
    let mut response = Response::new(Body::from(Vec::<u8>::new()));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response
}

fn proto(message: impl Message) -> Response<Body> {
    let body = message.encode_to_vec();
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::{clean_model_title, fallback_title, token_limit_for};

    #[test]
    fn title_fallback_uses_the_first_line_up_to_50_characters() {
        assert_eq!(fallback_title(""), "Chat");
        assert_eq!(fallback_title("  \nFix the token meter\nmore"), "Fix the token meter");
        let long = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
        assert_eq!(fallback_title(long).chars().count(), 50);
        assert_eq!(
            clean_model_title("\"Plan the context meter now please extra\"").as_deref(),
            Some("Plan the context meter now please")
        );
        assert!(clean_model_title("   ").is_none());
    }

    #[test]
    fn token_limit_uses_the_picker_or_the_one_million_default() {
        assert_eq!(
            token_limit_for("hash[context=200k,reasoning=off]", Some(1_000_000)),
            200_000
        );
        assert_eq!(token_limit_for("hash", None), 1_000_000);
        assert_eq!(token_limit_for("hash", Some(356_000)), 356_000);
    }
}
