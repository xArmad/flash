//! Implements the Anthropic provider adapter.
use async_stream::try_stream;
use base64::{engine::general_purpose::STANDARD, Engine};
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Value};

use crate::{
    api::byok::Protocol,
    config::ProviderConfig,
    model::{ContentPart, ModelInvocation, ProjectedContent, ProjectedMessage, Role, Usage},
    Error, Result,
};

use super::{
    attempt::{send_once, Attempt},
    map_sse_error, merge_extra_params, provider_event_error,
    recorder::recorded_headers,
    CallRecorder, FinishReason, ModelEvent, Provider, ProviderStream,
};

const DEFAULT_MAX_OUTPUT_TOKENS: u64 = 65_000;

/// What the chat shows when Anthropic declines a request (stop_reason
/// "refusal"). Without a visible line the turn looked empty and Cursor retried
/// it four times as a "Server error".
const REFUSAL_NOTICE: &str = "\n\n[The model declined this request (Anthropic stop_reason: refusal). It was not retried.]";

/// How an Anthropic `stop_reason` ends the turn, and whether it was a refusal.
/// A refusal stops like `end_turn`, but the caller must also show
/// [`REFUSAL_NOTICE`] so the turn is not an empty answer.
fn finish_for_stop_reason(
    stop_reason: Option<&str>,
    saw_tool: bool,
    current: Option<FinishReason>,
) -> (Option<FinishReason>, bool) {
    match stop_reason {
        Some("tool_use") => (Some(FinishReason::ToolUse), false),
        Some("max_tokens" | "model_context_window_exceeded") => (Some(FinishReason::Length), false),
        Some("refusal") => (Some(FinishReason::Stop), true),
        Some("end_turn" | "stop_sequence" | "pause_turn") => (Some(FinishReason::Stop), false),
        None => (current, false),
        Some(_) => (Some(if saw_tool { FinishReason::ToolUse } else { FinishReason::Stop }), false),
    }
}

pub struct AnthropicProvider {
    client: reqwest::Client,
    config: ProviderConfig,
    recorder: Option<CallRecorder>,
}

impl AnthropicProvider {
    pub fn new(client: reqwest::Client, config: ProviderConfig) -> Self {
        Self {
            client,
            config,
            recorder: None,
        }
    }

    pub fn with_recorder(mut self, recorder: Option<CallRecorder>) -> Self {
        self.recorder = recorder;
        self
    }
}

impl Provider for AnthropicProvider {
    fn stream(
        &self,
        invocation: ModelInvocation,
        cancellation: tokio_util::sync::CancellationToken,
    ) -> ProviderStream {
        let client = self.client.clone();
        let config = self.config.clone();
        let recorder = self.recorder.clone();
        Box::pin(try_stream! {
            let ModelInvocation { call_id, request, .. } = invocation;
            let mut messages = anthropic_messages(&request.history)?;
            mark_cache_breakpoint(&mut messages);
            let system = if request.prompt.instructions.is_empty() {
                Value::String(String::new())
            } else {
                json!([{
                    "type": "text",
                    "text": request.prompt.instructions,
                    "cache_control": {"type": "ephemeral"}
                }])
            };
            let max_tokens = request.model.max_output_tokens.or(config.max_output_tokens)
                .unwrap_or(DEFAULT_MAX_OUTPUT_TOKENS);
            let mut body = json!({
                "model": request.model.model_id, "system": system, "messages": messages,
                "max_tokens": max_tokens, "stream": true
            });
            if !request.prompt.tools.is_empty() {
                let tool_count = request.prompt.tools.len();
                body["tools"] = json!(request.prompt.tools.iter().enumerate().map(|(index, tool)| {
                    let mut value = json!({
                        "name": tool.name, "description": tool.description, "input_schema": tool.parameters
                    });
                    if index + 1 == tool_count {
                        value["cache_control"] = json!({"type": "ephemeral"});
                    }
                    value
                }).collect::<Vec<_>>());
            }
            apply_model(&mut body, &request.model)?;
            merge_extra_params(&mut body, &request.model.extra_params)?;
            super::shape_direct_body(Protocol::Messages, &mut body, &config);
            let request_headers = recorded_headers(
                &config,
                &[("content-type", "application/json"), ("anthropic-version", "2023-06-01")],
            );
            if let Some(recorder) = &recorder {
                recorder.request(request_headers.clone(), &body).await?;
            }
            let attempt = send_once(
                "Anthropic",
                || client.post(&config.request_url)
                    .header("x-api-key", &config.api_key).header("anthropic-version", "2023-06-01")
                    .headers(config.custom_headers.clone())
                    .json(&body),
                &cancellation,
                recorder.as_ref(),
            ).await?;
            let Attempt::Response(response) = attempt else { return };
            yield ModelEvent::Start { model_call_id: call_id };
            let chunk_recorder = recorder.clone();
            let chunks = response.bytes_stream()
                .map(|chunk| chunk.map_err(Error::from))
                .then(move |chunk| {
                    let recorder = chunk_recorder.clone();
                    async move {
                        let chunk = chunk?;
                        if let Some(recorder) = recorder { recorder.response_chunk(&chunk).await?; }
                        Ok::<_, Error>(chunk)
                    }
                });
            let source = chunks.eventsource();
            futures_util::pin_mut!(source);
            let mut block_types = std::collections::BTreeMap::<usize, String>::new();
            let mut thinking_text = std::collections::HashMap::<usize, String>::new();
            let mut thinking_signatures = std::collections::HashMap::<usize, String>::new();
            let mut thinking_blocks = Vec::new();
            let mut finish = None;
            let mut saw_tool = false;
            let mut terminal = false;
            // Anthropic ends a declined request with stop_reason "refusal" and no
            // text. Passed through as an ordinary stop, Cursor saw an empty answer,
            // retried four times and showed "Server error", discarding the thinking
            // that had already streamed (measured 2026-11-29). The turn now ends
            // with a visible line saying the model declined.
            let mut refused = false;
            let mut final_usage = None::<Usage>;
            while let Some(event) = tokio::select! {
                _ = cancellation.cancelled() => { return; }
                event = source.next() => event,
            } {
                let event = event.map_err(|error| map_sse_error("Anthropic", error))?;
                let value: Value = serde_json::from_str(&event.data)?;
                if let Some(error) = provider_event_error("Anthropic", &value) {
                    Err(error)?;
                }
                let data_kind = value.get("type").and_then(Value::as_str);
                let kind = match event.event.as_str() {
                    "" | "message" => data_kind.unwrap_or(event.event.as_str()),
                    kind => kind,
                };
                match kind {
                    "message_start" => if let Some(usage) = value.pointer("/message/usage") {
                        merge_usage(final_usage.get_or_insert_default(), anthropic_usage(usage));
                    },
                    "content_block_start" => {
                        let index = required_u64(&value, "index")? as usize;
                        let block = value.get("content_block").unwrap_or(&Value::Null);
                        let kind = required_string(block, "type")?;
                        block_types.insert(index, kind.into());
                        match kind {
                            "text" => yield ModelEvent::TextStart,
                            "thinking" => {
                                thinking_text.insert(index, String::new());
                                thinking_signatures.insert(index, String::new());
                                yield ModelEvent::ThinkingStart;
                            }
                            "redacted_thinking" => thinking_blocks.push(block.clone()),
                            "tool_use" => {
                                saw_tool = true;
                                yield ModelEvent::ToolCallStart {
                                    index,
                                    call_id: required_string(block, "id")?.into(),
                                    name: required_string(block, "name")?.into(),
                                };
                            }
                            _ => {}
                        }
                    }
                    "content_block_delta" => {
                        let index = required_u64(&value, "index")? as usize;
                        let delta = value.get("delta").unwrap_or(&Value::Null);
                        let delta_kind = required_string(delta, "type")?;
                        if let std::collections::btree_map::Entry::Vacant(entry) = block_types.entry(index) {
                            match delta_kind {
                                "text_delta" => {
                                    entry.insert("text".into());
                                    yield ModelEvent::TextStart;
                                }
                                "thinking_delta" | "signature_delta" => {
                                    entry.insert("thinking".into());
                                    thinking_text.insert(index, String::new());
                                    thinking_signatures.insert(index, String::new());
                                    yield ModelEvent::ThinkingStart;
                                }
                                _ => {}
                            }
                        }
                        match delta_kind {
                            "text_delta" => if let Some(text) = delta.get("text").and_then(Value::as_str) { yield ModelEvent::TextDelta(text.into()); },
                            "thinking_delta" => if let Some(text) = delta.get("thinking").and_then(Value::as_str) {
                                thinking_text.entry(index).or_default().push_str(text);
                                yield ModelEvent::ThinkingDelta(text.into());
                            },
                            "signature_delta" => if let Some(signature) = delta.get("signature").and_then(Value::as_str) {
                                thinking_signatures.entry(index).or_default().push_str(signature);
                            },
                            // Only a client call was announced with ToolCallStart.
                            // A `server_tool_use` block (Anthropic's own web_search)
                            // streams the same delta; forwarding it gave Cursor a
                            // call with no id and no name.
                            "input_json_delta" if block_types.get(&index).is_some_and(|kind| kind == "tool_use") => {
                                if let Some(text) = delta.get("partial_json").and_then(Value::as_str) {
                                    yield ModelEvent::ToolCallArgumentsDelta { index, delta: text.into() };
                                }
                            },
                            _ => {}
                        }
                    }
                    "content_block_stop" => {
                        let index = required_u64(&value, "index")? as usize;
                        if let Some(kind) = block_types.remove(&index) {
                            for event in close_anthropic_block(index, &kind, &mut thinking_text, &mut thinking_signatures, &mut thinking_blocks) {
                                yield event;
                            }
                        }
                    }
                    "message_delta" => {
                        if let Some(usage) = value.get("usage") {
                            merge_usage(final_usage.get_or_insert_default(), anthropic_usage(usage));
                        }
                        let stop_reason = value.pointer("/delta/stop_reason").and_then(Value::as_str);
                        let (next, declined) = finish_for_stop_reason(stop_reason, saw_tool, finish);
                        if declined {
                            refused = true;
                        }
                        finish = next;
                    }
                    "message_stop" => {
                        for (index, kind) in std::mem::take(&mut block_types) {
                            for event in close_anthropic_block(index, &kind, &mut thinking_text, &mut thinking_signatures, &mut thinking_blocks) {
                                yield event;
                            }
                        }
                        terminal = true;
                        if !thinking_blocks.is_empty() {
                            yield ModelEvent::ProviderReplayState(
                                crate::model::ProviderReplayState {
                                    provider_kind: "anthropic".into(),
                                    value: json!({"blocks": std::mem::take(&mut thinking_blocks)}),
                                },
                            );
                        }
                        if let Some(usage) = final_usage {
                            yield ModelEvent::Usage(usage);
                        }
                        if refused {
                            yield ModelEvent::TextDelta(REFUSAL_NOTICE.into());
                        }
                        let finish = match finish {
                            Some(FinishReason::Length) => FinishReason::Length,
                            _ if saw_tool => FinishReason::ToolUse,
                            Some(finish) => finish,
                            None => FinishReason::Stop,
                        };
                        yield ModelEvent::Done(finish);
                    }
                    _ => {}
                }
            }
            if !terminal && finish.is_some() {
                for (index, kind) in std::mem::take(&mut block_types) {
                    for event in close_anthropic_block(index, &kind, &mut thinking_text, &mut thinking_signatures, &mut thinking_blocks) {
                        yield event;
                    }
                }
                if !thinking_blocks.is_empty() {
                    yield ModelEvent::ProviderReplayState(crate::model::ProviderReplayState {
                        provider_kind: "anthropic".into(),
                        value: json!({"blocks": std::mem::take(&mut thinking_blocks)}),
                    });
                }
                if let Some(usage) = final_usage { yield ModelEvent::Usage(usage); }
                if refused {
                    yield ModelEvent::TextDelta(REFUSAL_NOTICE.into());
                }
                terminal = true;
                let finish = match finish {
                    Some(FinishReason::Length) => FinishReason::Length,
                    _ if saw_tool => FinishReason::ToolUse,
                    Some(finish) => finish,
                    None => FinishReason::Stop,
                };
                yield ModelEvent::Done(finish);
            }
            if !terminal {
                Err(Error::Provider("Anthropic stream ended without message_stop".into()))?;
            }
        })
    }
}

fn close_anthropic_block(
    index: usize,
    kind: &str,
    thinking_text: &mut std::collections::HashMap<usize, String>,
    thinking_signatures: &mut std::collections::HashMap<usize, String>,
    thinking_blocks: &mut Vec<Value>,
) -> Vec<ModelEvent> {
    match kind {
        "text" => vec![ModelEvent::TextEnd],
        "thinking" => {
            let thinking = thinking_text.remove(&index).unwrap_or_default();
            let signature = thinking_signatures.remove(&index).unwrap_or_default();
            if !signature.is_empty() {
                thinking_blocks.push(json!({
                    "type": "thinking",
                    "thinking": thinking,
                    "signature": signature,
                }));
            }
            vec![ModelEvent::ThinkingEnd]
        }
        "tool_use" => vec![ModelEvent::ToolCallEnd { index }],
        _ => Vec::new(),
    }
}

fn apply_model(body: &mut Value, model: &crate::model::ModelSpec) -> Result<()> {
    let object = body
        .as_object_mut()
        .ok_or_else(|| Error::Provider("Anthropic request body is not an object".into()))?;
    if model.reasoning.enabled {
        object.insert(
            "thinking".into(),
            json!({"type":"adaptive", "display":"summarized"}),
        );
    }
    if let Some(effort) = anthropic_effort(model.reasoning.effort.as_deref()) {
        object.insert("output_config".into(), json!({"effort":effort}));
    }
    Ok(())
}

/// Anthropic's `output_config.effort` enumerates `low | medium | high | xhigh |
/// max`. This engine's rows also use `off`, `none` and `minimal`, and sending
/// one of those refused the whole turn with 400 "Input should be 'low',
/// 'medium', 'high', 'xhigh' or 'max'" (11 Claude rows, 11-17 11:02-23:42,
/// including every cryptominer subagent). `off` means "do not ask for extra
/// reasoning", which is the API's default when the field is absent, so it is
/// omitted rather than clamped up to a level the child never asked for.
fn anthropic_effort(effort: Option<&str>) -> Option<&str> {
    match effort?.trim().to_ascii_lowercase().as_str() {
        "low" => Some("low"),
        "medium" => Some("medium"),
        "high" => Some("high"),
        "xhigh" => Some("xhigh"),
        "max" => Some("max"),
        // Legacy OpenAI spellings the same vocabulary maps onto.
        "x-high" | "ultra" => Some("xhigh"),
        "minimal" => Some("low"),
        _ => None,
    }
}

/// Test seam: the inference tests drive the real Anthropic body shaping so a
/// child effort that reaches this adapter is proven end to end.
#[cfg(test)]
pub(crate) fn apply_model_for_test(body: &mut Value, model: &crate::model::ModelSpec) {
    apply_model(body, model).expect("anthropic body is an object");
}

fn merge_usage(total: &mut Usage, update: Usage) {
    merge_usage_field(&mut total.input_tokens, update.input_tokens);
    merge_usage_field(&mut total.context_input_tokens, update.context_input_tokens);
    merge_usage_field(&mut total.output_tokens, update.output_tokens);
    merge_usage_field(&mut total.total_tokens, update.total_tokens);
    merge_usage_field(&mut total.cache_read_tokens, update.cache_read_tokens);
    merge_usage_field(&mut total.cache_write_tokens, update.cache_write_tokens);
    merge_usage_field(&mut total.reasoning_tokens, update.reasoning_tokens);
    if let Some(request_tokens) = total
        .context_input_tokens
        .zip(total.output_tokens)
        .and_then(|(input, output)| input.checked_add(output))
    {
        total.total_tokens = Some(request_tokens);
    }
}

fn merge_usage_field(total: &mut Option<u64>, update: Option<u64>) {
    if let Some(update) = update {
        *total = Some(total.map_or(update, |current| current.max(update)));
    }
}

fn anthropic_messages(messages: &[ProjectedMessage]) -> Result<Vec<Value>> {
    let mut output = Vec::new();
    for message in messages {
        match &message.content {
            ProjectedContent::Parts(parts) => {
                let content = anthropic_parts(&message.role, parts)?;
                if !content.is_empty() {
                    push_anthropic(&mut output, role_name(&message.role), content);
                }
            }
            ProjectedContent::ToolResult(result) => {
                let content = if result.provider_parts.is_empty() {
                    Value::String(result.content.clone())
                } else {
                    Value::Array(anthropic_parts(&Role::User, &result.provider_parts)?)
                };
                push_anthropic(
                    &mut output,
                    "user",
                    vec![json!({
                        "type": "tool_result",
                        "tool_use_id": result.call_id,
                        "content": content,
                    })],
                );
            }
            ProjectedContent::Assistant {
                text,
                replay_state,
                calls,
                ..
            } => {
                let mut content = Vec::new();
                if let Some(blocks) = replay_state
                    .as_ref()
                    .filter(|state| state.provider_kind == "anthropic")
                    .and_then(|state| state.value.get("blocks"))
                    .and_then(Value::as_array)
                {
                    content.extend(blocks.iter().cloned());
                }
                if !text.is_empty() {
                    content.push(json!({"type": "text", "text": text}));
                }
                content.extend(calls.iter().map(|call| {
                    json!({
                        "type": "tool_use",
                        "id": call.call_id,
                        "name": call.name,
                        "input": call.arguments,
                    })
                }));
                if !content.is_empty() {
                    push_anthropic(&mut output, "assistant", content);
                }
            }
        }
    }
    Ok(output)
}

fn mark_cache_breakpoint(messages: &mut [Value]) {
    let Some(message) = messages
        .iter_mut()
        .rev()
        .find(|message| message.get("role").and_then(Value::as_str) == Some("user"))
    else {
        return;
    };
    let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    for block in content.iter_mut().rev() {
        let kind = block.get("type").and_then(Value::as_str);
        if !matches!(kind, Some("text" | "image" | "tool_result")) {
            continue;
        }
        if let Some(block) = block.as_object_mut() {
            block.insert("cache_control".into(), json!({"type": "ephemeral"}));
            return;
        }
    }
}

fn anthropic_parts(role: &Role, parts: &[ContentPart]) -> Result<Vec<Value>> {
    parts
        .iter()
        .filter_map(|part| match part {
            ContentPart::Text { text } if text.is_empty() => None,
            ContentPart::Text { text } => Some(Ok(json!({"type":"text", "text":text}))),
            ContentPart::Image { mime_type, data } if *role == Role::User => Some(Ok(json!({
                "type":"image",
                "source":{
                    "type":"base64",
                    "media_type":mime_type,
                    "data":STANDARD.encode(data),
                },
            }))),
            ContentPart::Image { .. } => Some(Err(Error::Protocol(
                "Anthropic only accepts images in user messages".into(),
            ))),
        })
        .collect()
}

fn push_anthropic(output: &mut Vec<Value>, role: &str, mut content: Vec<Value>) {
    if let Some(last) = output
        .last_mut()
        .filter(|last| last.get("role").and_then(Value::as_str) == Some(role))
    {
        if let Some(existing) = last.get_mut("content").and_then(Value::as_array_mut) {
            existing.append(&mut content);
            return;
        }
    }
    output.push(json!({"role":role, "content":content}));
}

fn role_name(role: &Role) -> &'static str {
    match role {
        Role::System => "user",
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Tool => "user",
    }
}

fn required_string<'a>(value: &'a Value, name: &str) -> Result<&'a str> {
    value
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Provider(format!("Anthropic event is missing {name}")))
}

fn required_u64(value: &Value, name: &str) -> Result<u64> {
    value
        .get(name)
        .and_then(Value::as_u64)
        .ok_or_else(|| Error::Provider(format!("Anthropic event is missing {name}")))
}

pub(crate) fn anthropic_usage(value: &Value) -> Usage {
    let input_tokens = value.get("input_tokens").and_then(Value::as_u64);
    let cache_read_tokens = value.get("cache_read_input_tokens").and_then(Value::as_u64);
    let cache_write_tokens = value
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64);
    let context_input_tokens = input_tokens.map(|input| {
        input
            .saturating_add(cache_read_tokens.unwrap_or_default())
            .saturating_add(cache_write_tokens.unwrap_or_default())
    });
    Usage {
        input_tokens,
        context_input_tokens,
        output_tokens: value.get("output_tokens").and_then(Value::as_u64),
        total_tokens: value.get("total_tokens").and_then(Value::as_u64),
        cache_read_tokens,
        cache_write_tokens,
        reasoning_tokens: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::byok::shape_native_body;

    /// Measured 2026-12-12, chat cda5bf46: a `server_tool_use` block is run by
    /// Anthropic, not by Cursor. Its start was skipped but its arguments were
    /// still forwarded, so Cursor received a call with no id and no name and
    /// the chat was refused on every later turn.
    #[tokio::test]
    async fn a_server_side_search_is_never_streamed_as_a_client_tool_call() {
        let events = stream_canned(concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":1,\"output_tokens\":0}}}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"server_tool_use\",\"id\":\"srvtoolu_1\",\"name\":\"web_search\",\"input\":{}}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"query\\\":\\\"x\\\"}\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"Shell\",\"input\":{}}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":1}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n",
        ))
        .await;
        let started = events
            .iter()
            .filter_map(|event| match event {
                ModelEvent::ToolCallStart { index, name, .. } => Some((*index, name.as_str())),
                _ => None,
            })
            .collect::<Vec<_>>();
        let argued = events
            .iter()
            .filter_map(|event| match event {
                ModelEvent::ToolCallArgumentsDelta { index, .. } => Some(*index),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(started, [(1, "Shell")]);
        assert_eq!(argued, [1], "arguments only for a call that was started");
    }

    /// Hole E, 2026-11-29: the refusal fix over a real socket. A local server
    /// answers exactly as Anthropic does when it declines (stop_reason
    /// "refusal", no content block). The provider must end the turn with the
    /// visible declined line, so Cursor gets text instead of an empty answer
    /// it would retry four times as a "Server error".
    #[tokio::test]
    async fn a_refusal_over_a_real_socket_shows_the_declined_line() {
        let mut texts = Vec::new();
        let mut done = None;
        for event in stream_canned(concat!(
            "event: message_start\n",
            "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_t\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"claude-refusal-test\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":12,\"output_tokens\":0}}}\n\n",
            "event: message_delta\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"refusal\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":0}}\n\n",
            "event: message_stop\n",
            "data: {\"type\":\"message_stop\"}\n\n",
        ))
        .await
        {
            match event {
                ModelEvent::TextDelta(text) => texts.push(text),
                ModelEvent::Done(finish) => done = Some(finish),
                _ => {}
            }
        }
        let shown = texts.concat();
        assert!(
            shown.contains("The model declined this request"),
            "the declined line must reach the chat; got {shown:?}"
        );
        assert!(matches!(done, Some(FinishReason::Stop)), "the turn ends normally; got {done:?}");
    }

    /// Every event the provider yields when a local server answers `events`.
    async fn stream_canned(events: &'static str) -> Vec<ModelEvent> {
        use crate::config::ProviderKind;
        use crate::model::{ModelRequest, ModelSpec, PromptSpec};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_util::sync::CancellationToken;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            // Read the whole request (headers + body) before answering.
            let mut request = Vec::new();
            let mut chunk = [0_u8; 8192];
            loop {
                let read = socket.read(&mut chunk).await.unwrap_or(0);
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
                let text = String::from_utf8_lossy(&request);
                if let Some(split) = text.find("\r\n\r\n") {
                    let length = text[..split]
                        .lines()
                        .find_map(|line| {
                            let lower = line.to_ascii_lowercase();
                            lower.strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))
                        })
                        .unwrap_or(0);
                    if request.len() >= split + 4 + length {
                        break;
                    }
                }
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                events.len(),
                events
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            let _ = socket.shutdown().await;
        });

        let config = ProviderConfig {
            kind: ProviderKind::Anthropic,
            request_url: format!("http://{address}/v1/messages"),
            api_key: "test-key".into(),
            custom_headers: reqwest::header::HeaderMap::new(),
            max_output_tokens: Some(64),
            request_timeout: std::time::Duration::from_secs(10),
            allowed_body_fields: None,
            task_models: None,
        };
        let provider = AnthropicProvider::new(reqwest::Client::new(), config);
        let invocation = ModelInvocation {
            call_id: "refusal-e2e".into(),
            run_id: "refusal-e2e".into(),
            conversation_id: "refusal-e2e".into(),
            provider_call_index: 0,
            request: ModelRequest {
                prompt: PromptSpec {
                    instructions: "test".into(),
                    tools: Vec::new(),
                },
                model: ModelSpec::new("claude-refusal-test"),
                history: Vec::new(),
            },
        };
        let mut stream = provider.stream(invocation, CancellationToken::new());
        let mut seen = Vec::new();
        while let Some(event) = stream.next().await {
            seen.push(event.expect("a canned stream must not be an error"));
        }
        seen
    }

    /// Measured 2026-11-17: every Claude row was sent `output_config.effort`
    /// `off` (Task children default to it) and Anthropic refused the whole
    /// turn: "output_config.effort: Input should be 'low', 'medium', 'high',
    /// 'xhigh' or 'max'" — 11 rows, 11:02 to 23:42, including every
    /// cryptominer subagent.
    #[test]
    fn an_off_effort_is_omitted_instead_of_refused_by_anthropic() {
        let mut body = json!({"model": "claude-opus-5-5", "messages": []});
        let mut model = crate::model::ModelSpec::new("claude-opus-5-5");
        model.reasoning.effort = Some("off".into());
        model.reasoning.enabled = true;
        apply_model(&mut body, &model).unwrap();
        assert!(
            body.get("output_config").is_none(),
            "off must not reach Anthropic: {body}"
        );

        // A level the API enumerates passes through untouched.
        for effort in ["low", "medium", "high", "xhigh", "max"] {
            let mut body = json!({"model": "claude-opus-5-5", "messages": []});
            model.reasoning.effort = Some(effort.into());
            apply_model(&mut body, &model).unwrap();
            assert_eq!(body["output_config"]["effort"], json!(effort), "{effort}");
        }

        // The engine's other "no extra reasoning" and alias spellings map onto
        // the enumerated vocabulary rather than being forwarded.
        assert_eq!(anthropic_effort(Some("none")), None);
        assert_eq!(anthropic_effort(Some("minimal")), Some("low"));
        assert_eq!(anthropic_effort(Some("ultra")), Some("xhigh"));
        assert_eq!(anthropic_effort(None), None);
    }

    #[test]
    fn cached_tokens_are_included_once_in_anthropic_context_input() {
        let usage = anthropic_usage(&serde_json::json!({
            "input_tokens": 10,
            "output_tokens": 5,
            "cache_read_input_tokens": 20,
            "cache_creation_input_tokens": 30
        }));

        assert_eq!(usage.input_tokens, Some(10));
        assert_eq!(usage.context_input_tokens, Some(60));
        assert_eq!(usage.output_tokens, Some(5));
    }

    #[test]
    fn a_refusal_stops_the_turn_and_is_flagged_so_it_is_shown() {
        // Measured 2026-11-29: Anthropic answered a request with stop_reason
        // "refusal" and no text; passed through as a plain stop, Cursor saw an
        // empty answer, retried four times and showed "Server error".
        let (finish, refused) = finish_for_stop_reason(Some("refusal"), false, None);
        assert_eq!(finish, Some(FinishReason::Stop));
        assert!(refused, "a refusal must be flagged so the notice is emitted");
        let (finish, refused) = finish_for_stop_reason(Some("end_turn"), false, None);
        assert_eq!(finish, Some(FinishReason::Stop));
        assert!(!refused, "an ordinary end of turn is not a refusal");
        let (finish, refused) = finish_for_stop_reason(Some("tool_use"), true, None);
        assert_eq!(finish, Some(FinishReason::ToolUse));
        assert!(!refused);
        let (finish, refused) = finish_for_stop_reason(None, false, Some(FinishReason::Length));
        assert_eq!(finish, Some(FinishReason::Length), "a delta without a stop reason keeps the current one");
        assert!(!refused);
        assert!(REFUSAL_NOTICE.contains("declined") && REFUSAL_NOTICE.contains("not retried"));
    }

    #[test]
    fn streamed_anthropic_usage_includes_cached_input_in_total() {
        let mut usage = Usage::default();
        merge_usage(
            &mut usage,
            anthropic_usage(&serde_json::json!({
                "input_tokens": 414,
                "output_tokens": 0,
                "cache_read_input_tokens": 100_352,
                "cache_creation_input_tokens": 0
            })),
        );
        merge_usage(
            &mut usage,
            anthropic_usage(&serde_json::json!({"output_tokens": 191})),
        );

        assert_eq!(usage.input_tokens, Some(414));
        assert_eq!(usage.cache_read_tokens, Some(100_352));
        assert_eq!(usage.cache_write_tokens, Some(0));
        assert_eq!(usage.context_input_tokens, Some(100_766));
        assert_eq!(usage.output_tokens, Some(191));
        assert_eq!(usage.total_tokens, Some(100_957));
    }

    #[test]
    fn anthropic_direct_body_gets_the_same_native_quality_layer() {
        let repeated = format!(
            "<agent_skills>\n{}\n</agent_skills>\n<user_query>turn</user_query>",
            "s".repeat(400)
        );
        let long = (0..600)
            .map(|index| format!("line {index} {}", "q".repeat(60)))
            .collect::<Vec<_>>()
            .join("\n");
        let mut body = json!({
            "model": "claude-sonnet-5-5",
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": repeated}]},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "toolu_1", "name": "Shell", "input": {"command": "report"}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": format!("{long}\nTAIL-CODE")}]},
                {"role": "user", "content": [{"type": "text", "text": repeated}]}
            ]
        });
        shape_native_body(Protocol::Messages, &mut body);
        let second = body["messages"][3]["content"][0]["text"].as_str().unwrap();
        assert!(!second.contains(&"s".repeat(400)), "repeated Anthropic block was not deduped");
        let shell = body["messages"][2]["content"][0]["content"].as_str().unwrap();
        assert!(shell.contains("TAIL-CODE"), "tail code was lost");
        assert!(shell.chars().count() < 30_000, "Anthropic result was not capped: {}", shell.chars().count());
        assert!(shell.contains("truncated"), "Anthropic result has no cap marker");
    }
}
