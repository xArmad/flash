//! Decodes Tool execution responses received from Cursor.
use crate::{
    cursor::{
        protocol::{events, proto::agent::v1 as pb},
        tools::{
            compat, edit,
            runtime::{CursorToolRuntime, ExecStage, PendingExec},
            tool_call_result::{self as result, ToolCompletion},
        },
    },
    model::ToolCall,
    Error, Result,
};

use super::request::edit_write_request;

pub enum ClientExecEvent {
    Delta(Box<pb::AgentServerMessage>),
    Message(Box<pb::AgentServerMessage>),
    Completed(Box<ToolCompletion>),
    Pending,
}

pub async fn client_event(
    message: &pb::ExecClientMessage,
    pending: &CursorToolRuntime,
) -> Result<ClientExecEvent> {
    if pending.is_interrupted(message.id).await {
        if message.message.as_ref().is_some_and(is_terminal) {
            pending.discard_exec(message.id).await;
        }
        return Ok(ClientExecEvent::Pending);
    }
    let call = match pending.exec_call(message.id).await {
        Some(call) => call,
        None if pending.completed_call(message.id).await.is_some() => {
            tracing::warn!(id = message.id, "ignoring duplicate terminal tool response");
            return Ok(ClientExecEvent::Pending);
        }
        None => {
            tracing::warn!(
                id = message.id,
                "ignoring response for unknown tool execution"
            );
            return Ok(ClientExecEvent::Pending);
        }
    };
    let Some(wire_result) = &message.message else {
        return Ok(ClientExecEvent::Pending);
    };
    let pb::exec_client_message::Message::ShellStream(stream) = wire_result else {
        let entry = take(message.id, pending).await?;
        return match entry.stage {
            ExecStage::EditRead => advance_edit(entry, wire_result, pending).await,
            ExecStage::Direct | ExecStage::DynamicMcp(_) | ExecStage::EditWrite(_) => {
                completed(entry, wire_result.clone())
            }
        };
    };
    use pb::shell_stream::Event;
    let event = match &stream.event {
        Some(Event::Stdout(stdout)) => {
            if pending.append_stdout(message.id, &stdout.data).await {
                ClientExecEvent::Delta(Box::new(shell_delta(&call, true, &stdout.data)))
            } else {
                ClientExecEvent::Pending
            }
        }
        Some(Event::Stderr(stderr)) => {
            if pending.append_stderr(message.id, &stderr.data).await {
                ClientExecEvent::Delta(Box::new(shell_delta(&call, false, &stderr.data)))
            } else {
                ClientExecEvent::Pending
            }
        }
        Some(Event::Start(_)) | Some(Event::HookContext(_)) => ClientExecEvent::Pending,
        Some(Event::Exit(exit)) => {
            let entry = take(message.id, pending).await?;
            let result = shell_exit_result(message, exit, &entry.stdout, &entry.stderr);
            completed(entry, pb::exec_client_message::Message::ShellResult(result))?
        }
        Some(Event::Backgrounded(backgrounded)) => {
            let entry = take(message.id, pending).await?;
            let result = shell_backgrounded_result(
                backgrounded,
                &entry.stdout,
                &entry.stderr,
                &entry.context.terminals_folder,
            );
            completed(entry, pb::exec_client_message::Message::ShellResult(result))?
        }
        Some(Event::Rejected(value)) => {
            let result = pb::ShellResult {
                result: Some(pb::shell_result::Result::Rejected(value.clone())),
                ..Default::default()
            };
            complete(
                message.id,
                pending,
                pb::exec_client_message::Message::ShellResult(result),
            )
            .await?
        }
        Some(Event::PermissionDenied(value)) => {
            let result = pb::ShellResult {
                result: Some(pb::shell_result::Result::PermissionDenied(value.clone())),
                ..Default::default()
            };
            complete(
                message.id,
                pending,
                pb::exec_client_message::Message::ShellResult(result),
            )
            .await?
        }
        Some(Event::SandboxUnsupported(value)) => {
            let result = pb::ShellResult {
                result: Some(pb::shell_result::Result::SpawnError(pb::ShellSpawnError {
                    command: value.command.clone(),
                    working_directory: value.working_directory.clone(),
                    error: value.reason.clone(),
                })),
                ..Default::default()
            };
            complete(
                message.id,
                pending,
                pb::exec_client_message::Message::ShellResult(result),
            )
            .await?
        }
        None => ClientExecEvent::Pending,
    };
    Ok(event)
}

pub async fn stream_closed(id: u32, pending: &CursorToolRuntime) -> Result<Option<ToolCompletion>> {
    if pending.is_interrupted(id).await {
        pending.discard_exec(id).await;
        return Ok(None);
    }
    let Some(entry) = pending.take_exec(id).await else {
        return Ok(None);
    };
    let error = "Cursor Exec stream closed before returning a terminal result";
    if entry.call.name.eq_ignore_ascii_case("Shell") || entry.call.name.eq_ignore_ascii_case("Bash")
    {
        let command = entry
            .call
            .arguments
            .get("command")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        let working_directory = entry
            .call
            .arguments
            .get("working_directory")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        return Ok(Some(result::from_exec(
            entry,
            &pb::exec_client_message::Message::ShellResult(pb::ShellResult {
                result: Some(pb::shell_result::Result::SpawnError(pb::ShellSpawnError {
                    command,
                    working_directory,
                    error: error.into(),
                })),
                ..Default::default()
            }),
        )?));
    }
    let rendered = match &entry.stage {
        ExecStage::DynamicMcp(definition) => {
            Ok(super::render_dynamic_mcp(&entry.call, definition, false))
        }
        _ => super::render_tool_call_with(
            &entry.call,
            false,
            &entry.context.workspace_path,
            &entry.context.conversation_id,
        ),
    };
    let mut rendered = match rendered {
        Ok(rendered) => rendered,
        Err(Error::Protocol(message)) => {
            return Ok(Some(compat::failure_with_message(&entry.call, message)));
        }
        Err(Error::Json(error)) => {
            return Ok(Some(compat::failure_with_message(
                &entry.call,
                error.to_string(),
            )));
        }
        Err(error) => return Err(error),
    };
    if let Some(tool) = rendered.tool.as_mut() {
        // A finished tool with no result case stays on the loading status.
        // The model is told the stream died. Stamp the error case so the
        // window shows that same sentence.
        stamp_closed_error(tool, error);
    }
    Ok(Some(ToolCompletion::from_rendered(
        &entry.call,
        entry.started_at_ms,
        error.into(),
        true,
        rendered,
    )?))
}

fn stamp_closed_error(tool: &mut pb::tool_call::Tool, message: &str) {
    use pb::tool_call::Tool;
    let message = message.to_string();
    match tool {
        Tool::ReadToolCall(tool) => {
            tool.result = Some(pb::ReadToolResult {
                result: Some(pb::read_tool_result::Result::Error(pb::ReadToolError {
                    error_message: message,
                })),
            });
        }
        Tool::ReadLintsToolCall(tool) => {
            tool.result = Some(pb::ReadLintsToolResult {
                result: Some(pb::read_lints_tool_result::Result::Error(
                    pb::ReadLintsToolError {
                        error_message: message,
                    },
                )),
            });
        }
        Tool::DeleteToolCall(tool) => {
            let path = tool
                .args
                .as_ref()
                .map(|args| args.path.clone())
                .unwrap_or_default();
            tool.result = Some(pb::DeleteResult {
                result: Some(pb::delete_result::Result::Error(pb::DeleteError {
                    path,
                    error: message,
                })),
            });
        }
        Tool::GrepToolCall(tool) => {
            tool.result = Some(pb::GrepResult {
                result: Some(pb::grep_result::Result::Error(pb::GrepError { error: message })),
            });
        }
        Tool::GlobToolCall(tool) => {
            tool.result = Some(pb::GlobToolResult {
                result: Some(pb::glob_tool_result::Result::Error(pb::GlobToolError {
                    error: message,
                })),
            });
        }
        Tool::LsToolCall(tool) => {
            let path = tool
                .args
                .as_ref()
                .map(|args| args.path.clone())
                .unwrap_or_default();
            tool.result = Some(pb::LsResult {
                result: Some(pb::ls_result::Result::Error(pb::LsError {
                    path,
                    error: message,
                })),
            });
        }
        Tool::EditToolCall(tool) => {
            let path = tool
                .args
                .as_ref()
                .map(|args| args.path.clone())
                .unwrap_or_default();
            tool.result = Some(pb::EditResult {
                result: Some(pb::edit_result::Result::Error(pb::EditError {
                    path,
                    error: message.clone(),
                    model_visible_error: Some(message),
                })),
            });
        }
        Tool::McpToolCall(tool) => {
            tool.result = Some(pb::McpToolResult {
                result: Some(pb::mcp_tool_result::Result::Error(pb::McpToolError {
                    error: message,
                    read_tool_def_reminder: String::new(),
                })),
            });
        }
        Tool::ReadMcpResourceToolCall(tool) => {
            let uri = tool
                .args
                .as_ref()
                .map(|args| args.uri.clone())
                .unwrap_or_default();
            tool.result = Some(pb::ReadMcpResourceExecResult {
                result: Some(pb::read_mcp_resource_exec_result::Result::Error(
                    pb::ReadMcpResourceError {
                        uri,
                        error: message,
                    },
                )),
            });
        }
        Tool::ListMcpResourcesToolCall(tool) => {
            tool.result = Some(pb::ListMcpResourcesExecResult {
                result: Some(pb::list_mcp_resources_exec_result::Result::Error(
                    pb::ListMcpResourcesError { error: message },
                )),
            });
        }
        Tool::GetMcpToolsToolCall(tool) => {
            tool.result = Some(pb::GetMcpToolsAgentResult {
                result: Some(pb::get_mcp_tools_agent_result::Result::Error(
                    pb::GetMcpToolsError { error: message },
                )),
            });
        }
        Tool::TaskToolCall(tool) => {
            tool.result = Some(pb::TaskResult {
                result: Some(pb::task_result::Result::Error(pb::TaskError { error: message })),
            });
        }
        Tool::AwaitToolCall(tool) => {
            tool.result = Some(pb::AwaitResult {
                result: Some(pb::await_result::Result::Error(pb::AwaitError { error: message })),
            });
        }
        Tool::WriteShellStdinToolCall(tool) => {
            tool.result = Some(pb::WriteShellStdinResult {
                result: Some(pb::write_shell_stdin_result::Result::Error(
                    pb::WriteShellStdinError { error: message },
                )),
            });
        }
        Tool::SearchConversationsToolCall(tool) => {
            tool.result = Some(pb::ConversationSearchResult {
                result: Some(pb::conversation_search_result::Result::Error(
                    pb::ConversationSearchError { error: message },
                )),
            });
        }
        _ => {}
    }
}

fn is_terminal(message: &pb::exec_client_message::Message) -> bool {
    use pb::{exec_client_message::Message, shell_stream::Event};

    match message {
        Message::ShellStream(stream) => matches!(
            stream.event.as_ref(),
            Some(Event::Exit(_))
                | Some(Event::Backgrounded(_))
                | Some(Event::Rejected(_))
                | Some(Event::PermissionDenied(_))
                | Some(Event::SandboxUnsupported(_))
        ),
        _ => true,
    }
}

async fn advance_edit(
    entry: PendingExec,
    result: &pb::exec_client_message::Message,
    registry: &CursorToolRuntime,
) -> Result<ClientExecEvent> {
    let read = match result {
        pb::exec_client_message::Message::ReadResult(result)
        | pb::exec_client_message::Message::RedactedReadResult(result) => result,
        _ => {
            let message = format!("expected ReadResult for edit tool {}", entry.call.name);
            return Ok(ClientExecEvent::Completed(Box::new(
                compat::failure_with_message(&entry.call, message),
            )));
        }
    };
    let write = match edit::after_read(&entry.call, read) {
        Ok(write) => write,
        Err(error) => {
            return Ok(ClientExecEvent::Completed(Box::new(result::edit_failure(
                entry, error,
            )?)))
        }
    };
    let id = registry
        .reserve_edit_write(
            &entry.call,
            &entry.context,
            write.clone(),
            entry.started_at_ms,
        )
        .await?;
    Ok(ClientExecEvent::Message(Box::new(edit_write_request(
        id,
        &entry.call,
        &write,
    )?)))
}

async fn complete(
    id: u32,
    pending: &CursorToolRuntime,
    result: pb::exec_client_message::Message,
) -> Result<ClientExecEvent> {
    completed(take(id, pending).await?, result)
}

async fn take(id: u32, pending: &CursorToolRuntime) -> Result<PendingExec> {
    pending
        .take_exec(id)
        .await
        .ok_or_else(|| Error::Protocol(format!("unknown terminal Exec id: {id}")))
}

fn completed(
    pending: PendingExec,
    result: pb::exec_client_message::Message,
) -> Result<ClientExecEvent> {
    let call = pending.call.clone();
    let completion = match result::from_exec(pending, &result) {
        Ok(completion) => completion,
        Err(Error::Protocol(message)) => compat::failure_with_message(&call, message),
        Err(Error::Json(error)) => compat::failure_with_message(&call, error.to_string()),
        Err(error) => return Err(error),
    };
    Ok(ClientExecEvent::Completed(Box::new(completion)))
}

fn shell_exit_result(
    message: &pb::ExecClientMessage,
    exit: &pb::ShellStreamExit,
    stdout: &str,
    stderr: &str,
) -> pb::ShellResult {
    let result = if exit.code == 0 && !exit.aborted {
        pb::shell_result::Result::Success(pb::ShellSuccess {
            working_directory: exit.cwd.clone(),
            exit_code: exit.code as i32,
            stdout: stdout.into(),
            stderr: stderr.into(),
            interleaved_output: Some(format!("{stdout}{stderr}")),
            // The Shell exec asks Cursor to write large output to this file.
            // Dropping the pointer left the model with empty streams and no
            // way to read what the command printed.
            output_location: exit.output_location.clone(),
            local_execution_time_ms: exit
                .local_execution_time_ms
                .or(message.local_execution_time_ms),
            ..Default::default()
        })
    } else {
        pb::shell_result::Result::Failure(pb::ShellFailure {
            working_directory: exit.cwd.clone(),
            exit_code: exit.code as i32,
            stdout: stdout.into(),
            stderr: stderr.into(),
            interleaved_output: Some(format!("{stdout}{stderr}")),
            abort_reason: exit.abort_reason,
            aborted: exit.aborted,
            output_location: exit.output_location.clone(),
            local_execution_time_ms: exit
                .local_execution_time_ms
                .or(message.local_execution_time_ms),
            ..Default::default()
        })
    };
    pb::ShellResult {
        result: Some(result),
        is_background: Some(false),
        ..Default::default()
    }
}

fn shell_backgrounded_result(
    backgrounded: &pb::ShellStreamBackgrounded,
    stdout: &str,
    stderr: &str,
    terminals_folder: &str,
) -> pb::ShellResult {
    pb::ShellResult {
        result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
            command: backgrounded.command.clone(),
            working_directory: backgrounded.working_directory.clone(),
            stdout: stdout.into(),
            stderr: stderr.into(),
            shell_id: Some(backgrounded.shell_id),
            pid: backgrounded.pid,
            ms_to_wait: backgrounded.ms_to_wait,
            background_reason: backgrounded.reason,
            interleaved_output: Some(format!("{stdout}{stderr}")),
            ..Default::default()
        })),
        is_background: Some(true),
        terminals_folder: (!terminals_folder.is_empty()).then(|| terminals_folder.into()),
        pid: backgrounded.pid,
        ..Default::default()
    }
}

fn shell_delta(call: &ToolCall, stdout: bool, content: &str) -> pb::AgentServerMessage {
    let delta = if stdout {
        pb::shell_tool_call_delta::Delta::Stdout(pb::ShellToolCallStdoutDelta {
            content: content.into(),
        })
    } else {
        pb::shell_tool_call_delta::Delta::Stderr(pb::ShellToolCallStderrDelta {
            content: content.into(),
        })
    };
    events::server_interaction(pb::interaction_update::Message::ToolCallDelta(Box::new(
        pb::ToolCallDeltaUpdate {
            call_id: call.call_id.clone(),
            tool_call_delta: Some(Box::new(pb::ToolCallDelta {
                delta: Some(pb::tool_call_delta::Delta::ShellToolCallDelta(
                    pb::ShellToolCallDelta { delta: Some(delta) },
                )),
            })),
            model_call_id: call.model_call_id.clone(),
        },
    )))
}

#[cfg(test)]
mod tests {
    use super::stamp_closed_error;
    use crate::cursor::protocol::proto::agent::v1 as pb;
    use crate::cursor::tools::codec::render_tool_call;
    use crate::model::ToolCall;
    use serde_json::json;

    #[test]
    fn a_streamed_exit_keeps_the_output_file_pointer() {
        let message = pb::ExecClientMessage {
            id: 1,
            ..Default::default()
        };
        let location = pb::OutputLocation {
            file_path: r"C:\term\9.txt".into(),
            size_bytes: 50_000,
            line_count: 900,
        };
        let exit = pb::ShellStreamExit {
            code: 0,
            cwd: r"C:\work".into(),
            output_location: Some(location.clone()),
            ..Default::default()
        };
        let result = super::shell_exit_result(&message, &exit, "", "");
        let Some(pb::shell_result::Result::Success(success)) = result.result else {
            panic!("expected a shell success");
        };
        assert_eq!(success.output_location, Some(location));

        let failed = pb::ShellStreamExit {
            code: 1,
            output_location: exit.output_location.clone(),
            ..exit
        };
        let result = super::shell_exit_result(&message, &failed, "", "");
        let Some(pb::shell_result::Result::Failure(failure)) = result.result else {
            panic!("expected a shell failure");
        };
        assert!(failure.output_location.is_some());
    }

    #[test]
    fn a_closed_read_stream_is_an_error_on_the_card() {
        let call = ToolCall {
            index: 0,
            call_id: "read-1".into(),
            model_call_id: "read-1".into(),
            name: "Read".into(),
            arguments_text: String::new(),
            arguments: json!({ "path": "a.ts" }),
            argument_error: None,
        };
        let mut rendered = render_tool_call(&call, false).unwrap();
        let message = "Cursor Exec stream closed before returning a terminal result";
        stamp_closed_error(rendered.tool.as_mut().unwrap(), message);
        let Some(pb::tool_call::Tool::ReadToolCall(tool)) = &rendered.tool else {
            panic!("expected a read card");
        };
        let Some(pb::read_tool_result::Result::Error(error)) = tool
            .result
            .as_ref()
            .and_then(|result| result.result.as_ref())
        else {
            panic!("a closed stream must not stay a card with no result");
        };
        assert_eq!(error.error_message, message);
    }
}
