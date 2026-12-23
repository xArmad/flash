//! Implements the OpenAI Chat Completions provider adapter.
use std::collections::BTreeMap;

use async_stream::try_stream;
use base64::{engine::general_purpose::STANDARD, Engine};
use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Map, Value};

use crate::{
    api::byok::Protocol,
    config::ProviderConfig,
    model::{
        ContentPart, ModelInvocation, ModelLatency, ProjectedContent, ProjectedMessage, Role,
        ToolCallContent, Usage,
    },
    Error, Result,
};

use super::{
    apply_body_allowlist, apply_openai_prompt_cache_key,
    attempt::{send_once, Attempt},
    map_sse_error, merge_extra_params, provider_event_error,
    recorder::recorded_headers,
    CallRecorder, FinishReason, ModelEvent, Provider, ProviderStream,
};

#[derive(Default)]
struct ChatToolState {
    call_id: String,
    name: String,
    arguments: String,
    emitted_arguments: usize,
    started: bool,
}

pub struct OpenAiChatProvider {
    client: reqwest::Client,
    config: ProviderConfig,
    recorder: Option<CallRecorder>,
}

impl OpenAiChatProvider {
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

impl Provider for OpenAiChatProvider {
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
            tracing::debug!(
                model = %request.model.model_id,
                call_id = %call_id,
                history_len = request.history.len(),
                tools_count = request.prompt.tools.len(),
                "OpenAI Chat provider stream started"
            );
            let messages = openai_chat_messages(
                &request.prompt.instructions,
                &request.history,
            )?;
            let wire_model = request
                .model
                .provider_model_id
                .clone()
                .unwrap_or_else(|| request.model.model_id.clone());
            let mut body = json!({
                "model": wire_model,
                "messages": messages,
                "stream": true,
                "stream_options": {"include_usage": true}
            });
            if !request.prompt.tools.is_empty() {
                body["tools"] = json!(request.prompt.tools.iter().map(|tool| json!({"type":"function","function":{
                    "name": tool.name, "description": tool.description, "parameters": tool.parameters
                }})).collect::<Vec<_>>());
            }
            apply_model(
                &mut body,
                &request.model,
                config.max_output_tokens,
                &config.request_url,
            )?;
            merge_extra_params(&mut body, &request.model.extra_params)?;
            apply_openai_prompt_cache_key(&mut body, &request.model.model_id)?;
            apply_body_allowlist(&mut body, config.allowed_body_fields.as_ref())?;
            super::shape_direct_body(Protocol::Chat, &mut body, &config);
            let request_headers = recorded_headers(&config, &[("content-type", "application/json")]);
            if let Some(recorder) = &recorder {
                recorder.request(request_headers.clone(), &body).await?;
            }
            let attempt = send_once(
                "OpenAI Chat",
                || client.post(&config.request_url)
                    .bearer_auth(&config.api_key).headers(config.custom_headers.clone()).json(&body),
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
            let mut text_open = false;
            let mut thinking_open = false;
            let mut reasoning = String::new();
            let mut tools = BTreeMap::<usize, ChatToolState>::new();
            let mut final_usage = None;
            let mut finish = None;
            let mut saw_done_marker = false;
            let mut loop_iteration: u64 = 0;
            loop {
                loop_iteration += 1;
                let event = tokio::select! {
                    _ = cancellation.cancelled() => {
                        tracing::debug!(
                            iteration = loop_iteration,
                            saw_done_marker,
                            tool_count = tools.len(),
                            "OpenAI Chat stream cancelled"
                        );
                        return;
                    }
                    event = source.next() => event,
                };
                let Some(event) = event else {
                    tracing::debug!(
                        iteration = loop_iteration,
                        saw_done_marker,
                        "OpenAI Chat SSE stream ended"
                    );
                    break;
                };
                let event = event.map_err(|error| {
                    tracing::debug!(iteration = loop_iteration, error = %error, "OpenAI Chat SSE event failed");
                    map_sse_error("OpenAI Chat", error)
                })?;
                if event.data == "[DONE]" { saw_done_marker = true; break; }
                let value: Value = serde_json::from_str(&event.data)?;
                if let Some(error) = provider_event_error("OpenAI Chat", &value) {
                    Err(error)?;
                }
                if let Some(usage) = value.get("usage").filter(|value| !value.is_null()) {
                    final_usage = Some(openai_usage(usage));
                }
                let Some(choice) = value.get("choices").and_then(Value::as_array).and_then(|values| values.first()) else { continue; };
                let delta = choice.get("delta").unwrap_or(&Value::Null);
                if let Some(reasoning_delta) = delta.get("reasoning_content").or_else(|| delta.get("reasoning")).and_then(Value::as_str).filter(|text| !text.is_empty()) {
                    if !thinking_open { thinking_open = true; yield ModelEvent::ThinkingStart; }
                    reasoning.push_str(reasoning_delta);
                    yield ModelEvent::ThinkingDelta(reasoning_delta.into());
                }
                if let Some(content) = delta.get("content").and_then(Value::as_str).filter(|text| !text.is_empty()) {
                    if thinking_open { thinking_open = false; yield ModelEvent::ThinkingEnd; }
                    if !text_open { text_open = true; yield ModelEvent::TextStart; }
                    yield ModelEvent::TextDelta(content.into());
                }
                if let Some(tool_deltas) = delta.get("tool_calls").and_then(Value::as_array) {
                    for (position, tool) in tool_deltas.iter().enumerate() {
                        let index = tool.get("index").and_then(Value::as_u64).map_or(position, |index| index as usize);
                        let id = tool.get("id").and_then(Value::as_str);
                        let function = tool.get("function").unwrap_or(&Value::Null);
                        let name = function.get("name").and_then(Value::as_str);
                        let arguments = function.get("arguments").and_then(Value::as_str);
                        for event in update_chat_tool(index, id, name, arguments, &mut tools) { yield event; }
                    }
                }
                if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                    finish = Some(map_finish(reason, !tools.is_empty()));
                }
            }
            if thinking_open { yield ModelEvent::ThinkingEnd; }
            if text_open { yield ModelEvent::TextEnd; }
            for (index, tool) in &mut tools {
                if !tool.started {
                    if tool.name.is_empty() {
                        Err(Error::Provider("OpenAI Chat tool call is missing name".into()))?;
                    }
                    if tool.call_id.is_empty() {
                        tool.call_id = format!("call-{index}");
                    }
                    tool.started = true;
                    yield ModelEvent::ToolCallStart { index: *index, call_id: tool.call_id.clone(), name: tool.name.clone() };
                    if !tool.arguments.is_empty() {
                        tool.emitted_arguments = tool.arguments.len();
                        yield ModelEvent::ToolCallArgumentsDelta { index: *index, delta: tool.arguments.clone() };
                    }
                }
                yield ModelEvent::ToolCallEnd { index: *index };
            }
            if let Some(usage) = final_usage { yield ModelEvent::Usage(usage); }
            if !reasoning.is_empty() {
                yield ModelEvent::ProviderReplayState(crate::model::ProviderReplayState {
                    provider_kind: "openai_chat".into(),
                    value: json!({"reasoning_content": reasoning}),
                });
            }
            let finish = finish.or_else(|| saw_done_marker.then_some(if tools.is_empty() { FinishReason::Stop } else { FinishReason::ToolUse }))
                .ok_or_else(|| Error::Provider("OpenAI Chat stream ended without finish_reason".into()))?;
            yield ModelEvent::Done(finish);
        })
    }
}

fn apply_model(
    body: &mut Value,
    model: &crate::model::ModelSpec,
    route_max_output_tokens: Option<u64>,
    request_url: &str,
) -> Result<()> {
    let object = body
        .as_object_mut()
        .ok_or_else(|| Error::Provider("OpenAI Chat request body is not an object".into()))?;
    if let Some(max) = model.max_output_tokens.or(route_max_output_tokens) {
        object.insert("max_completion_tokens".into(), json!(max));
    }
    if let Some(effort) = &model.reasoning.effort {
        object.insert(
            "reasoning_effort".into(),
            json!(wire_reasoning_effort(effort, request_url)),
        );
    }
    if model.latency == ModelLatency::Fast {
        object.insert("service_tier".into(), json!("fast"));
    }
    Ok(())
}

/// DeepSeek's own API enumerates its efforts (`none, minimal, low, medium,
/// high, xhigh, ultra, max`) and refuses `off` with a 422, while the OpenCode
/// Go gateway accepts `off` for a full turn but refuses the *next* body that
/// carries it: 400 "[400002] The request parameter reasoning_effort is invalid
/// or missing" (179 times in 30 h, every one recorded with effort `off`, and
/// the same stored body replayed by hand answered 200). Oathbreaker's
/// abliterated DeepSeek refuses `off` outright with 400 and accepts `none`
/// (measured 2026-12-15). This engine's rows use `off` to mean "no extra
/// reasoning", which is `none` on the wire for all three; a named level
/// passes through untouched.
fn wire_reasoning_effort<'a>(effort: &'a str, request_url: &str) -> &'a str {
    let host = reqwest::Url::parse(request_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned));
    let deepseek_family = host.is_some_and(|host| {
        host == "api.deepseek.com"
            || host.ends_with(".api.deepseek.com")
            || host == "opencode.ai"
            || host.ends_with(".opencode.ai")
            || host == "oathbreaker.ai"
            || host.ends_with(".oathbreaker.ai")
    });
    if deepseek_family && effort == "off" {
        "none"
    } else {
        effort
    }
}

fn openai_chat_messages(instructions: &str, messages: &[ProjectedMessage]) -> Result<Vec<Value>> {
    let mut output = Vec::with_capacity(messages.len() + usize::from(!instructions.is_empty()));
    if !instructions.is_empty() {
        output.push(json!({"role": "system", "content": instructions}));
    }
    for message in messages {
        let mut value = Map::new();
        value.insert(
            "role".into(),
            Value::String(role_name(&message.role).into()),
        );
        match &message.content {
            ProjectedContent::Parts(parts) => {
                value.insert("content".into(), chat_content(&message.role, parts)?);
            }
            ProjectedContent::Assistant {
                text,
                replay_state,
                calls,
                ..
            } => {
                let replay_reasoning = replay_state
                    .as_ref()
                    .filter(|state| state.provider_kind == "openai_chat")
                    .and_then(|state| state.value.get("reasoning_content"))
                    .and_then(Value::as_str)
                    .filter(|reasoning| !reasoning.is_empty());

                // Chat Completions rejects an empty assistant content string. Tool-call
                // assistant messages use null content, while an assistant with no visible
                // content at all does not need to be sent.
                if text.is_empty() && calls.is_empty() && replay_reasoning.is_none() {
                    continue;
                }
                value.insert(
                    "content".into(),
                    if text.is_empty() {
                        Value::Null
                    } else {
                        Value::String(text.clone())
                    },
                );
                if let Some(reasoning) = replay_reasoning {
                    value.insert("reasoning_content".into(), Value::String(reasoning.into()));
                }
                if !calls.is_empty() {
                    value.insert(
                        "tool_calls".into(),
                        Value::Array(
                            calls
                                .iter()
                                .map(openai_tool_call)
                                .collect::<Result<Vec<_>>>()?,
                        ),
                    );
                }
            }
            ProjectedContent::ToolResult(result) => {
                // A tool message's content must be a string. Measured 2026-12-03:
                // a tool result that carried an image was sent as a content array
                // and DeepSeek refused the whole turn ("messages.5.tool.content.str
                // ... Input should be a valid string", 422). Images inside a tool
                // result travel as a short marker; the text is what the model reads.
                // The parts repeat `content`, so they replace it, as they do in
                // the Anthropic and Responses adapters.
                let content = if result.provider_parts.is_empty() {
                    result.content.clone()
                } else {
                    result
                        .provider_parts
                        .iter()
                        .map(|part| match part {
                            ContentPart::Text { text } => text.clone(),
                            ContentPart::Image { mime_type, .. } => {
                                format!("[image: {mime_type}]")
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                };
                value.insert("content".into(), Value::String(content));
                value.insert("tool_call_id".into(), Value::String(result.call_id.clone()));
            }
        }
        output.push(Value::Object(value));
    }
    Ok(output)
}

fn chat_content(_role: &Role, parts: &[ContentPart]) -> Result<Value> {
    // Screenshots travel as base64 in this body. Measured 2026-11-22: a long
    // chat sent 53 MB of them and OpenCode refused the request with
    // "413 request bodies must be at most 64 MiB", ending the turn. Shrink
    // each image first; the encoding is deterministic, so retries and later
    // turns produce the same bytes and the provider's cache keeps hitting.
    let mut shrunk;
    let parts: &[ContentPart] = if parts.iter().any(|part| matches!(part, ContentPart::Image { data, .. } if data.len() > crate::provider::image_shrink::MIN_BYTES_TO_SHRINK)) {
        shrunk = parts.to_vec();
        let changed = crate::provider::image_shrink::shrink_parts(&mut shrunk);
        if changed > 0 {
            tracing::debug!(changed, "screenshots shrunk before sending to an OpenAI-compatible provider");
        }
        &shrunk
    } else {
        parts
    };
    let mut text = String::new();
    let mut only_text = true;
    for part in parts {
        match part {
            ContentPart::Text { text: part } => text.push_str(part),
            ContentPart::Image { .. } => {
                only_text = false;
                break;
            }
        }
    }
    if only_text {
        return Ok(Value::String(text));
    }
    Ok(Value::Array(
        parts
            .iter()
            .map(|part| match part {
                ContentPart::Text { text } => Ok(json!({"type":"text", "text":text})),
                ContentPart::Image { mime_type, data } => Ok(json!({
                    "type":"image_url",
                    "image_url":{"url":format!(
                        "data:{mime_type};base64,{}",
                        STANDARD.encode(data)
                    )},
                })),
            })
            .collect::<Result<Vec<_>>>()?,
    ))
}

fn openai_tool_call(call: &ToolCallContent) -> Result<Value> {
    Ok(json!({
        "id": call.call_id,
        "type": "function",
        "function": {
            "name": call.name,
            "arguments": serde_json::to_string(&call.arguments)?,
        }
    }))
}

fn role_name(role: &Role) -> &'static str {
    match role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Tool => "tool",
    }
}

fn map_finish(value: &str, has_tools: bool) -> FinishReason {
    match value {
        "tool_calls" | "function_call" => FinishReason::ToolUse,
        "length" => FinishReason::Length,
        "content_filter" => FinishReason::Stop,
        // Observed tool calls outrank ordinary or unknown stop labels because
        // OpenAI-compatible servers commonly emit tools with `stop`.
        _ if has_tools => FinishReason::ToolUse,
        _ => FinishReason::Stop,
    }
}

fn update_chat_tool(
    index: usize,
    call_id: Option<&str>,
    name: Option<&str>,
    arguments: Option<&str>,
    tools: &mut BTreeMap<usize, ChatToolState>,
) -> Vec<ModelEvent> {
    let tool = tools.entry(index).or_default();
    if let Some(call_id) = call_id {
        merge_chat_fragment(&mut tool.call_id, call_id);
    }
    if let Some(name) = name {
        merge_chat_fragment(&mut tool.name, name);
    }
    if let Some(arguments) = arguments {
        tool.arguments.push_str(arguments);
    }

    let mut events = Vec::new();
    if !tool.started && !tool.call_id.is_empty() && !tool.name.is_empty() {
        tool.started = true;
        events.push(ModelEvent::ToolCallStart {
            index,
            call_id: tool.call_id.clone(),
            name: tool.name.clone(),
        });
    }
    if tool.started && tool.emitted_arguments < tool.arguments.len() {
        let delta = tool.arguments[tool.emitted_arguments..].to_string();
        tool.emitted_arguments = tool.arguments.len();
        events.push(ModelEvent::ToolCallArgumentsDelta { index, delta });
    }
    events
}

fn merge_chat_fragment(target: &mut String, fragment: &str) {
    if target == fragment || target.ends_with(fragment) {
        return;
    }
    if fragment.starts_with(target.as_str()) {
        *target = fragment.into();
    } else {
        target.push_str(fragment);
    }
}

pub(crate) fn openai_usage(value: &Value) -> Usage {
    let input_tokens = value.get("prompt_tokens").and_then(Value::as_u64);
    Usage {
        input_tokens,
        context_input_tokens: input_tokens,
        output_tokens: value.get("completion_tokens").and_then(Value::as_u64),
        total_tokens: value.get("total_tokens").and_then(Value::as_u64),
        cache_read_tokens: value
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64),
        cache_write_tokens: None,
        reasoning_tokens: value
            .pointer("/completion_tokens_details/reasoning_tokens")
            .and_then(Value::as_u64),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::byok::shape_native_body;
    use crate::model::ToolResultContent;

    /// Measured 2026-12-03: a tool result that carried an image went out as a
    /// content array, and DeepSeek refused the whole turn ("messages.5.tool
    /// .content.str ... Input should be a valid string", 422). A tool message's
    /// content must always be a string.
    #[test]
    fn a_tool_result_with_an_image_is_sent_as_a_string() {
        let message = ProjectedMessage {
            message_id: "tool-1".into(),
            role: Role::Tool,
            content: ProjectedContent::ToolResult(ToolResultContent {
                call_id: "call-1".into(),
                name: "screenshot".into(),
                content: "took a screenshot".into(),
                is_error: false,
                image: None,
                provider_parts: vec![
                    ContentPart::Text {
                        text: "took a screenshot".into(),
                    },
                    ContentPart::Image {
                        mime_type: "image/png".into(),
                        data: vec![1, 2, 3],
                    },
                ],
            }),
        };
        assert_eq!(
            tool_message_content(&message),
            json!("took a screenshot\n[image: image/png]")
        );
    }

    /// Cursor carries every tool result twice: as `result`, and as the same
    /// text again in `experimental_content`. Measured 2026-12-22 over 30,111
    /// stored results in 220 chats: the copies were identical in every result
    /// that had both. Joining them sent each file, search and command output to
    /// the model twice (34% of the request in chat b17d11be).
    #[test]
    fn a_tool_result_reaches_the_model_once() {
        let output = "1|first line\n2|second line";
        let result = |provider_parts| ProjectedMessage {
            message_id: "tool-1".into(),
            role: Role::Tool,
            content: ProjectedContent::ToolResult(ToolResultContent {
                call_id: "call-1".into(),
                name: "Grep".into(),
                content: output.into(),
                is_error: false,
                image: None,
                provider_parts,
            }),
        };
        let text = |text: &str| ContentPart::Text { text: text.into() };
        assert_eq!(
            tool_message_content(&result(vec![text(output)])),
            json!(output)
        );
        assert_eq!(
            tool_message_content(&result(vec![text("1|first line"), text("2|second line")])),
            json!(output)
        );
        assert_eq!(tool_message_content(&result(Vec::new())), json!(output));
    }

    fn tool_message_content(message: &ProjectedMessage) -> Value {
        openai_chat_messages("", std::slice::from_ref(message)).expect("messages build")[0]
            ["content"]
            .clone()
    }

    #[test]
    fn observed_tool_calls_outrank_ordinary_stop_reasons() {
        assert_eq!(map_finish("stop", true), FinishReason::ToolUse);
        assert_eq!(map_finish("", true), FinishReason::ToolUse);
    }

    #[test]
    fn content_filter_never_executes_observed_tool_calls() {
        assert_eq!(map_finish("content_filter", true), FinishReason::Stop);
        assert_eq!(map_finish("content_filter", false), FinishReason::Stop);
    }

    #[test]
    fn finish_reason_mapping_without_tool_calls_is_unchanged() {
        assert_eq!(map_finish("stop", false), FinishReason::Stop);
        assert_eq!(map_finish("content_filter", false), FinishReason::Stop);
        assert_eq!(map_finish("", false), FinishReason::Stop);
        assert_eq!(map_finish("tool_calls", false), FinishReason::ToolUse);
        assert_eq!(map_finish("function_call", false), FinishReason::ToolUse);
    }

    #[test]
    fn a_real_upstream_gets_the_bare_model_id() {
        let mut body = json!({ "model": "deepseek-v4.1-flash", "messages": [] });
        let mut model = crate::model::ModelSpec::new("95bf3354d15daa24");
        model.reasoning.effort = Some("high".into());
        model.context_window_tokens = Some(1_000_000);
        apply_model(
            &mut body,
            &model,
            None,
            "https://opencode.ai/inference/go/openai/v1/chat/completions",
        )
        .unwrap();
        assert_eq!(body["model"], json!("deepseek-v4.1-flash"));
        assert_eq!(body["reasoning_effort"], json!("high"));
    }

    /// Measured against the live API: `off` answers 422 (it lists `none, minimal,
    /// low, medium, high, xhigh, ultra, max`), so the fallback would fail at
    /// once if the engine forwarded the Go vocabulary unchanged. The Go gateway
    /// alias accepted `off` on the first turn and refused the *next* body with
    /// it: 400 "[400002] The request parameter reasoning_effort is invalid or
    /// missing", 179 times in 30 h, and the same stored body replayed by hand
    /// answered 200.
    #[test]
    fn the_direct_deepseek_route_names_off_as_none() {
        let mut body = json!({ "model": "deepseek-flash", "messages": [] });
        let mut model = crate::model::ModelSpec::new("deepseek-flash");
        model.reasoning.effort = Some("off".into());
        apply_model(
            &mut body,
            &model,
            None,
            "https://api.deepseek.com/v1/chat/completions",
        )
        .unwrap();
        assert_eq!(body["reasoning_effort"], json!("none"));

        // The Go gateway takes the same spelling: `off` is the one value it
        // refuses with [400002].
        let mut go = json!({ "model": "deepseek-v4.1-flash", "messages": [] });
        apply_model(
            &mut go,
            &model,
            None,
            "https://opencode.ai/inference/go/openai/v1/chat/completions",
        )
        .unwrap();
        assert_eq!(go["reasoning_effort"], json!("none"));

        let mut direct_high = json!({ "model": "deepseek-flash", "messages": [] });
        model.reasoning.effort = Some("high".into());
        apply_model(
            &mut direct_high,
            &model,
            None,
            "https://api.deepseek.com/v1/chat/completions",
        )
        .unwrap();
        assert_eq!(direct_high["reasoning_effort"], json!("high"));

        // A named Go level is untouched, and a non-DeepSeek host is not
        // translated.
        let mut go_max = json!({ "model": "deepseek-v4.1-flash", "messages": [] });
        model.reasoning.effort = Some("max".into());
        apply_model(
            &mut go_max,
            &model,
            None,
            "https://opencode.ai/inference/go/openai/v1/chat/completions",
        )
        .unwrap();
        assert_eq!(go_max["reasoning_effort"], json!("max"));
        let mut other = json!({ "model": "gpt-5", "messages": [] });
        model.reasoning.effort = Some("off".into());
        apply_model(
            &mut other,
            &model,
            None,
            "https://api.openai.com/v1/chat/completions",
        )
        .unwrap();
        assert_eq!(other["reasoning_effort"], json!("off"));
    }

    /// Oathbreaker serves an abliterated DeepSeek V4.1 Flash 1214 and validates
    /// the effort before anything else (measured 2026-12-15): `off` answers 400
    /// "Invalid value for reasoning_effort: must be one of none, minimal, low,
    /// medium, high, xhigh or max", while `none`, `low`, `high`, `xhigh` and
    /// `max` pass. The picker's default level is Off, so it must reach the wire
    /// as `none` there too.
    #[test]
    fn the_oathbreaker_route_names_off_as_none() {
        let mut model = crate::model::ModelSpec::new("oathbreaker-deepseek-v4.1-flash-1214");
        model.reasoning.effort = Some("off".into());
        let mut body = json!({ "model": "oathbreaker-deepseek-v4.1-flash-1214", "messages": [] });
        apply_model(&mut body, &model, None, "https://oathbreaker.ai/v1/chat/completions").unwrap();
        assert_eq!(body["reasoning_effort"], json!("none"));

        model.reasoning.effort = Some("max".into());
        let mut max = json!({ "model": "oathbreaker-deepseek-v4.1-flash-1214", "messages": [] });
        apply_model(&mut max, &model, None, "https://oathbreaker.ai/v1/chat/completions").unwrap();
        assert_eq!(max["reasoning_effort"], json!("max"));
    }

    #[test]
    fn usage_chunk_keeps_prompt_completion_cache_and_reasoning() {
        let usage = openai_usage(&json!({
            "prompt_tokens": 1200,
            "completion_tokens": 30,
            "prompt_tokens_details": { "cached_tokens": 800 },
            "completion_tokens_details": { "reasoning_tokens": 12 }
        }));
        assert_eq!(usage.input_tokens, Some(1200));
        assert_eq!(usage.context_input_tokens, Some(1200));
        assert_eq!(usage.output_tokens, Some(30));
        assert_eq!(usage.cache_read_tokens, Some(800));
        assert_eq!(usage.reasoning_tokens, Some(12));
    }

    #[test]
    fn a_truncated_response_stays_truncated_even_with_tool_calls() {
        assert_eq!(map_finish("length", true), FinishReason::Length);
        assert_eq!(map_finish("length", false), FinishReason::Length);
    }

    fn long_direct_body() -> Value {
        let block = format!(
            "<agent_skills>\n{}\n</agent_skills>\n<user_query>turn</user_query>",
            "s".repeat(400)
        );
        json!({
            "model": "deepseek-v4.1-flash",
            "messages": [
                {"role": "system", "content": "rules"},
                {"role": "user", "content": block},
                {"role": "assistant", "content": null, "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "Shell", "arguments": "{\\\"command\\\":\\\"report\\\"}"}}]},
                {"role": "tool", "tool_call_id": "c1", "name": "Shell", "content": format!("{}\nTAIL-CODE", (0..600).map(|i| format!("line {i} {}", "q".repeat(60))).collect::<Vec<_>>().join("\n"))},
                {"role": "user", "content": block}
            ]
        })
    }

    #[test]
    fn direct_chat_body_gets_native_context_and_result_shaping() {
        let mut direct = long_direct_body();
        shape_native_body(Protocol::Chat, &mut direct);
        let second = direct["messages"][4]["content"].as_str().unwrap();
        assert!(
            !second.contains(&"s".repeat(400)),
            "repeated block was not deduped"
        );
        let shell = direct["messages"][3]["content"].as_str().unwrap();
        assert!(shell.contains("TAIL-CODE"), "tail code was lost");
        assert!(
            shell.chars().count() < 30_000,
            "shell result was not capped: {}",
            shell.chars().count()
        );
        assert!(
            shell.contains("truncated"),
            "shell result has no cap marker: {shell:.200}"
        );
    }
}
