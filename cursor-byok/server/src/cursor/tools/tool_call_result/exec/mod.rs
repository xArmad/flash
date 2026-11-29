//! Coordinates command execution Tool results.
mod output;
mod render;

use crate::{
    cursor::{protocol::proto::agent::v1 as pb, tools::codec as interaction},
    model::ToolResult,
    Error, Result,
};

use super::{gate, mcp_state, ReadImage, ToolCompletion};
use crate::cursor::tools::{
    edit,
    runtime::{ExecStage, PendingExec},
};

pub(crate) fn from_exec(
    pending: PendingExec,
    wire_result: &pb::exec_client_message::Message,
) -> Result<ToolCompletion> {
    use pb::{exec_client_message::Message, tool_call::Tool};
    let mut gated_shell = matches!(
        wire_result,
        Message::ShellResult(_) | Message::MiniSweAgentBashResult(_)
    )
    .then(|| wire_result.clone());
    if let Some(message) = gated_shell.as_mut() {
        gate::exec_message(message);
    }
    let wire_result = gated_shell.as_ref().unwrap_or(wire_result);
    if let Message::McpStateExecResult(result) = wire_result {
        return mcp_state::complete(pending, result);
    }
    let call = &pending.call;
    let read_image = read_image(wire_result);
    let terminals_folder = {
        let folder = pending.context.terminals_folder.as_str();
        (!folder.is_empty()).then_some(folder)
    };
    let (mut content, is_error) = output::output(wire_result, call, terminals_folder)?;
    if let Some(image) = &read_image {
        content = format!("Read image file: {}", image.path);
    }
    let mut rendered = match &pending.stage {
        ExecStage::DynamicMcp(definition) => {
            interaction::render_dynamic_mcp(call, definition, false)
        }
        _ => interaction::render_tool_call_with(
            call,
            false,
            &pending.context.workspace_path,
            &pending.context.conversation_id,
        )?,
    };
    match (rendered.tool.as_mut(), wire_result) {
        (Some(Tool::ShellToolCall(tool)), Message::ShellResult(result))
        | (Some(Tool::ShellToolCall(tool)), Message::MiniSweAgentBashResult(result)) => {
            tool.result = Some(result.clone());
        }
        // Native background shells are ShellToolCall cards, not the compat MCP
        // card. The spawn result has no ShellResult wrapper, so build one.
        (Some(Tool::ShellToolCall(tool)), Message::BackgroundShellSpawnResult(result)) => {
            if let Some(args) = tool.args.as_mut() {
                args.is_background = true;
            }
            tool.result = Some(render::background_shell(
                result,
                &pending.context.terminals_folder,
            ));
        }
        (Some(Tool::DeleteToolCall(tool)), Message::DeleteResult(result)) => {
            tool.result = Some(result.clone());
        }
        (Some(Tool::GrepToolCall(tool)), Message::GrepResult(result)) => {
            let searched = tool
                .args
                .as_ref()
                .and_then(|args| args.path.clone());
            tool.result = Some(render::grep_result(result, searched.as_deref()));
        }
        (Some(Tool::GlobToolCall(tool)), Message::GrepResult(result)) => {
            tool.result = Some(render::glob(result, call)?);
        }
        (Some(Tool::ReadToolCall(tool)), Message::ReadResult(result))
        | (Some(Tool::ReadToolCall(tool)), Message::RedactedReadResult(result)) => {
            tool.result = Some(render::read(result, call)?);
        }
        (Some(Tool::ReadLintsToolCall(tool)), Message::DiagnosticsResult(result)) => {
            tool.result = Some(render::diagnostics(result)?);
        }
        (Some(Tool::McpToolCall(tool)), Message::McpResult(result)) => {
            tool.result = Some(render::mcp(result)?);
        }
        (Some(Tool::ReadMcpResourceToolCall(tool)), Message::ReadMcpResourceExecResult(result)) => {
            tool.result = Some(result.clone());
        }
        (Some(Tool::ListMcpResourcesToolCall(tool)), Message::ListMcpResourcesExecResult(result)) => {
            tool.result = Some(result.clone());
        }
        (Some(Tool::TaskToolCall(tool)), Message::SubagentResult(result)) => {
            tool.result = Some(render::task(result, call, pending.started_at_ms)?);
        }
        (Some(Tool::AwaitToolCall(tool)), Message::SubagentAwaitResult(result)) => {
            // Map SubagentAwait → AwaitToolCall.result so the timeline stays typed.
            tool.result = Some(render::await_from_subagent(result)?);
        }
        (Some(Tool::WriteShellStdinToolCall(tool)), Message::WriteShellStdinResult(result)) => {
            tool.result = Some(result.clone());
        }
        (Some(Tool::LsToolCall(tool)), Message::LsResult(result)) => {
            tool.result = Some(result.clone());
        }
        (
            Some(Tool::SearchConversationsToolCall(tool)),
            Message::ConversationSearchResult(result),
        ) => {
            tool.result = Some(result.clone());
        }
        (Some(Tool::EditToolCall(tool)), Message::WriteResult(result)) => {
            tool.result = Some(match (&pending.stage, result.result.as_ref()) {
                (ExecStage::EditWrite(write), Some(pb::write_result::Result::Success(success))) => {
                    edit::success(success.path.clone(), write)
                }
                _ => render::write(result)?,
            });
        }
        _ => {
            return Err(Error::Protocol(format!(
                "unexpected Exec result for tool {}",
                call.name
            )));
        }
    }
    let tool = rendered.tool.ok_or_else(|| {
        Error::Protocol(format!("tool {} has no Cursor representation", call.name))
    })?;
    Ok(ToolCompletion::new(
        call,
        pending.started_at_ms,
        ToolResult {
            call_id: call.call_id.clone(),
            content,
            is_error,
            image: None,
        },
        tool,
    )
    .with_read_image(read_image))
}

fn read_image(message: &pb::exec_client_message::Message) -> Option<ReadImage> {
    use pb::{exec_client_message::Message, read_result::Result, read_success::Output};
    let result = match message {
        Message::ReadResult(result) | Message::RedactedReadResult(result) => result,
        _ => return None,
    };
    let Result::Success(success) = result.result.as_ref()? else {
        return None;
    };
    let Output::Data(data) = success.output.as_ref()? else {
        return None;
    };
    Some(ReadImage {
        mime_type: image_mime_type(data)?.into(),
        data: data.clone(),
        path: success.path.clone(),
    })
}

fn image_mime_type(data: &[u8]) -> Option<&'static str> {
    let reader = image::ImageReader::new(std::io::Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    let format = reader.format()?;
    let (width, height) = reader.into_dimensions().ok()?;
    if width == 0 || height == 0 {
        return None;
    }
    match format {
        image::ImageFormat::Png => Some("image/png"),
        image::ImageFormat::Jpeg => Some("image/jpeg"),
        image::ImageFormat::Gif => Some("image/gif"),
        image::ImageFormat::WebP => Some("image/webp"),
        _ => None,
    }
}

pub(crate) fn edit_failure(pending: PendingExec, error: String) -> Result<ToolCompletion> {
    let call = &pending.call;
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::EditToolCall(mut tool)) = rendered.tool.take() else {
        return Err(Error::Protocol(format!(
            "{} is not an edit tool",
            call.name
        )));
    };
    tool.result = Some(edit::failure(edit::path(call)?, error.clone()));
    Ok(ToolCompletion::new(
        call,
        pending.started_at_ms,
        ToolResult {
            call_id: call.call_id.clone(),
            content: error,
            is_error: true,
            image: None,
        },
        pb::tool_call::Tool::EditToolCall(tool),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cursor::tools::runtime::{ExecContext, ExecStage, PendingExec};
    use crate::model::ToolCall;
    use serde_json::json;

    fn pending(
        name: &str,
        arguments: serde_json::Value,
        workspace: &str,
        terminals: &str,
    ) -> PendingExec {
        PendingExec {
            call: ToolCall {
                index: 0,
                call_id: "call-1".into(),
                model_call_id: "model-1".into(),
                name: name.into(),
                arguments_text: String::new(),
                arguments,
                argument_error: None,
            },
            context: ExecContext {
                workspace_path: workspace.into(),
                terminals_folder: terminals.into(),
                ..ExecContext::default()
            },
            started_at_ms: 1,
            stdout: String::new(),
            stderr: String::new(),
            stage: ExecStage::Direct,
        }
    }

    #[test]
    fn background_spawn_success_is_a_native_shell_card() {
        let terminals = r"C:\Users\armad\.cursor\projects\flash-testbed\terminals";
        let done = from_exec(
            pending(
                "Shell",
                json!({
                    "command": "node server.js",
                    "description": "Start the server",
                    "working_directory": r"C:\flash\testbed",
                    "block_until_ms": 0
                }),
                r"C:\flash\testbed",
                terminals,
            ),
            &pb::exec_client_message::Message::BackgroundShellSpawnResult(
                pb::BackgroundShellSpawnResult {
                    result: Some(pb::background_shell_spawn_result::Result::Success(
                        pb::BackgroundShellSpawnSuccess {
                            shell_id: 4,
                            command: "node server.js".into(),
                            working_directory: r"C:\flash\testbed".into(),
                            pid: Some(4242),
                        },
                    )),
                },
            ),
        )
        .unwrap();
        assert!(!done.result().is_error);
        assert!(done.result().content.contains("shell_id 4"), "{}", done.result().content);
        assert!(done.result().content.contains("4242"));
        assert!(!done.result().content.contains("unsupported terminal"));
        let Some(pb::tool_call::Tool::ShellToolCall(tool)) = &done.tool_call().tool else {
            panic!("expected a native shell card");
        };
        let args = tool.args.as_ref().unwrap();
        assert!(args.is_background);
        assert_eq!(args.command, "node server.js");
        assert_eq!(args.working_directory, r"C:\flash\testbed");
        assert_eq!(args.description.as_deref(), Some("Start the server"));
        assert_eq!(args.simple_commands, vec!["node".to_string()]);
        assert!(args.parsing_result.is_some());
        let result = tool.result.as_ref().unwrap();
        assert_eq!(result.is_background, Some(true));
        assert_eq!(result.terminals_folder.as_deref(), Some(terminals));
        assert_eq!(result.pid, Some(4242));
        let Some(pb::shell_result::Result::Success(success)) = &result.result else {
            panic!("expected shell success");
        };
        assert_eq!(
            success.background_reason,
            Some(pb::ShellBackgroundReason::UserRequest as i32)
        );
        assert_eq!(success.shell_id, Some(4));
        assert_eq!(success.pid, Some(4242));
    }

    #[test]
    fn background_spawn_error_is_an_error_on_the_shell_card() {
        let done = from_exec(
            pending(
                "Shell",
                json!({ "command": "node server.js", "block_until_ms": 0 }),
                r"C:\flash\testbed",
                "",
            ),
            &pb::exec_client_message::Message::BackgroundShellSpawnResult(
                pb::BackgroundShellSpawnResult {
                    result: Some(pb::background_shell_spawn_result::Result::Error(
                        pb::BackgroundShellSpawnError {
                            command: "node server.js".into(),
                            working_directory: r"C:\flash\testbed".into(),
                            error: "spawn failed".into(),
                        },
                    )),
                },
            ),
        )
        .unwrap();
        assert!(done.result().is_error);
        assert!(done.result().content.contains("spawn failed"));
        assert!(matches!(
            done.tool_call().tool,
            Some(pb::tool_call::Tool::ShellToolCall(_))
        ));
    }

    #[test]
    fn grep_card_result_uses_the_absolute_path_and_strips_a_leading_dot_slash() {
        let workspace = r"C:\flash\testbed";
        let mut workspace_results = std::collections::HashMap::new();
        workspace_results.insert(
            "ws".into(),
            pb::GrepUnionResult {
                result: Some(pb::grep_union_result::Result::Content(
                    pb::GrepContentResult {
                        matches: vec![
                            pb::GrepFileMatch {
                                file: r".\src\greet.mjs".into(),
                                matches: vec![pb::GrepContentMatch {
                                    line_number: 1,
                                    content: "hi".into(),
                                    ..Default::default()
                                }],
                            },
                            pb::GrepFileMatch {
                                file: "./src/other.mjs".into(),
                                matches: vec![pb::GrepContentMatch {
                                    line_number: 2,
                                    content: "hi".into(),
                                    ..Default::default()
                                }],
                            },
                            pb::GrepFileMatch {
                                file: r"src\keep.mjs".into(),
                                matches: vec![pb::GrepContentMatch {
                                    line_number: 3,
                                    content: "hi".into(),
                                    ..Default::default()
                                }],
                            },
                            pb::GrepFileMatch {
                                file: "src/./nested.mjs".into(),
                                matches: vec![pb::GrepContentMatch {
                                    line_number: 4,
                                    content: "hi".into(),
                                    ..Default::default()
                                }],
                            },
                        ],
                        ..Default::default()
                    },
                )),
            },
        );
        let done = from_exec(
            pending("Grep", json!({"pattern": "hi"}), workspace, ""),
            &pb::exec_client_message::Message::GrepResult(pb::GrepResult {
                result: Some(pb::grep_result::Result::Success(pb::GrepSuccess {
                    pattern: "hi".into(),
                    path: ".".into(),
                    workspace_results,
                    ..Default::default()
                })),
            }),
        )
        .unwrap();
        let Some(pb::tool_call::Tool::GrepToolCall(tool)) = &done.tool_call().tool else {
            panic!("expected a grep card");
        };
        let args = tool.args.as_ref().unwrap();
        assert_eq!(args.path.as_deref(), Some(workspace));
        assert_eq!(args.case_insensitive, Some(false));
        assert_eq!(args.multiline, Some(false));
        assert_eq!(args.offset, Some(0));
        assert_eq!(args.output_mode.as_deref(), Some("content"));
        let Some(pb::grep_result::Result::Success(success)) =
            tool.result.as_ref().and_then(|result| result.result.as_ref())
        else {
            panic!("expected grep success");
        };
        assert_eq!(success.path, workspace);
        let files: Vec<&str> = success
            .workspace_results
            .values()
            .find_map(|union| match union.result.as_ref() {
                Some(pb::grep_union_result::Result::Content(content)) => Some(
                    content
                        .matches
                        .iter()
                        .map(|file| file.file.as_str())
                        .collect(),
                ),
                _ => None,
            })
            .unwrap();
        assert_eq!(
            files,
            vec![
                r"src\greet.mjs",
                "src/other.mjs",
                r"src\keep.mjs",
                "src/./nested.mjs",
            ]
        );
    }
}
