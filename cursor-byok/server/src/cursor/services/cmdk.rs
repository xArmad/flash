//! Local Cmd-K (`aiserver.v1.CmdKService`) → BYOK/Pi Flash.
//!
//! Owner 2026-10-22: Cmd-K used to stay upstream (`supports_cmd_k: false`).
//! Paths are now local. We decode enough of `StreamCmdKRequest` to pull the
//! query + selection + file context, call the same provider as Agent (Pi slot),
//! and stream `Chat` (chat_mode) or a single-span `EditStart/EditStream/EditEnd`
//! replacement of the selection. Rerank/chunks stubs return empty so the UI
//! does not block on Cursor cloud.
//!
//! `aiserver_v1.proto` is not fully compiled (duplicates); this file owns the
//! Cmd-K wire subset the same way `proto.rs` owns Bidi/commit subsets.
use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    body::{to_bytes, Body},
    extract::State,
    http::{header, HeaderValue, Request, Response, StatusCode},
    routing::post,
    Router,
};
use bytes::Bytes;
use futures_util::StreamExt;
use prost::Message;
use tokio_util::sync::CancellationToken;

use crate::{
    cursor::{protocol::connect, transport::TransportRegistry},
    model::{
        ContentPart, ModelInvocation, ModelRequest, ModelSpec, ProjectedContent, ProjectedMessage,
        PromptSpec, Role,
    },
    provider::{ModelEvent, Provider},
    Error, Result,
};

pub const CMDK_PATHS: [&str; 6] = [
    "/aiserver.v1.CmdKService/StreamCmdK",
    "/aiserver.v1.CmdKService/StreamHypermode",
    "/aiserver.v1.CmdKService/RerankCmdKContext",
    "/aiserver.v1.CmdKService/StreamTerminalCmdK",
    "/aiserver.v1.CmdKService/RerankTerminalCmdKContext",
    "/aiserver.v1.CmdKService/GetRelevantChunks",
];

pub fn is_cmdk_path(path: &str) -> bool {
    CMDK_PATHS.contains(&path)
}

pub fn router() -> Router<TransportRegistry> {
    Router::new()
        .route("/aiserver.v1.CmdKService/StreamCmdK", post(stream_cmd_k))
        .route(
            "/aiserver.v1.CmdKService/StreamHypermode",
            post(stream_cmd_k),
        )
        .route(
            "/aiserver.v1.CmdKService/StreamTerminalCmdK",
            post(stream_terminal_cmd_k),
        )
        .route(
            "/aiserver.v1.CmdKService/RerankCmdKContext",
            post(rerank_empty),
        )
        .route(
            "/aiserver.v1.CmdKService/RerankTerminalCmdKContext",
            post(rerank_empty),
        )
        .route(
            "/aiserver.v1.CmdKService/GetRelevantChunks",
            post(chunks_empty_stream),
        )
}

async fn stream_cmd_k(
    State(registry): State<TransportRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .map_err(|error| Error::Protocol(format!("cannot read Cmd-K body: {error}")))?;
    let decoded: StreamCmdKRequest = connect::decode_unary(&body)?;
    let extracted = extract_prompt(&decoded);
    if extracted.query.trim().is_empty() {
        return Err(Error::Protocol("Cmd-K query is empty".into()));
    }
    let model_id = resolve_model_id(&registry, decoded.options.as_ref()).await?;
    let chat_mode = decoded
        .options
        .as_ref()
        .map(|options| options.chat_mode)
        .unwrap_or(false);
    let text = generate_text(
        registry.conversations().dependencies().provider.clone(),
        &model_id,
        format_user_content(&extracted),
    )
    .await?;

    let frames = if chat_mode || extracted.selection_lines.is_empty() {
        vec![wrap_chat(&text)?]
    } else {
        edit_frames(&extracted, &text)?
    };
    Ok(stream_frames(frames))
}

async fn stream_terminal_cmd_k(
    State(registry): State<TransportRegistry>,
    request: Request<Body>,
) -> Result<Response<Body>> {
    // Wave 7: decode body like StreamCmdK when possible (same context_items shape
    // often). Never ignore the user's terminal query.
    let body = to_bytes(request.into_body(), usize::MAX)
        .await
        .map_err(|error| Error::Protocol(format!("cannot read Terminal Cmd-K body: {error}")))?;
    let user_content = match connect::decode_unary::<StreamCmdKRequest>(&body) {
        Ok(decoded) => {
            let extracted = extract_prompt(&decoded);
            if extracted.query.trim().is_empty() {
                "Terminal Cmd-K: suggest a single shell command. Reply with the command only."
                    .into()
            } else {
                format!(
                    "Terminal Cmd-K request:\n{}\n\nReply with a single shell command only. No markdown fences.",
                    extracted.query.trim()
                )
            }
        }
        Err(_) => {
            "Terminal Cmd-K: suggest a single shell command. Reply with the command only.".into()
        }
    };
    let model_id = resolve_model_id(&registry, None).await?;
    let text = generate_text(
        registry.conversations().dependencies().provider.clone(),
        &model_id,
        user_content,
    )
    .await?;
    Ok(stream_frames(vec![wrap_chat(&text)?]))
}

async fn rerank_empty() -> Result<Response<Body>> {
    let mut response = Response::new(Body::from(Vec::<u8>::new()));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/proto"),
    );
    Ok(response)
}

async fn chunks_empty_stream() -> Result<Response<Body>> {
    Ok(stream_frames(Vec::new()))
}

fn stream_frames(frames: Vec<Bytes>) -> Response<Body> {
    let stream = async_stream::stream! {
        for frame in frames {
            yield Ok::<Bytes, Infallible>(frame);
        }
        yield Ok::<Bytes, Infallible>(connect::encode_end_stream());
    };
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/connect+proto"),
    );
    response
}

fn wrap_chat(text: &str) -> Result<Bytes> {
    connect::encode_message(&StreamCmdKResponseContextWrapped {
        response: Some(
            stream_cmd_k_response_context_wrapped::Response::RealResponse(StreamCmdKResponse {
                response: Some(stream_cmd_k_response::Response::Chat(
                    stream_cmd_k_response::Chat {
                        text: text.to_owned(),
                    },
                )),
            }),
        ),
    })
}

fn edit_frames(extracted: &Extracted, text: &str) -> Result<Vec<Bytes>> {
    let start = extracted.selection_start.max(1);
    let end = start + extracted.selection_lines.len().max(1) as i32;
    let path = extracted.path.clone();
    let edit_id = 1;
    Ok(vec![
        connect::encode_message(&StreamCmdKResponseContextWrapped {
            response: Some(
                stream_cmd_k_response_context_wrapped::Response::RealResponse(StreamCmdKResponse {
                    response: Some(stream_cmd_k_response::Response::EditStart(
                        stream_cmd_k_response::EditStart {
                            start_line_number: start,
                            edit_id,
                            max_end_line_number_exclusive: Some(end),
                            file_path: path.clone(),
                        },
                    )),
                }),
            ),
        })?,
        connect::encode_message(&StreamCmdKResponseContextWrapped {
            response: Some(
                stream_cmd_k_response_context_wrapped::Response::RealResponse(StreamCmdKResponse {
                    response: Some(stream_cmd_k_response::Response::EditStream(
                        stream_cmd_k_response::EditStream {
                            text: text.to_owned(),
                            edit_id,
                            file_path: path.clone(),
                        },
                    )),
                }),
            ),
        })?,
        connect::encode_message(&StreamCmdKResponseContextWrapped {
            response: Some(
                stream_cmd_k_response_context_wrapped::Response::RealResponse(StreamCmdKResponse {
                    response: Some(stream_cmd_k_response::Response::EditEnd(
                        stream_cmd_k_response::EditEnd {
                            end_line_number_exclusive: end,
                            edit_id,
                            file_path: path,
                        },
                    )),
                }),
            ),
        })?,
    ])
}

struct Extracted {
    query: String,
    path: Option<String>,
    selection_lines: Vec<String>,
    selection_start: i32,
    file_lines: Vec<(i32, String)>,
}

fn extract_prompt(request: &StreamCmdKRequest) -> Extracted {
    let mut query = String::new();
    let mut path = None;
    let mut selection_lines = Vec::new();
    let mut selection_start = 1;
    let mut file_lines = Vec::new();

    for item in &request.context_items {
        let context = match &item.item {
            Some(potentially_cached_context_item::Item::ContextItem(context)) => context,
            _ => continue,
        };
        match &context.item {
            Some(context_item::Item::CmdKQuery(q)) if !q.query.is_empty() => {
                query = q.query.clone();
            }
            Some(context_item::Item::CmdKSelection(sel)) => {
                selection_lines = sel.lines.clone();
                selection_start = sel.start_line_number.max(1);
            }
            Some(context_item::Item::CmdKImmediateContext(ctx)) => {
                path = Some(ctx.relative_workspace_path.clone());
                file_lines = ctx
                    .lines
                    .iter()
                    .map(|line| (line.line_number, line.line.clone()))
                    .collect();
            }
            Some(context_item::Item::CmdKQueryHistory(hist)) => {
                if let Some(q) = &hist.query {
                    if !q.query.is_empty() {
                        query = q.query.clone();
                    }
                }
                if let Some(sel) = &hist.selection {
                    selection_lines = sel.lines.clone();
                    selection_start = sel.start_line_number.max(1);
                }
                if let Some(ctx) = &hist.immediate_context {
                    path = Some(ctx.relative_workspace_path.clone());
                    file_lines = ctx
                        .lines
                        .iter()
                        .map(|line| (line.line_number, line.line.clone()))
                        .collect();
                }
            }
            _ => {}
        }
    }

    Extracted {
        query,
        path,
        selection_lines,
        selection_start,
        file_lines,
    }
}

fn format_user_content(extracted: &Extracted) -> String {
    let mut parts = vec![format!("Cmd-K request:\n{}", extracted.query.trim())];
    if let Some(path) = &extracted.path {
        parts.push(format!("File: {path}"));
    }
    if !extracted.selection_lines.is_empty() {
        parts.push(format!(
            "Selected lines starting at {}:\n```\n{}\n```",
            extracted.selection_start,
            extracted.selection_lines.join("\n")
        ));
    }
    if !extracted.file_lines.is_empty() {
        let snippet = extracted
            .file_lines
            .iter()
            .take(80)
            .map(|(n, line)| format!("{n}|{line}"))
            .collect::<Vec<_>>()
            .join("\n");
        parts.push(format!("Nearby file context:\n{snippet}"));
    }
    parts.push(
        "Reply with the edited code only when replacing a selection; otherwise answer briefly."
            .into(),
    );
    parts.join("\n\n")
}

async fn resolve_model_id(
    registry: &TransportRegistry,
    options: Option<&CmdKOptions>,
) -> Result<String> {
    if let Some(name) = options
        .and_then(|options| options.model_details.as_ref())
        .and_then(|details| details.model_name.as_deref())
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        if registry.store().model(name).await?.is_some() {
            return Ok(name.to_owned());
        }
        tracing::warn!(model = name, "Cmd-K model not in store; using first BYOK model");
    }
    let models = registry.store().models().await?;
    models
        .into_iter()
        .next()
        .map(|model| model.model_hash)
        .ok_or_else(|| Error::Provider("no BYOK model configured for Cmd-K".into()))
}

async fn generate_text(
    provider: Arc<dyn Provider>,
    model_id: &str,
    user_content: String,
) -> Result<String> {
    let call_id = format!("cmdk-{}", uuid::Uuid::new_v4());
    let invocation = ModelInvocation {
        call_id: call_id.clone(),
        run_id: call_id.clone(),
        conversation_id: call_id,
        provider_call_index: 0,
        request: ModelRequest {
            prompt: PromptSpec {
                instructions: "You are Cursor Cmd-K on Pi Flash. Be concise.".into(),
                tools: Vec::new(),
            },
            model: ModelSpec {
                max_output_tokens: Some(8_000),
                ..ModelSpec::new(model_id.to_owned())
            },
            history: vec![ProjectedMessage {
                message_id: "cmdk".into(),
                role: Role::User,
                content: ProjectedContent::Parts(vec![ContentPart::Text { text: user_content }]),
            }],
        },
    };
    let cancellation = CancellationToken::new();
    let stream = provider.stream(invocation, cancellation);
    let mut accumulated = String::new();
    tokio::time::timeout(Duration::from_secs(120), async {
        futures_util::pin_mut!(stream);
        while let Some(event) = stream.next().await {
            match event? {
                ModelEvent::TextDelta(delta) => accumulated.push_str(&delta),
                ModelEvent::Done(_) => break,
                ModelEvent::ToolCallStart { .. } => {
                    return Err(Error::Provider("Cmd-K must not invoke tools".into()));
                }
                _ => {}
            }
        }
        Ok::<(), Error>(())
    })
    .await
    .map_err(|_| Error::Provider("Cmd-K generation timed out".into()))??;
    if accumulated.trim().is_empty() {
        return Err(Error::Provider("Cmd-K generated empty text".into()));
    }
    Ok(accumulated)
}

// --- Hand-written wire subset ---

#[derive(Clone, PartialEq, Message)]
struct StreamCmdKRequest {
    #[prost(message, repeated, tag = "1")]
    context_items: Vec<PotentiallyCachedContextItem>,
    #[prost(message, optional, tag = "2")]
    options: Option<CmdKOptions>,
    #[prost(string, tag = "6")]
    session_id: String,
}

#[derive(Clone, PartialEq, Message)]
struct CmdKOptions {
    #[prost(bool, tag = "1")]
    chat_mode: bool,
    #[prost(message, optional, tag = "3")]
    model_details: Option<ModelDetailsWire>,
}

#[derive(Clone, PartialEq, Message)]
struct ModelDetailsWire {
    #[prost(string, optional, tag = "1")]
    model_name: Option<String>,
}

#[derive(Clone, PartialEq, Message)]
struct PotentiallyCachedContextItem {
    #[prost(oneof = "potentially_cached_context_item::Item", tags = "1, 2")]
    item: Option<potentially_cached_context_item::Item>,
}

mod potentially_cached_context_item {
    use super::*;
    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum Item {
        #[prost(message, tag = "1")]
        ContextItem(ContextItem),
        #[prost(string, tag = "2")]
        ContextItemHash(String),
    }
}

#[derive(Clone, PartialEq, Message)]
struct ContextItem {
    #[prost(oneof = "context_item::Item", tags = "4, 5, 6, 7")]
    item: Option<context_item::Item>,
}

mod context_item {
    use super::*;
    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum Item {
        #[prost(message, tag = "4")]
        CmdKSelection(CmdKSelection),
        #[prost(message, tag = "5")]
        CmdKImmediateContext(CmdKImmediateContext),
        #[prost(message, tag = "6")]
        CmdKQuery(CmdKQuery),
        #[prost(message, tag = "7")]
        CmdKQueryHistory(CmdKQueryHistory),
    }
}

#[derive(Clone, PartialEq, Message)]
struct CmdKQuery {
    #[prost(string, tag = "1")]
    query: String,
}

#[derive(Clone, PartialEq, Message)]
struct CmdKSelection {
    #[prost(string, repeated, tag = "1")]
    lines: Vec<String>,
    #[prost(int32, tag = "2")]
    start_line_number: i32,
}

#[derive(Clone, PartialEq, Message)]
struct CmdKImmediateContext {
    #[prost(string, tag = "1")]
    relative_workspace_path: String,
    #[prost(message, repeated, tag = "2")]
    lines: Vec<CmdKLine>,
    #[prost(int32, tag = "3")]
    total_number_of_lines_in_file: i32,
}

#[derive(Clone, PartialEq, Message)]
struct CmdKLine {
    #[prost(string, tag = "1")]
    line: String,
    #[prost(int32, tag = "2")]
    line_number: i32,
}

#[derive(Clone, PartialEq, Message)]
struct CmdKQueryHistory {
    #[prost(message, optional, tag = "1")]
    query: Option<CmdKQuery>,
    #[prost(message, optional, tag = "2")]
    immediate_context: Option<CmdKImmediateContext>,
    #[prost(message, optional, tag = "3")]
    selection: Option<CmdKSelection>,
}

#[derive(Clone, PartialEq, Message)]
struct StreamCmdKResponseContextWrapped {
    #[prost(oneof = "stream_cmd_k_response_context_wrapped::Response", tags = "1")]
    response: Option<stream_cmd_k_response_context_wrapped::Response>,
}

mod stream_cmd_k_response_context_wrapped {
    use super::*;
    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum Response {
        #[prost(message, tag = "1")]
        RealResponse(StreamCmdKResponse),
    }
}

#[derive(Clone, PartialEq, Message)]
struct StreamCmdKResponse {
    #[prost(oneof = "stream_cmd_k_response::Response", tags = "1, 2, 3, 4")]
    response: Option<stream_cmd_k_response::Response>,
}

mod stream_cmd_k_response {
    use prost::Message;

    #[derive(Clone, PartialEq, ::prost::Oneof)]
    pub enum Response {
        #[prost(message, tag = "1")]
        EditStart(EditStart),
        #[prost(message, tag = "2")]
        EditStream(EditStream),
        #[prost(message, tag = "3")]
        EditEnd(EditEnd),
        #[prost(message, tag = "4")]
        Chat(Chat),
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct Chat {
        #[prost(string, tag = "1")]
        pub text: String,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct EditStart {
        #[prost(int32, tag = "1")]
        pub start_line_number: i32,
        #[prost(int32, tag = "2")]
        pub edit_id: i32,
        #[prost(int32, optional, tag = "3")]
        pub max_end_line_number_exclusive: Option<i32>,
        #[prost(string, optional, tag = "4")]
        pub file_path: Option<String>,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct EditStream {
        #[prost(string, tag = "1")]
        pub text: String,
        #[prost(int32, tag = "2")]
        pub edit_id: i32,
        #[prost(string, optional, tag = "3")]
        pub file_path: Option<String>,
    }

    #[derive(Clone, PartialEq, Message)]
    pub struct EditEnd {
        #[prost(int32, tag = "1")]
        pub end_line_number_exclusive: i32,
        #[prost(int32, tag = "2")]
        pub edit_id: i32,
        #[prost(string, optional, tag = "3")]
        pub file_path: Option<String>,
    }
}
