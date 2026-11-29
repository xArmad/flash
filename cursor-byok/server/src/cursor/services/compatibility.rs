//! Routes Cursor metadata calls according to the supplied authentication token.
use axum::{
    body::{to_bytes, Body},
    extract::{Extension, Request, State},
    http::{header, HeaderValue, Response},
};
use prost::Message;

use crate::{
    api::cursor::proxy::{self, CursorProxy},
    cursor::protocol::{connect, proto::agent::v1 as agent},
    local_app, Result,
};

#[derive(Clone, Copy, PartialEq, Message)]
struct EmptyResponse {}

pub async fn available_docs(
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    route(&proxy, request, EmptyResponse {}).await
}

pub async fn effective_user_plugins(
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    route(&proxy, request, EmptyResponse {}).await
}

pub async fn user_privacy_mode(
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    route(&proxy, request, EmptyResponse {}).await
}

pub async fn name_agent(
    State(registry): State<crate::cursor::transport::TransportRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .map_err(|error| crate::Error::Protocol(format!("cannot read request body: {error}")))?;
    let decoded: agent::NameAgentRequest = connect::decode_unary(&body).unwrap_or_default();
    let title = match super::ux_stubs::generate_title_from_text(&registry, &decoded.user_message).await
    {
        Some(title) => title,
        None => super::ux_stubs::fallback_title(&decoded.user_message),
    };
    Ok(proto(agent::NameAgentResponse { name: title }))
}

pub async fn prompt_context_usage(
    State(registry): State<crate::cursor::transport::TransportRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .map_err(|error| crate::Error::Protocol(format!("cannot read request body: {error}")))?;
    let decoded: agent::GetPromptContextUsageRequest =
        connect::decode_unary(&body).unwrap_or_default();
    let usage = registry
        .store()
        .latest_turn_usage(&decoded.conversation_id)
        .await
        .ok()
        .flatten();
    Ok(proto(agent::GetPromptContextUsageResponse {
        snapshot: Some(usage_snapshot(usage.as_ref())),
    }))
}

fn usage_snapshot(usage: Option<&crate::model::Usage>) -> agent::PromptContextUsageSnapshot {
    let Some(usage) = usage else {
        return agent::PromptContextUsageSnapshot::default();
    };
    let mut nodes = vec![usage_node(
        "root",
        None,
        "conversation",
        "Last turn",
        usage.context_input_tokens.or(usage.input_tokens),
    )];
    if let Some(tokens) = usage.output_tokens {
        nodes.push(usage_node(
            "output",
            Some("root"),
            "output",
            "Output",
            Some(tokens),
        ));
    }
    if let Some(tokens) = usage.cache_read_tokens {
        nodes.push(usage_node(
            "cache_read",
            Some("root"),
            "cache_read",
            "Cache read",
            Some(tokens),
        ));
    }
    if let Some(tokens) = usage.reasoning_tokens {
        nodes.push(usage_node(
            "reasoning",
            Some("root"),
            "reasoning",
            "Reasoning",
            Some(tokens),
        ));
    }
    agent::PromptContextUsageSnapshot {
        prompt_context_usage_tree: Some(agent::PromptContextUsageTree {
            schema_version: 1,
            nodes,
        }),
        root_prompt_messages_json: Vec::new(),
    }
}

fn usage_node(
    id: &str,
    parent_id: Option<&str>,
    kind: &str,
    label: &str,
    tokens: Option<u64>,
) -> agent::PromptContextNode {
    let estimated = tokens.unwrap_or(0).min(u32::MAX as u64) as u32;
    agent::PromptContextNode {
        id: id.into(),
        parent_id: parent_id.map(str::to_string),
        kind: kind.into(),
        label: label.into(),
        category_id: kind.into(),
        estimated_tokens: estimated,
        character_count: 0,
        content_available: false,
        source: None,
        inline_content: None,
    }
}

pub async fn update_conversation_metadata(
    Extension(proxy): Extension<CursorProxy>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    route(
        &proxy,
        request,
        agent::UpdateConversationMetadataResponse {},
    )
    .await
}

async fn route<M: Message>(
    proxy: &CursorProxy,
    request: Request<Body>,
    mock: M,
) -> Result<Response<Body>> {
    let local = local_app::request_uses_local_cursor_token(request.headers());
    if local {
        consume_body(request).await?;
        return Ok(proto(mock));
    }
    proxy::forward(Extension(proxy.clone()), request).await
}

async fn consume_body(request: Request<Body>) -> Result<()> {
    to_bytes(request.into_body(), usize::MAX)
        .await
        .map_err(|error| crate::Error::Protocol(format!("cannot read request body: {error}")))?;
    Ok(())
}

fn proto(message: impl Message) -> Response<Body> {
    let body = message.encode_to_vec();
    let length = body.len();
    let mut response = Response::new(Body::from(body));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        HeaderValue::from_str(&length.to_string()).expect("body length is valid"),
    );
    response
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };

    use axum::body::{to_bytes, Bytes};
    use futures_util::stream;

    use super::*;

    #[tokio::test]
    async fn local_response_consumes_request_body_before_replying() {
        let polled = Arc::new(AtomicBool::new(false));
        let observed = polled.clone();
        let body = Body::from_stream(stream::once(async move {
            observed.store(true, Ordering::SeqCst);
            Ok::<_, std::convert::Infallible>(Bytes::from_static(b"request"))
        }));

        consume_body(Request::new(body)).await.unwrap();

        assert!(polled.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn empty_unary_mock_is_bare_protobuf_without_connect_frame() {
        let response = proto(EmptyResponse {});
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "0");
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert!(body.is_empty());
    }
}
