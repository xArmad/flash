//! Accepts ordered Cursor Bidi append requests and routes them by request_id.
use std::borrow::Cow;

use prost::Message;

use crate::{
    cursor::{
        conversation::TransportCommand,
        protocol::{
            events,
            proto::{agent::v1 as agent, aiserver::v1 as ai},
        },
        transport::{TransportParent, TransportRegistry},
    },
    Error, Result,
};

pub struct DecodedAppend {
    pub request_id: String,
    pub seqno: i64,
    pub message: agent::AgentClientMessage,
}

impl DecodedAppend {
    pub fn model_id(&self) -> Option<&str> {
        let agent::agent_client_message::Message::RunRequest(request) =
            self.message.message.as_ref()?
        else {
            return None;
        };
        request
            .requested_model
            .as_ref()
            .map(|model| model.model_id.as_str())
            .filter(|model| !model.is_empty())
            .or_else(|| {
                request
                    .model_details
                    .as_ref()
                    .map(|model| model.model_id.as_str())
                    .filter(|model| !model.is_empty())
            })
    }

    /// Rewrites the RunRequest model fields to a local BYOK model_hash.
    /// Cursor often sends `default` or a leftover cloud id; the provider
    /// router only accepts hashes from model_configs.
    pub fn rewrite_model_id(&mut self, model_hash: &str) {
        let Some(agent::agent_client_message::Message::RunRequest(request)) =
            self.message.message.as_mut()
        else {
            return;
        };
        if let Some(requested) = request.requested_model.as_mut() {
            requested.model_id = model_hash.into();
        }
        if let Some(details) = request.model_details.as_mut() {
            details.model_id = model_hash.into();
        }
    }

    pub fn conversation_id(&self) -> Option<&str> {
        let agent::agent_client_message::Message::RunRequest(request) =
            self.message.message.as_ref()?
        else {
            return None;
        };
        request.conversation_id.as_deref()
    }

    /// Same chat, same customer message id, run starts and resumes alike. A
    /// tool-result-only append carries neither, so it never counts as a retry.
    /// The actor's `same_unsettled_customer_message` still decides whether the
    /// retry joins the live turn; this only decides whether a closed transport
    /// may be reopened for it.
    fn retried_run_request(&self) -> Option<String> {
        let agent::agent_client_message::Message::RunRequest(request) =
            self.message.message.as_ref()?
        else {
            return None;
        };
        let conversation_id = request
            .conversation_id
            .as_deref()
            .filter(|id| !id.is_empty())?;
        let message_id = request
            .action
            .as_ref()?
            .action
            .as_ref()
            .and_then(|action| match action {
                agent::conversation_action::Action::UserMessageAction(action) => {
                    action.user_message.as_ref()
                }
                _ => None,
            })
            .map(|message| message.message_id.as_str())
            .filter(|id| !id.is_empty())?;
        Some(format!("{conversation_id}/{message_id}"))
    }

    pub fn is_background_task_completion(&self) -> bool {
        let Some(agent::agent_client_message::Message::RunRequest(request)) =
            self.message.message.as_ref()
        else {
            return false;
        };
        matches!(
            request
                .action
                .as_ref()
                .and_then(|action| action.action.as_ref()),
            Some(agent::conversation_action::Action::BackgroundTaskCompletionAction(_))
        )
    }

    pub fn trace_metadata(&self) -> serde_json::Value {
        let Some(message) = self.message.message.as_ref() else {
            return serde_json::json!({
                "append_seqno": self.seqno,
                "message_type": "empty",
            });
        };
        let agent::agent_client_message::Message::RunRequest(request) = message else {
            return serde_json::json!({
                "append_seqno": self.seqno,
                "message_type": client_message_type(message),
            });
        };
        let (action_type, history_messages, history_images) = request
            .action
            .as_ref()
            .and_then(|action| action.action.as_ref())
            .map(|action| match action {
                agent::conversation_action::Action::UserMessageAction(action) => {
                    let history = action.conversation_history.as_ref();
                    (
                        "user_message",
                        history.map_or(0, |history| history.messages.len()),
                        history.map_or(0, history_image_count),
                    )
                }
                agent::conversation_action::Action::BackgroundTaskCompletionAction(_) => {
                    ("background_task_completion", 0, 0)
                }
                agent::conversation_action::Action::ExecutePlanAction(_) => ("execute_plan", 0, 0),
                agent::conversation_action::Action::SummarizeAction(_) => ("summarize", 0, 0),
                _ => ("other", 0, 0),
            })
            .unwrap_or(("none", 0, 0));
        let state = request.conversation_state.as_ref();
        serde_json::json!({
            "append_seqno": self.seqno,
            "message_type": "run_request",
            "conversation_id": request.conversation_id,
            "model_id": self.model_id(),
            "action_type": action_type,
            "conversation_history_messages": history_messages,
            "conversation_history_images": history_images,
            "root_message_count": state.map_or(0, |state| state.root_prompt_messages_json.len()),
            "turn_count": state.map_or(0, |state| state.turns.len()),
            "prefetched_blob_count": request.pre_fetched_blobs.len(),
        })
    }
}

fn client_message_type(message: &agent::agent_client_message::Message) -> &'static str {
    use agent::agent_client_message::Message;
    match message {
        Message::RunRequest(_) => "run_request",
        Message::ExecClientMessage(_) => "exec_client_message",
        Message::ExecClientControlMessage(_) => "exec_client_control_message",
        Message::KvClientMessage(_) => "kv_client_message",
        Message::ConversationAction(_) => "conversation_action",
        Message::InteractionResponse(_) => "interaction_response",
        Message::ClientHeartbeat(_) => "client_heartbeat",
        Message::PrewarmRequest(_) => "prewarm_request",
    }
}

fn history_image_count(history: &agent::ConversationHistory) -> usize {
    use agent::{
        conversation_history_message::Message,
        conversation_history_tool_result_content::Content as ToolContent,
        conversation_history_user_content::Content as UserContent,
    };
    history
        .messages
        .iter()
        .map(|message| match message.message.as_ref() {
            Some(Message::User(user)) => user
                .content
                .iter()
                .filter(|content| matches!(content.content, Some(UserContent::Image(_))))
                .count(),
            Some(Message::Tool(tool)) => tool
                .content
                .iter()
                .filter(|content| matches!(content.content, Some(ToolContent::Image(_))))
                .count(),
            _ => 0,
        })
        .sum()
}

pub fn decode(request: &ai::BidiAppendRequest) -> Result<DecodedAppend> {
    let request_id = request
        .request_id
        .as_ref()
        .map(|id| id.request_id.as_str())
        .filter(|id| !id.is_empty())
        .ok_or_else(|| Error::Protocol("BidiAppend request_id is required".into()))?;
    let payload: Cow<'_, [u8]> = if !request.data_binary.is_empty() {
        Cow::Borrowed(request.data_binary.as_slice())
    } else if !request.data.is_empty() {
        Cow::Owned(
            hex::decode(&request.data)
                .map_err(|error| Error::Protocol(format!("invalid BidiAppend hex: {error}")))?,
        )
    } else {
        return Err(Error::Protocol(
            "BidiAppend contains no AgentClientMessage".into(),
        ));
    };
    let payload = sanitize_run_request(payload.as_ref());
    let message = agent::AgentClientMessage::decode(payload.as_ref())
        .map_err(|error| Error::Protocol(format!("failed to decode AgentClientMessage: {error}")))?;
    Ok(DecodedAppend {
        request_id: request_id.into(),
        seqno: request.append_seqno,
        message,
    })
}

fn read_varint(bytes: &[u8], cursor: &mut usize) -> Option<u64> {
    let mut value = 0u64;
    let mut shift = 0;
    while *cursor < bytes.len() {
        let byte = bytes[*cursor];
        *cursor += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
        shift += 7;
        if shift >= 64 {
            return None;
        }
    }
    None
}

fn write_varint(bytes: &mut Vec<u8>, mut value: u64) {
    loop {
        let low = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            bytes.push(low);
            break;
        }
        bytes.push(low | 0x80);
    }
}

struct WireField<'a> {
    number: u64,
    wire_type: u8,
    start: usize,
    end: usize,
    value: &'a [u8],
}

fn read_field<'a>(bytes: &'a [u8], cursor: &mut usize) -> Option<WireField<'a>> {
    let start = *cursor;
    let tag = read_varint(bytes, cursor)?;
    let number = tag >> 3;
    let wire_type = (tag & 7) as u8;
    let value_start;
    match wire_type {
        0 => {
            value_start = *cursor;
            read_varint(bytes, cursor)?;
        }
        1 => {
            value_start = *cursor;
            *cursor = cursor.checked_add(8)?;
            if *cursor > bytes.len() {
                return None;
            }
        }
        2 => {
            let len = read_varint(bytes, cursor)? as usize;
            value_start = *cursor;
            *cursor = cursor.checked_add(len)?;
            if *cursor > bytes.len() {
                return None;
            }
        }
        5 => {
            value_start = *cursor;
            *cursor = cursor.checked_add(4)?;
            if *cursor > bytes.len() {
                return None;
            }
        }
        _ => return None,
    }
    Some(WireField {
        number,
        wire_type,
        start,
        end: *cursor,
        value: if wire_type == 2 {
            &bytes[value_start..*cursor]
        } else {
            &[]
        },
    })
}

fn write_field(out: &mut Vec<u8>, number: u64, value: &[u8]) {
    out.push(((number << 3) | 2) as u8);
    write_varint(out, value.len() as u64);
    out.extend_from_slice(value);
}

fn field_varint(bytes: &[u8], field: &WireField<'_>) -> Option<u64> {
    let mut cursor = field.start;
    read_varint(bytes, &mut cursor)?;
    read_varint(bytes, &mut cursor)
}

/// ModelDetails.thinking_details changed from a message to a bool on the wire
/// in Cursor 3.30.8. Keep the thinking flag visible to the model compiler by
/// replacing a non-zero varint with the empty ThinkingDetails message older
/// clients use, and drop a zero/false marker.
fn keep_decodable<M: prost::Message + Default>(field: &WireField<'_>) -> bool {
    field.wire_type == 2 && M::decode(field.value).is_ok()
}

fn keep_optional(
    out: &mut Vec<u8>,
    run: &[u8],
    field: &WireField<'_>,
    decodable: bool,
    name: &str,
) -> bool {
    if decodable {
        out.extend_from_slice(&run[field.start..field.end]);
        false
    } else {
        tracing::debug!(
            wire = field.wire_type,
            field = name,
            "dropping incompatible field from Cursor BidiAppend"
        );
        true
    }
}

fn sanitize_model_details(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut cursor = 0;
    let mut changed = false;
    let mut out = Vec::with_capacity(bytes.len());
    while let Some(field) = read_field(bytes, &mut cursor) {
        if field.number == 2 {
            match field.wire_type {
                2 => out.extend_from_slice(&bytes[field.start..field.end]),
                0 => {
                    let enabled = field_varint(bytes, &field).is_some_and(|value| value != 0);
                    if enabled {
                        write_field(&mut out, 2, &[]);
                    }
                    changed = true;
                }
                _ => changed = true,
            }
        } else {
            out.extend_from_slice(&bytes[field.start..field.end]);
        }
    }
    changed.then_some(out)
}

/// Cursor 3.30.8 sends runtime fields that no longer match the generated
/// protobuf types. A 36-byte conversation UUID replaces
/// ConversationStateStructure, and the thinking flag is a varint instead of a
/// message. Prost rejects the whole RunRequest, leaving the UI stuck between
/// "planning next moves" and "reconnecting". Preserve every valid field and
/// only normalize these incompatible representations.
fn sanitize_run_request(payload: &[u8]) -> Cow<'_, [u8]> {
    let mut cursor = 0;
    let mut changed = false;
    let mut out = Vec::with_capacity(payload.len());
    while let Some(field) = read_field(payload, &mut cursor) {
        if field.number == 1 && field.wire_type == 2 {
            if let Some(run) = sanitize_run(field.value) {
                write_field(&mut out, 1, &run);
                changed = true;
            } else {
                out.extend_from_slice(&payload[field.start..field.end]);
            }
        } else {
            out.extend_from_slice(&payload[field.start..field.end]);
        }
    }
    if changed {
        Cow::Owned(out)
    } else {
        Cow::Borrowed(payload)
    }
}

fn sanitize_run(run: &[u8]) -> Option<Vec<u8>> {
    let mut cursor = 0;
    let mut changed = false;
    let mut out = Vec::with_capacity(run.len());
    while let Some(field) = read_field(run, &mut cursor) {
        if field.number == 1 && field.wire_type == 2 {
            if agent::ConversationStateStructure::decode(field.value).is_ok() {
                out.extend_from_slice(&run[field.start..field.end]);
            } else {
                tracing::debug!(
                    state_len = field.value.len(),
                    "dropping opaque conversation_state from Cursor BidiAppend"
                );
                changed = true;
            }
        } else if field.number == 3 && field.wire_type == 2 {
            if let Some(details) = sanitize_model_details(field.value) {
                write_field(&mut out, 3, &details);
                changed = true;
            } else {
                out.extend_from_slice(&run[field.start..field.end]);
            }
        } else if field.number == 4 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::McpTools>(&field),
                "mcp_tools",
            );
        } else if field.number == 6 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::McpFileSystemOptions>(&field),
                "mcp_file_system_options",
            );
        } else if field.number == 7 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::SkillOptions>(&field),
                "skill_options",
            );
        } else if field.number == 9 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::RequestedModel>(&field),
                "requested_model",
            );
        } else if field.number == 14 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::RequestedModel>(&field),
                "selected_subagent_models",
            );
        } else if field.number == 15 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::ModelDetails>(&field),
                "selected_subagent_model_details",
            );
        } else if field.number == 17 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::PreFetchedBlob>(&field),
                "pre_fetched_blobs",
            );
        } else if field.number == 20 {
            changed |= keep_optional(
                &mut out,
                run,
                &field,
                keep_decodable::<agent::SubagentModelOverride>(&field),
                "subagent_model_overrides",
            );
        } else if matches!(
            field.number,
            5 | 8 | 10 | 11 | 12 | 13 | 16 | 18 | 19 | 21 | 22 | 23 | 24 | 25 | 26 | 27
        ) {
            let expected_wire = match field.number {
                5 | 8 | 11 | 13 | 16 | 18 | 24 | 25 | 26 => 2,
                10 | 12 | 19 | 21 | 22 | 23 | 27 => 0,
                _ => unreachable!(),
            };
            if field.wire_type == expected_wire {
                out.extend_from_slice(&run[field.start..field.end]);
            } else {
                tracing::debug!(
                    wire = field.wire_type,
                    expected = expected_wire,
                    field = field.number,
                    "dropping optional field with incompatible wire type from Cursor BidiAppend"
                );
                changed = true;
            }
        } else {
            out.extend_from_slice(&run[field.start..field.end]);
        }
    }
    changed.then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(data: &str, data_binary: Vec<u8>) -> ai::BidiAppendRequest {
        ai::BidiAppendRequest {
            data: data.into(),
            request_id: Some(ai::BidiRequestId {
                request_id: "test-request".into(),
            }),
            append_seqno: 1,
            data_binary,
        }
    }

    fn heartbeat() -> agent::AgentClientMessage {
        agent::AgentClientMessage {
            message: Some(agent::agent_client_message::Message::ClientHeartbeat(
                agent::ClientHeartbeat {},
            )),
        }
    }

    #[test]
    fn data_binary_decodes_as_agent_client_message() {
        let decoded = decode(&request("", heartbeat().encode_to_vec())).unwrap();
        assert!(matches!(
            decoded.message.message,
            Some(agent::agent_client_message::Message::ClientHeartbeat(_))
        ));
    }

    #[test]
    fn data_binary_takes_precedence_over_legacy_hex() {
        let decoded = decode(&request("not-hex", heartbeat().encode_to_vec())).unwrap();
        assert!(matches!(
            decoded.message.message,
            Some(agent::agent_client_message::Message::ClientHeartbeat(_))
        ));
    }

    #[test]
    fn legacy_hex_data_still_decodes() {
        let encoded = hex::encode(heartbeat().encode_to_vec());
        let decoded = decode(&request(&encoded, Vec::new())).unwrap();
        assert!(matches!(
            decoded.message.message,
            Some(agent::agent_client_message::Message::ClientHeartbeat(_))
        ));
    }

    fn raw_run_request(payload: &[u8]) -> Vec<u8> {
        let mut run = Vec::new();
        run.push(0x0a);
        write_varint(&mut run, payload.len() as u64);
        run.extend_from_slice(payload);
        run
    }

    #[test]
    fn opaque_conversation_state_is_dropped() {
        let uuid = b"3490c0de-1111-2222-3333-444455556666";
        let mut run = Vec::new();
        run.push(0x0a);
        run.push(uuid.len() as u8);
        run.extend_from_slice(uuid);
        run.extend_from_slice(&[0x2a, 0x04]);
        run.extend_from_slice(b"conv");
        let payload = raw_run_request(&run);
        assert!(
            agent::ConversationStateStructure::decode(uuid.as_slice()).is_err(),
            "UUID unexpectedly decoded as state"
        );
        let normalized = sanitize_run_request(&payload);
        assert_ne!(normalized.len(), payload.len(), "state was not stripped");

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        assert!(run.conversation_state.is_none());
        assert_eq!(run.conversation_id.as_deref(), Some("conv"));
    }

    #[test]
    fn varint_thinking_details_is_normalized() {
        let mut details = Vec::new();
        details.extend_from_slice(&[0x0a, 0x03]);
        details.extend_from_slice(b"abc");
        details.extend_from_slice(&[0x10, 0x01]);
        let mut run = Vec::new();
        run.extend_from_slice(&[0x1a]);
        write_varint(&mut run, details.len() as u64);
        run.extend_from_slice(&details);
        let payload = raw_run_request(&run);

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        let details = run.model_details.unwrap();
        assert_eq!(details.model_id, "abc");
        assert!(details.thinking_details.is_some());
    }

    #[test]
    fn incompatible_mcp_tools_is_dropped() {
        let mut run = Vec::new();
        run.extend_from_slice(&[0x22, 0x02, 0x08, 0x01]);
        run.extend_from_slice(&[0x2a, 0x04]);
        run.extend_from_slice(b"conv");
        let payload = raw_run_request(&run);

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        assert!(run.mcp_tools.is_none());
        assert_eq!(run.conversation_id.as_deref(), Some("conv"));
    }

    #[test]
    fn incompatible_skill_options_is_dropped() {
        let mut run = Vec::new();
        run.extend_from_slice(&[0x3a, 0x02, 0x0a, 0x01]);
        run.extend_from_slice(&[0x2a, 0x04]);
        run.extend_from_slice(b"conv");
        let payload = raw_run_request(&run);

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        assert!(run.skill_options.is_none());
        assert_eq!(run.conversation_id.as_deref(), Some("conv"));
    }

    #[test]
    fn incompatible_pre_fetched_blobs_is_dropped() {
        let mut run = Vec::new();
        run.extend_from_slice(&[0x88, 0x01, 0x01]);
        run.extend_from_slice(&[0x2a, 0x04]);
        run.extend_from_slice(b"conv");
        let payload = raw_run_request(&run);

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        assert!(run.pre_fetched_blobs.is_empty());
        assert_eq!(run.conversation_id.as_deref(), Some("conv"));
    }

    #[test]
    fn incompatible_dev_raw_model_slug_is_dropped() {
        let mut run = Vec::new();
        run.extend_from_slice(&[0x90, 0x01, 0x01]);
        run.extend_from_slice(&[0x2a, 0x04]);
        run.extend_from_slice(b"conv");
        let payload = raw_run_request(&run);

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        assert!(run.dev_raw_model_slug.is_none());
        assert_eq!(run.conversation_id.as_deref(), Some("conv"));
    }

    #[test]
    fn valid_conversation_state_is_preserved() {
        let state = agent::ConversationStateStructure {
            root_prompt_messages_json: vec![b"prompt".to_vec()],
            ..Default::default()
        };
        let mut run = Vec::new();
        run.push(0x0a);
        write_varint(&mut run, state.encoded_len() as u64);
        run.extend_from_slice(&state.encode_to_vec());
        run.extend_from_slice(&[0x2a, 0x04]);
        run.extend_from_slice(b"conv");
        let payload = raw_run_request(&run);

        let decoded = decode(&request("", payload)).unwrap();
        let agent::agent_client_message::Message::RunRequest(run) = decoded.message.message.unwrap()
        else {
            panic!("expected run request");
        };
        assert_eq!(
            run.conversation_state.unwrap().root_prompt_messages_json,
            vec![b"prompt".to_vec()]
        );
    }
}

pub async fn append(
    registry: &TransportRegistry,
    request: DecodedAppend,
    parent: Option<TransportParent>,
) -> Result<ai::BidiAppendResponse> {
    let replace_closing = request.model_id().is_some();
    let handle = registry
        .get_or_create_for_append(&request.request_id, replace_closing)
        .await?;
    // A retried RunRequest (same message id, same conversation) must be able to
    // speak on this transport again. Cursor retries the same message over the
    // same Bidi stream after a drop, and without this the retry was answered
    // with `RunNotFound` for every frame until BYOK restarted (2026-10-26, see
    // docs/CHANGES.md). A different message does not reopen anything: it
    // replaces the worker inside the actor, and Stop still cancels.
    let _admission = match handle.admit() {
        Ok(admission) => admission,
        Err(error) => {
            return Err(error);
            #[allow(unreachable_code)]
            {
                let Some(retried) = request.retried_run_request() else {
                    return Err(error);
                };
                tracing::warn!(
                    request_id = request.request_id.as_str(),
                    %error,
                    retried,
                    "reopening a closed transport for a retried Cursor Run"
                );
                handle.reopen_for_retry();
                handle.admit()?
            }
        }
    };
    if let Some(conversation_id) = request.conversation_id() {
        handle.set_conversation_id(conversation_id)?;
    }
    if let Some(parent) = parent {
        handle.set_parent(parent)?;
    }
    if matches!(
        request.message.message.as_ref(),
        Some(agent::agent_client_message::Message::ClientHeartbeat(_))
    ) {
        handle.emit(&events::heartbeat())?;
    }
    handle
        .command(TransportCommand::Append {
            seqno: request.seqno,
            message: Box::new(request.message),
        })
        .await?;
    Ok(ai::BidiAppendResponse {})
}
