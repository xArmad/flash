//! Estimates provider-visible context size and formats configured token counts.

use super::{ContentPart, ProjectedContent, ProjectedMessage, PromptSpec};

const TOKENS_PER_MESSAGE_OVERHEAD: u64 = 8;
const TOKENS_PER_TOOL_CALL_OVERHEAD: u64 = 6;
const TOKENS_PER_IMAGE: u64 = 1_024;

pub(crate) fn estimate_context_tokens(prompt: &PromptSpec, messages: &[ProjectedMessage]) -> u64 {
    estimate_context_tokens_at(prompt, messages, 4)
}

/// The context estimate at a chosen text density; 4 is the prose default, and
/// Gemini rows pass [`DENSE_CHARS_PER_TOKEN`].
pub(crate) fn estimate_context_tokens_at(
    prompt: &PromptSpec,
    messages: &[ProjectedMessage],
    chars_per_token: u64,
) -> u64 {
    let instructions = estimate_text_tokens_at(&prompt.instructions, chars_per_token);
    let tools = prompt.tools.iter().fold(0_u64, |total, tool| {
        total.saturating_add(
            serde_json::to_string(tool)
                .map(|value| estimate_text_tokens_at(&value, chars_per_token))
                .unwrap_or_default(),
        )
    });
    instructions
        .saturating_add(tools)
        .saturating_add(estimate_projected_messages_tokens_at(messages, chars_per_token))
}

pub(crate) fn estimate_projected_messages_tokens(messages: &[ProjectedMessage]) -> u64 {
    messages.iter().fold(0_u64, |total, message| {
        total.saturating_add(estimate_message_tokens(message))
    })
}

fn estimate_message_tokens(message: &ProjectedMessage) -> u64 {
    estimate_message_tokens_at(message, 4)
}

fn estimate_message_tokens_at(message: &ProjectedMessage, chars_per_token: u64) -> u64 {
    let text_tokens = |value: &str| estimate_text_tokens_at(value, chars_per_token);
    let json_tokens = |value: &serde_json::Value| {
        serde_json::to_string(value)
            .map(|value| estimate_text_tokens_at(&value, chars_per_token))
            .unwrap_or_default()
    };
    let content = match &message.content {
        ProjectedContent::Parts(parts) => {
            estimate_parts_tokens_at(parts, chars_per_token)
        }
        ProjectedContent::Assistant {
            text,
            thinking,
            replay_state: _,
            calls,
        } => {
            let calls = calls.iter().fold(0_u64, |total, call| {
                total
                    .saturating_add(TOKENS_PER_TOOL_CALL_OVERHEAD)
                    .saturating_add(text_tokens(&call.call_id))
                    .saturating_add(text_tokens(&call.name))
                    .saturating_add(json_tokens(&call.arguments))
            });
            text_tokens(text)
                .saturating_add(text_tokens(thinking))
                .saturating_add(calls)
        }
        ProjectedContent::ToolResult(result) => {
            let content = if result.provider_parts.is_empty() {
                text_tokens(&result.content).saturating_add(
                    result
                        .image
                        .as_ref()
                        .map(|image| {
                            TOKENS_PER_IMAGE.saturating_add(text_tokens(&image.mime_type))
                        })
                        .unwrap_or_default(),
                )
            } else {
                estimate_parts_tokens_at(&result.provider_parts, chars_per_token)
            };
            text_tokens(&result.call_id)
                .saturating_add(text_tokens(&result.name))
                .saturating_add(content)
        }
    };
    TOKENS_PER_MESSAGE_OVERHEAD.saturating_add(content)
}

fn estimate_parts_tokens(parts: &[ContentPart]) -> u64 {
    estimate_parts_tokens_at(parts, 4)
}

fn estimate_parts_tokens_at(parts: &[ContentPart], chars_per_token: u64) -> u64 {
    parts.iter().fold(0_u64, |total, part| {
        let tokens = match part {
            ContentPart::Text { text } => estimate_text_tokens_at(text, chars_per_token),
            ContentPart::Image { mime_type, .. } => {
                TOKENS_PER_IMAGE.saturating_add(estimate_text_tokens_at(mime_type, chars_per_token))
            }
        };
        total.saturating_add(tokens)
    })
}

fn estimate_json_tokens(value: &impl serde::Serialize) -> u64 {
    serde_json::to_string(value)
        .map(|value| estimate_text_tokens(&value))
        .unwrap_or_default()
}

fn estimate_text_tokens(text: &str) -> u64 {
    estimate_text_tokens_at(text, 4)
}

/// Characters per token to assume when measuring text. Four suits English prose;
/// this project's chats measure about two for their code-and-JSON heavy content
/// (claude-wire promptChars / contextTokens, 2026-11-22: 2.04).
pub(crate) const DENSE_CHARS_PER_TOKEN: u64 = 2;

fn estimate_text_tokens_at(text: &str, chars_per_token: u64) -> u64 {
    let text = text.trim();
    if text.is_empty() {
        return 0;
    }
    let characters = text.chars().count() as u64;
    characters
        .div_ceil(chars_per_token.max(1))
        .saturating_add(text.bytes().filter(|byte| *byte == b'\n').count() as u64)
        .max(1)
}

/// The context estimate the history trim uses for a Gemini row. Gemini tokens
/// are counted at [`DENSE_CHARS_PER_TOKEN`]: a chat that measured 883,616 tokens
/// by the 4-chars estimate was 1,049,815 real tokens and Google refused it
/// ("input token count exceeds the maximum ... 1048576", 2026-11-30, 16 chats).
pub(crate) fn estimate_context_tokens_for_gemini(
    prompt: &PromptSpec,
    messages: &[ProjectedMessage],
) -> u64 {
    let instructions = estimate_text_tokens_at(&prompt.instructions, DENSE_CHARS_PER_TOKEN);
    let tools = prompt.tools.iter().fold(0_u64, |total, tool| {
        total.saturating_add(
            serde_json::to_string(tool)
                .map(|value| estimate_text_tokens_at(&value, DENSE_CHARS_PER_TOKEN))
                .unwrap_or_default(),
        )
    });
    instructions
        .saturating_add(tools)
        .saturating_add(estimate_projected_messages_tokens_at(messages, DENSE_CHARS_PER_TOKEN))
}

pub(crate) fn estimate_projected_messages_tokens_at(messages: &[ProjectedMessage], chars_per_token: u64) -> u64 {
    messages.iter().fold(0_u64, |total, message| {
        total.saturating_add(estimate_message_tokens_at(message, chars_per_token))
    })
}

pub(crate) fn parse_token_count(value: &str) -> Option<u64> {
    let value = value.trim().to_ascii_lowercase();
    let (number, multiplier) = match value.chars().last()? {
        'k' => (&value[..value.len() - 1], 1_000),
        'm' => (&value[..value.len() - 1], 1_000_000),
        _ => (value.as_str(), 1),
    };
    number.parse::<u64>().ok()?.checked_mul(multiplier)
}

pub(crate) fn format_token_count(tokens: u64) -> String {
    if tokens >= 1_000_000 && tokens.is_multiple_of(1_000_000) {
        format!("{}M", tokens / 1_000_000)
    } else if tokens >= 1_000 && tokens.is_multiple_of(1_000) {
        format!("{}K", tokens / 1_000)
    } else {
        tokens.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{
        ProviderReplayState, Role, ToolCallContent, ToolDefinition, ToolResultContent,
    };

    fn prompt() -> PromptSpec {
        PromptSpec {
            instructions: "system instructions".into(),
            tools: vec![ToolDefinition {
                name: "Read".into(),
                description: "Read a file".into(),
                parameters: serde_json::json!({"type": "object", "properties": {"path": {"type": "string"}}}),
            }],
        }
    }

    #[test]
    fn context_estimate_grows_with_provider_visible_text_and_tools() {
        let short = vec![ProjectedMessage {
            message_id: "short".into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text {
                text: "hello".into(),
            }]),
        }];
        let long = vec![ProjectedMessage {
            message_id: "long".into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text {
                text: "x".repeat(40_000),
            }]),
        }];
        let without_tools = PromptSpec {
            instructions: prompt().instructions,
            tools: Vec::new(),
        };

        assert!(
            estimate_context_tokens(&prompt(), &short)
                > estimate_context_tokens(&without_tools, &short)
        );
        assert!(
            estimate_context_tokens(&prompt(), &long) > estimate_context_tokens(&prompt(), &short)
        );
    }

    #[test]
    fn context_estimate_counts_tool_calls_results_and_images() {
        let assistant = ProjectedMessage {
            message_id: "assistant".into(),
            role: Role::Assistant,
            content: ProjectedContent::Assistant {
                text: String::new(),
                thinking: "reasoning".into(),
                replay_state: None,
                calls: vec![ToolCallContent {
                    index: 0,
                    call_id: "call-1".into(),
                    name: "Read".into(),
                    arguments: serde_json::json!({"path": "/tmp/file"}),
                }],
            },
        };
        let text_result = ProjectedMessage {
            message_id: "result-text".into(),
            role: Role::Tool,
            content: ProjectedContent::ToolResult(ToolResultContent {
                call_id: "call-1".into(),
                name: "Read".into(),
                content: "file contents".into(),
                is_error: false,
                image: None,
                provider_parts: Vec::new(),
            }),
        };
        let image_result = ProjectedMessage {
            message_id: "result-image".into(),
            role: Role::Tool,
            content: ProjectedContent::ToolResult(ToolResultContent {
                call_id: "call-1".into(),
                name: "Read".into(),
                content: "file contents".into(),
                is_error: false,
                image: None,
                provider_parts: vec![ContentPart::Image {
                    mime_type: "image/png".into(),
                    data: vec![0; 32],
                }],
            }),
        };

        let base = estimate_context_tokens(&prompt(), &[]);
        let with_call = estimate_context_tokens(&prompt(), std::slice::from_ref(&assistant));
        let with_text = estimate_context_tokens(&prompt(), &[assistant.clone(), text_result]);
        let with_image = estimate_context_tokens(&prompt(), &[assistant, image_result]);
        assert!(with_call > base);
        assert!(with_text > with_call);
        assert!(with_image > with_text);
    }

    #[test]
    fn assistant_replay_state_does_not_duplicate_thinking_or_count_signature() {
        let assistant = |replay_state| ProjectedMessage {
            message_id: "assistant".into(),
            role: Role::Assistant,
            content: ProjectedContent::Assistant {
                text: "answer".into(),
                thinking: "reasoning".repeat(1_000),
                replay_state,
                calls: Vec::new(),
            },
        };
        let without_replay = assistant(None);
        let with_replay = assistant(Some(ProviderReplayState {
            provider_kind: "anthropic".into(),
            value: serde_json::json!({
                "blocks": [{
                    "type": "thinking",
                    "thinking": "reasoning".repeat(1_000),
                    "signature": "s".repeat(282_100)
                }]
            }),
        }));

        assert_eq!(
            estimate_projected_messages_tokens(&[without_replay]),
            estimate_projected_messages_tokens(&[with_replay])
        );
    }
}
