//! Encodes Tool execution requests sent to Cursor.
use serde_json::{Map, Value};

use crate::{
    cursor::{
        protocol::proto::agent::v1 as pb,
        tools::{
            edit::{self, EditWrite},
            runtime::{ExecContext, McpRoute},
        },
    },
    model::ToolCall,
    Error, Result,
};

pub fn request(id: u32, call: &ToolCall, context: &ExecContext) -> Result<pb::AgentServerMessage> {
    use pb::exec_server_message::Message;
    let string = |name: &str| {
        call.arguments
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| Error::Protocol(format!("{} is missing {name}", call.name)))
    };
    // Claude 系模型常按 Claude Code 习惯输出别名参数(如 file_path),逐个回退兼容。
    let string_aliased = |names: &[&str]| -> Result<String> {
        for name in names {
            if let Some(value) = call.arguments.get(name).and_then(Value::as_str) {
                return Ok(value.to_string());
            }
        }
        Err(Error::Protocol(format!(
            "{} is missing {}",
            call.name, names[0]
        )))
    };
    let optional_string = |name: &str| {
        call.arguments
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let int = |name: &str| {
        call.arguments
            .get(name)
            .and_then(Value::as_i64)
            .map(|v| v as i32)
    };
    let message = match normalize(&call.name).as_str() {
        "shell" | "bash" => shell_exec(call, context)?,
        "read" => Message::ReadArgs(pb::ReadArgs {
            path: string_aliased(&["path", "file_path", "filePath"])?,
            tool_call_id: call.call_id.clone(),
            offset: int("offset"),
            limit: call
                .arguments
                .get("limit")
                .and_then(Value::as_u64)
                .map(|v| v as u32),
            encoding_hint: optional_string("encoding_hint"),
        }),
        "delete" => Message::DeleteArgs(pb::DeleteArgs {
            path: string_aliased(&["path", "file_path", "filePath"])?,
            tool_call_id: call.call_id.clone(),
        }),
        "grep" => {
            let _ = string("pattern")?;
            Message::GrepArgs(grep_args(call, &context.workspace_path))
        }
        "glob" => Message::GrepArgs(pb::GrepArgs {
            pattern: String::new(),
            path: glob_directory(
                first_argument(call, &["target_directory", "path"]),
                &context.workspace_path,
            ),
            glob: {
                let pattern = first_argument(call, &["glob_pattern", "glob"]);
                pattern.map(str::to_string)
            },
            output_mode: Some("files_with_matches".into()),
            tool_call_id: call.call_id.clone(),
            ..Default::default()
        }),
        "readlints" => Message::DiagnosticsArgs(pb::DiagnosticsArgs {
            path: call
                .arguments
                .get("paths")
                .and_then(Value::as_array)
                .and_then(|paths| paths.first())
                .and_then(Value::as_str)
                .unwrap_or_default()
                .into(),
            tool_call_id: call.call_id.clone(),
        }),
        "task" => Message::SubagentArgs(pb::SubagentArgs {
            tool_call_id: call.call_id.clone(),
            subagent_type: optional_string("subagent_type").unwrap_or_default(),
            model_id: string("model")?,
            prompt: string("prompt")?,
            readonly: false,
            resume_agent_id: optional_string("resume"),
            run_in_background: call
                .arguments
                .get("run_in_background")
                .and_then(Value::as_bool),
            continuation_config: None,
            parent_conversation_id: Some(context.conversation_id.clone()),
            interrupt: call.arguments.get("interrupt").and_then(Value::as_bool),
            mode: 0,
            fork_agent_id: None,
            root_parent_conversation_id: Some(context.root_conversation_id.clone()),
            selected_context: task_attachments(call),
            direct_meta_parent_child_subagent: None,
            environment: match optional_string("environment").as_deref() {
                Some("cloud") => pb::SubagentExecutionEnvironment::Cloud as i32,
                Some("local") | None => pb::SubagentExecutionEnvironment::Local as i32,
                Some(value) => {
                    return Err(Error::Protocol(format!(
                        "unknown Task environment: {value}"
                    )))
                }
            },
            cloud_base_branch: optional_string("cloud_base_branch"),
            credentials: None,
        }),
        "fetchmcpresource" => Message::ReadMcpResourceExecArgs(pb::ReadMcpResourceExecArgs {
            server: string("server")?,
            uri: string("uri")?,
            download_path: optional_string("downloadPath"),
            tool_call_id: call.call_id.clone(),
            smart_mode_approval: smart_mode_approval(
                call,
                "requestSmartModeApproval",
                "smartModeBlockReason",
            )?,
        }),
        "listmcpresources" => Message::ListMcpResourcesExecArgs(pb::ListMcpResourcesExecArgs {
            server: optional_string("server"),
        }),
        "searchconversations" => Message::ConversationSearchArgs(pb::ConversationSearchArgs {
            query: string_aliased(&["query", "search_term", "q"])?,
            tool_call_id: call.call_id.clone(),
            limit: call
                .arguments
                .get("limit")
                .and_then(Value::as_i64)
                .map(|v| v as i32),
        }),
        "ls" => Message::LsArgs(pb::LsArgs {
            path: string_aliased(&["path", "target_directory", "directory"])?,
            ignore: call
                .arguments
                .get("ignore")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect(),
            tool_call_id: call.call_id.clone(),
            sandbox_policy: None,
            timeout_ms: call
                .arguments
                .get("timeout_ms")
                .and_then(Value::as_u64)
                .map(|v| v.min(u64::from(u32::MAX)) as u32),
        }),
        "writeshellstdin" => {
            let shell_id = call
                .arguments
                .get("shell_id")
                .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                .ok_or_else(|| Error::Protocol(format!("{} is missing shell_id", call.name)))?
                as u32;
            Message::WriteShellStdinArgs(pb::WriteShellStdinArgs {
                shell_id,
                chars: string_aliased(&["chars", "text", "input"])?,
            })
        }
        // UUID agent ids only. Numeric shell ids are handled in tool_call_dispatch
        // before this exec path (terminal-file Await).
        "await" | "awaitshell" => {
            let agent_id = string_aliased(&["task_id", "agent_id", "shell_id"]).or_else(|_| {
                call.arguments
                    .get("shell_id")
                    .or_else(|| call.arguments.get("task_id"))
                    .and_then(Value::as_u64)
                    .map(|id| id.to_string())
                    .ok_or_else(|| Error::Protocol(format!("{} is missing task_id", call.name)))
            })?;
            Message::SubagentAwaitArgs(pb::SubagentAwaitArgs {
                agent_id,
                timeout_ms: call
                    .arguments
                    .get("block_until_ms")
                    .and_then(Value::as_u64)
                    .or_else(|| call.arguments.get("timeout_ms").and_then(Value::as_u64))
                    .unwrap_or(30_000)
                    .min(u64::from(u32::MAX)) as u32,
            })
        }
        other => {
            return Err(Error::Protocol(format!(
                "tool {other} is not executed through ExecServerMessage"
            )))
        }
    };
    let accept_hook_additional_contexts =
        if matches!(&message, pb::exec_server_message::Message::SubagentArgs(_)) {
            Some(false)
        } else {
            Some(true)
        };
    Ok(server_message(
        id,
        call,
        message,
        accept_hook_additional_contexts,
    ))
}

pub(crate) fn edit_read_request(id: u32, call: &ToolCall) -> Result<pb::AgentServerMessage> {
    Ok(server_message(
        id,
        call,
        pb::exec_server_message::Message::ReadArgs(pb::ReadArgs {
            path: edit::path(call)?,
            tool_call_id: call.call_id.clone(),
            ..Default::default()
        }),
        Some(true),
    ))
}

pub(super) fn edit_write_request(
    id: u32,
    call: &ToolCall,
    write: &EditWrite,
) -> Result<pb::AgentServerMessage> {
    Ok(server_message(
        id,
        call,
        pb::exec_server_message::Message::WriteArgs(pb::WriteArgs {
            path: edit::path(call)?,
            file_text: write.after.clone(),
            tool_call_id: call.call_id.clone(),
            return_file_content_after_write: false,
            file_bytes: Vec::new(),
            encoding_hint: None,
        }),
        Some(true),
    ))
}

fn server_message(
    id: u32,
    call: &ToolCall,
    message: pb::exec_server_message::Message,
    accept_hook_additional_contexts: Option<bool>,
) -> pb::AgentServerMessage {
    pb::AgentServerMessage {
        ttft_breakdown: None,
        message: Some(pb::agent_server_message::Message::ExecServerMessage(
            pb::ExecServerMessage {
                id,
                exec_id: call.call_id.clone(),
                span_context: None,
                accept_hook_additional_contexts,
                message: Some(message),
            },
        )),
    }
}

pub fn mcp_request(
    id: u32,
    call: &ToolCall,
    definition: &pb::McpToolDefinition,
) -> Result<pb::AgentServerMessage> {
    let args = call
        .arguments
        .as_object()
        .map(json_object_to_prost)
        .unwrap_or_default();
    Ok(pb::AgentServerMessage {
        ttft_breakdown: None,
        message: Some(pb::agent_server_message::Message::ExecServerMessage(
            pb::ExecServerMessage {
                id,
                exec_id: call.call_id.clone(),
                span_context: None,
                accept_hook_additional_contexts: None,
                message: Some(pb::exec_server_message::Message::McpArgs(pb::McpArgs {
                    name: definition.name.clone(),
                    args,
                    tool_call_id: call.call_id.clone(),
                    provider_identifier: definition.provider_identifier.clone(),
                    tool_name: definition.tool_name.clone(),
                    smart_mode_approval: None,
                    smart_mode_approval_only: false,
                    skip_approval: false,
                    server_identifier: String::new(),
                })),
            },
        )),
    })
}

pub(crate) fn mcp_meta_request(
    id: u32,
    call: &ToolCall,
    server_identifier: &str,
    route: &McpRoute,
) -> Result<pb::AgentServerMessage> {
    if route.name.is_empty() || route.provider_identifier.is_empty() || route.tool_name.is_empty() {
        return Err(Error::Protocol(format!(
            "MCP definition for {server_identifier} is incomplete"
        )));
    }
    let requested_tool = mcp_tool_argument(call);
    if requested_tool.is_empty() {
        return Err(Error::Protocol("CallMcpTool is missing toolName".into()));
    }
    if requested_tool != route.tool_name {
        return Err(Error::Protocol(format!(
            "MCP definition mismatch: requested {requested_tool}, resolved {}",
            route.tool_name
        )));
    }
    let args = call
        .arguments
        .get("arguments")
        .and_then(Value::as_object)
        .map(json_object_to_prost)
        .unwrap_or_default();
    Ok(server_message(
        id,
        call,
        pb::exec_server_message::Message::McpArgs(pb::McpArgs {
            name: route.name.clone(),
            args,
            tool_call_id: call.call_id.clone(),
            // Route provider stays the descriptor's provider (browser-use), not
            // the long server id. The stored card sets both name fields to the
            // server argument so the bubble is mcp-{server}-{tool}.
            provider_identifier: route.provider_identifier.clone(),
            tool_name: route.tool_name.clone(),
            smart_mode_approval: smart_mode_approval(
                call,
                "requestSmartModeApproval",
                "smartModeBlockReason",
            )?,
            smart_mode_approval_only: false,
            skip_approval: false,
            server_identifier: server_identifier.into(),
        }),
        Some(true),
    ))
}

pub fn mcp_state_request(id: u32, call: &ToolCall) -> pb::AgentServerMessage {
    // Do not forward the model's server string. The client treats
    // server_identifiers as exact ids. "browser" would come back with no
    // servers, and the local filter could neither substring-match
    // cursor-ide-browser nor list the real ids. Empty means every server;
    // mcp_state.rs filters after that.
    let server_identifiers = Vec::new();
    server_message(
        id,
        call,
        pb::exec_server_message::Message::McpStateExecArgs(pb::McpStateExecArgs {
            server_identifiers,
            kick_only: false,
        }),
        Some(false),
    )
}

pub fn abort(id: u32) -> pb::AgentServerMessage {
    pb::AgentServerMessage {
        ttft_breakdown: None,
        message: Some(pb::agent_server_message::Message::ExecServerControlMessage(
            pb::ExecServerControlMessage {
                message: Some(pb::exec_server_control_message::Message::Abort(
                    pb::ExecServerAbort { id },
                )),
            },
        )),
    }
}

fn shell_sandbox_policy(call: &ToolCall) -> Option<pb::SandboxPolicy> {
    let permissions = call.arguments.get("required_permissions")?.as_array()?;
    let perms: Vec<&str> = permissions.iter().filter_map(Value::as_str).collect();
    if perms.contains(&"all") {
        Some(pb::SandboxPolicy {
            r#type: pb::sandbox_policy::Type::InsecureNone as i32,
            network_access: Some(true),
            ..Default::default()
        })
    } else if perms.contains(&"full_network") {
        Some(pb::SandboxPolicy {
            r#type: pb::sandbox_policy::Type::WorkspaceReadwrite as i32,
            network_access: Some(true),
            ..Default::default()
        })
    } else {
        None
    }
}

/// Native foreground ShellArgs (composer 3d692101, bubbles 020695f3, 00d49534,
/// 02c31302, 126df879): close_stdin true, timeout 30000 when omitted,
/// file_output_threshold_bytes 40000, simple_commands are executable names.
/// block_until_ms 0 is a background card (bubble 1326a3b4): is_background true,
/// no timeout and no close_stdin. That exec uses BackgroundShellSpawnArgs, not
/// ShellStreamArgs. An earlier close_stdin=false came from reading client
/// terminal-reuse code instead of these stored ToolCalls. Field 23 on the
/// native args is a UUID the installed workbench ShellArgs schema does not
/// define (it stops at conversation_id), so it is not set.
fn shell_exec(
    call: &ToolCall,
    context: &ExecContext,
) -> Result<pb::exec_server_message::Message> {
    use pb::exec_server_message::Message;
    let command = call
        .arguments
        .get("command")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| Error::Protocol(format!("{} is missing command", call.name)))?;
    let parsed = super::shell_parse::parse_shell(&command);
    let directory = shell_directory(call, &context.workspace_path);
    let description = call
        .arguments
        .get("description")
        .and_then(Value::as_str)
        .map(str::to_string);
    let timeout = shell_timeout(call)?;
    if timeout == 0 {
        return Ok(Message::BackgroundShellSpawnArgs(pb::BackgroundShellSpawnArgs {
            command,
            working_directory: directory,
            tool_call_id: call.call_id.clone(),
            parsing_result: Some(parsed.parsing_result),
            sandbox_policy: shell_sandbox_policy(call),
            enable_write_shell_stdin_tool: false,
            description,
            classifier_result: None,
            output_notification: shell_notification(call)?,
            smart_mode_approval: smart_mode_approval(
                call,
                "request_smart_mode_approval",
                "smart_mode_block_reason",
            )?,
            hook_approval_requirement: None,
            skip_approval: false,
            conversation_id: optional_conversation(&context.conversation_id),
            admin_command_denylist: context.admin_command_denylist.clone(),
        }));
    }
    Ok(Message::ShellStreamArgs(shell_args(
        call,
        context,
        command,
        directory,
        parsed,
        timeout,
    )?))
}

pub(super) fn shell_card_args(
    call: &ToolCall,
    workspace: &str,
    conversation_id: &str,
) -> Result<pb::ShellArgs> {
    let command = call
        .arguments
        .get("command")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let parsed = super::shell_parse::parse_shell(&command);
    let directory = shell_directory(call, workspace);
    let timeout = shell_timeout(call)?;
    let context = ExecContext {
        conversation_id: conversation_id.to_string(),
        workspace_path: workspace.to_string(),
        ..ExecContext::default()
    };
    shell_args(call, &context, command, directory, parsed, timeout)
}

fn shell_args(
    call: &ToolCall,
    context: &ExecContext,
    command: String,
    directory: String,
    parsed: super::shell_parse::ShellParse,
    timeout: i32,
) -> Result<pb::ShellArgs> {
    let background = timeout == 0;
    Ok(pb::ShellArgs {
        command,
        working_directory: directory,
        timeout: if background { 0 } else { timeout },
        tool_call_id: call.call_id.clone(),
        simple_commands: parsed.simple_commands,
        has_input_redirect: parsed.has_input_redirect,
        has_output_redirect: parsed.has_output_redirect,
        parsing_result: Some(parsed.parsing_result),
        requested_sandbox_policy: shell_sandbox_policy(call),
        file_output_threshold_bytes: if background { None } else { Some(40_000) },
        is_background: background,
        skip_approval: false,
        timeout_behavior: if background {
            pb::TimeoutBehavior::Unspecified as i32
        } else {
            pb::TimeoutBehavior::Background as i32
        },
        hard_timeout: if background { None } else { Some(86_400_000) },
        description: call
            .arguments
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string),
        close_stdin: !background,
        output_notification: shell_notification(call)?,
        smart_mode_approval: smart_mode_approval(
            call,
            "request_smart_mode_approval",
            "smart_mode_block_reason",
        )?,
        conversation_id: optional_conversation(&context.conversation_id),
        admin_command_denylist: context.admin_command_denylist.clone(),
        ..Default::default()
    })
}

/// First non-empty string argument. Glob's model text already accepted
/// `glob` and `path`. The exec request and the card only read `glob_pattern`
/// and `target_directory`, so the window showed an empty pattern while the
/// model was told a pattern that was never searched.
pub(crate) fn first_argument<'a>(call: &'a ToolCall, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|name| {
        call.arguments
            .get(*name)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    })
}

/// Flash glob cards stored `targetDirectory: "."`. Native stores the absolute
/// workspace path (bubble 03b3bf17 is an absolute directory, not "."). An
/// empty value or "." is the workspace root. Any other relative path is joined
/// onto that root. An absolute path is kept. Collapsing every relative path
/// to the root was rejected: a glob of `server/src` would search the wrong tree.
pub(super) fn glob_directory(raw: Option<&str>, workspace: &str) -> Option<String> {
    let raw = raw.unwrap_or("").trim();
    let dot = raw.is_empty() || raw == "." || raw == "./" || raw == ".\\";
    if dot {
        return if workspace.is_empty() {
            None
        } else {
            Some(workspace.to_string())
        };
    }
    let path = std::path::Path::new(raw);
    if path.is_absolute() || workspace.is_empty() {
        return Some(raw.to_string());
    }
    Some(
        std::path::Path::new(workspace)
            .join(path)
            .to_string_lossy()
            .into_owned(),
    )
}

/// Native grep args always set path, case_insensitive, multiline, offset, and
/// output_mode. path uses the same workspace resolution as glob (omitted, `.`,
/// `./`, and `.\` are the absolute workspace). glob, head_limit, and context
/// are set only when the model sent them.
pub(super) fn grep_args(call: &ToolCall, workspace: &str) -> pb::GrepArgs {
    let pattern = call
        .arguments
        .get("pattern")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    pb::GrepArgs {
        pattern,
        path: glob_directory(
            call.arguments.get("path").and_then(Value::as_str),
            workspace,
        ),
        glob: arg_string(call, "glob"),
        output_mode: Some(
            arg_string(call, "output_mode").unwrap_or_else(|| "content".into()),
        ),
        context_before: arg_i32(call, "-B"),
        context_after: arg_i32(call, "-A"),
        context: arg_i32(call, "-C"),
        case_insensitive: Some(arg_bool(call, "-i").unwrap_or(false)),
        r#type: arg_string(call, "type"),
        head_limit: arg_i32(call, "head_limit"),
        multiline: Some(arg_bool(call, "multiline").unwrap_or(false)),
        sort: arg_string(call, "sort"),
        sort_ascending: arg_bool(call, "sort_ascending"),
        tool_call_id: call.call_id.clone(),
        sandbox_policy: None,
        offset: Some(arg_i32(call, "offset").unwrap_or(0)),
    }
}

fn arg_string(call: &ToolCall, name: &str) -> Option<String> {
    call.arguments
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn arg_i32(call: &ToolCall, name: &str) -> Option<i32> {
    call.arguments
        .get(name)
        .and_then(Value::as_i64)
        .map(|value| value as i32)
}

fn arg_bool(call: &ToolCall, name: &str) -> Option<bool> {
    call.arguments.get(name).and_then(Value::as_bool)
}

/// CallMcpTool's server id. `server` wins; `serverName`, `server_name`, and
/// `provider` are the aliases a model actually sends.
pub(crate) fn mcp_server_argument(call: &ToolCall) -> String {
    argument_alias(call, &["server", "serverName", "server_name", "provider"])
}

pub(crate) fn mcp_tool_argument(call: &ToolCall) -> String {
    argument_alias(call, &["toolName", "tool_name"])
}

fn argument_alias(call: &ToolCall, names: &[&str]) -> String {
    names
        .iter()
        .find_map(|name| {
            call.arguments
                .get(*name)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_default()
}

fn shell_directory(call: &ToolCall, workspace: &str) -> String {
    for name in ["working_directory", "cwd"] {
        if let Some(value) = call.arguments.get(name).and_then(Value::as_str) {
            if !value.is_empty() {
                return value.to_string();
            }
        }
    }
    workspace.to_string()
}

fn optional_conversation(conversation_id: &str) -> Option<String> {
    if conversation_id.is_empty() {
        None
    } else {
        Some(conversation_id.to_string())
    }
}

fn shell_timeout(call: &ToolCall) -> Result<i32> {
    let value = call
        .arguments
        .get("block_until_ms")
        .map(|value| {
            value
                .as_i64()
                .ok_or_else(|| Error::Protocol("Shell block_until_ms must be an integer".into()))
        })
        .transpose()?
        .unwrap_or(30_000);
    i32::try_from(value)
        .ok()
        .filter(|value| *value >= 0)
        .ok_or_else(|| Error::Protocol("Shell block_until_ms is out of range".into()))
}

fn smart_mode_approval(
    call: &ToolCall,
    request_field: &str,
    reason_field: &str,
) -> Result<Option<pb::SmartModeApproval>> {
    if !call
        .arguments
        .get(request_field)
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return Ok(None);
    }
    let reason = call
        .arguments
        .get(reason_field)
        .and_then(Value::as_str)
        .ok_or_else(|| Error::Protocol(format!("{} requires {reason_field}", call.name)))?;
    Ok(Some(pb::SmartModeApproval {
        request_id: call.call_id.clone(),
        reason: reason.to_string(),
    }))
}

fn shell_notification(call: &ToolCall) -> Result<Option<pb::ShellOutputNotificationConfig>> {
    let Some(value) = call.arguments.get("notify_on_output") else {
        return Ok(None);
    };
    let object = value
        .as_object()
        .ok_or_else(|| Error::Protocol("Shell notify_on_output must be an object".into()))?;
    let required = |field: &str| {
        object
            .get(field)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| Error::Protocol(format!("Shell notify_on_output is missing {field}")))
    };
    Ok(Some(pb::ShellOutputNotificationConfig {
        pattern: required("pattern")?,
        reason: required("reason")?,
        debounce: object.get("debounce_ms").and_then(Value::as_f64),
        notification_limit: None,
    }))
}

fn task_attachments(call: &ToolCall) -> Option<pb::SelectedContext> {
    let paths = call.arguments.get("file_attachments")?.as_array()?;
    let mut context = pb::SelectedContext::default();
    for path in paths.iter().filter_map(Value::as_str) {
        let extension = std::path::Path::new(path)
            .extension()
            .and_then(std::ffi::OsStr::to_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if matches!(extension.as_str(), "mp4" | "mov" | "webm" | "mkv") {
            context.selected_videos.push(pb::SelectedVideo {
                path: path.into(),
                filename: std::path::Path::new(path)
                    .file_name()
                    .and_then(std::ffi::OsStr::to_str)
                    .unwrap_or_default()
                    .into(),
                materialize_to_filesystem: true,
                ..Default::default()
            });
        } else {
            context.selected_images.push(pb::SelectedImage {
                path: path.into(),
                ..Default::default()
            });
        }
    }
    Some(context)
}

fn normalize(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(crate) fn json_object_to_prost(
    value: &Map<String, Value>,
) -> std::collections::HashMap<String, prost_types::Value> {
    value
        .iter()
        .map(|(key, value)| (key.clone(), prost_value(value)))
        .collect()
}

fn prost_value(value: &Value) -> prost_types::Value {
    use prost_types::{value::Kind, ListValue, Struct, Value as ProstValue};
    let kind = match value {
        Value::Null => Kind::NullValue(0),
        Value::Bool(v) => Kind::BoolValue(*v),
        Value::Number(v) => Kind::NumberValue(v.as_f64().unwrap_or_default()),
        Value::String(v) => Kind::StringValue(v.clone()),
        Value::Array(v) => Kind::ListValue(ListValue {
            values: v.iter().map(prost_value).collect(),
        }),
        Value::Object(v) => Kind::StructValue(Struct {
            fields: json_object_to_prost(v).into_iter().collect(),
        }),
    };
    ProstValue { kind: Some(kind) }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::request;
    use crate::cursor::protocol::proto::agent::v1 as pb;
    use crate::cursor::tools::runtime::ExecContext;
    use crate::model::ToolCall;

    #[test]
    fn bash_is_encoded_as_a_shell_exec_request() {
        // The dispatcher routes `bash`/`Bash` to the shell executor, so the
        // request codec must encode it as a Shell stream instead of erroring
        // with `tool bash is not executed through ExecServerMessage`.
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "Bash".into(),
            arguments_text: String::new(),
            arguments: json!({ "command": "ls -la" }),
            argument_error: None,
        };
        let message = request(1, &call, &ExecContext::default()).unwrap();
        let Some(pb::agent_server_message::Message::ExecServerMessage(exec)) = message.message
        else {
            panic!("expected an ExecServerMessage");
        };
        let Some(pb::exec_server_message::Message::ShellStreamArgs(args)) = exec.message else {
            panic!("expected ShellStreamArgs");
        };
        assert_eq!(args.command, "ls -la");
        assert!(args.close_stdin);
        assert!(!args.is_background);
        assert_eq!(args.timeout, 30_000);
        assert_eq!(args.file_output_threshold_bytes, Some(40_000));
        assert_eq!(args.simple_commands, vec!["ls".to_string()]);
    }

    #[test]
    fn background_shell_uses_spawn_args() {
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "Shell".into(),
            arguments_text: String::new(),
            arguments: json!({ "command": "sleep 30", "block_until_ms": 0 }),
            argument_error: None,
        };
        let message = request(1, &call, &ExecContext::default()).unwrap();
        let Some(pb::agent_server_message::Message::ExecServerMessage(exec)) = message.message
        else {
            panic!("expected an ExecServerMessage");
        };
        let Some(pb::exec_server_message::Message::BackgroundShellSpawnArgs(args)) = exec.message
        else {
            panic!("expected BackgroundShellSpawnArgs");
        };
        assert_eq!(args.command, "sleep 30");
        assert_eq!(args.parsing_result.unwrap().executable_commands[0].name, "sleep");
    }

    #[test]
    fn foreground_shell_card_matches_native_node_script() {
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "Shell".into(),
            arguments_text: String::new(),
            arguments: json!({
                "command": "node harness/next.cjs",
                "description": "Print the next harness job"
            }),
            argument_error: None,
        };
        let args = super::shell_card_args(
            &call,
            r"C:\Users\armad\Documents\websiteincremental",
            "3d692101-3e9d-4ba5-a69d-7d42457788be",
        )
        .unwrap();
        assert!(args.close_stdin);
        assert!(!args.is_background);
        assert_eq!(args.timeout, 30_000);
        assert_eq!(
            args.working_directory,
            r"C:\Users\armad\Documents\websiteincremental"
        );
        assert_eq!(args.simple_commands, vec!["node".to_string()]);
        assert_eq!(
            args.conversation_id.as_deref(),
            Some("3d692101-3e9d-4ba5-a69d-7d42457788be")
        );
        let parsed = args.parsing_result.unwrap();
        assert_eq!(parsed.executable_commands[0].args[0].value, "harness/next.cjs");
    }

    #[test]
    fn glob_dot_is_the_absolute_workspace_on_the_exec_and_the_card() {
        let workspace = r"C:\Users\armad\Documents\websiteincremental";
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "Glob".into(),
            arguments_text: String::new(),
            arguments: json!({ "glob_pattern": "*", "target_directory": "." }),
            argument_error: None,
        };
        let context = ExecContext {
            workspace_path: workspace.into(),
            ..ExecContext::default()
        };
        let message = request(1, &call, &context).unwrap();
        let Some(pb::agent_server_message::Message::ExecServerMessage(exec)) = message.message
        else {
            panic!("expected an ExecServerMessage");
        };
        let Some(pb::exec_server_message::Message::GrepArgs(args)) = exec.message else {
            panic!("expected GrepArgs");
        };
        assert_eq!(args.path.as_deref(), Some(workspace));
        assert_eq!(args.glob.as_deref(), Some("*"));
        let card =
            super::super::render::render_tool_call_with(&call, false, workspace, "conv").unwrap();
        let Some(pb::tool_call::Tool::GlobToolCall(tool)) = card.tool else {
            panic!("expected a glob card");
        };
        assert_eq!(
            tool.args.unwrap().target_directory.as_deref(),
            Some(workspace)
        );
        let nested = ToolCall {
            arguments: json!({ "glob_pattern": "*.rs", "target_directory": "server/src" }),
            ..call
        };
        let joined = super::glob_directory(
            Some("server/src"),
            workspace,
        );
        assert_eq!(
            std::path::Path::new(joined.as_deref().unwrap()),
            std::path::Path::new(workspace).join("server/src")
        );
        let message = request(1, &nested, &context).unwrap();
        let Some(pb::agent_server_message::Message::ExecServerMessage(exec)) = message.message
        else {
            panic!("expected an ExecServerMessage");
        };
        let Some(pb::exec_server_message::Message::GrepArgs(args)) = exec.message else {
            panic!("expected GrepArgs");
        };
        assert_eq!(args.path, joined);
    }

    #[test]
    fn glob_aliases_reach_the_exec_and_the_card() {
        let workspace = r"C:\flash\testbed";
        let call = ToolCall {
            index: 0,
            call_id: "glob-alias".into(),
            model_call_id: "glob-alias".into(),
            name: "Glob".into(),
            arguments_text: String::new(),
            arguments: json!({ "glob": "*.mjs", "path": "src" }),
            argument_error: None,
        };
        let context = ExecContext {
            workspace_path: workspace.into(),
            ..ExecContext::default()
        };
        let message = request(1, &call, &context).unwrap();
        let Some(pb::agent_server_message::Message::ExecServerMessage(exec)) = message.message
        else {
            panic!("expected an ExecServerMessage");
        };
        let Some(pb::exec_server_message::Message::GrepArgs(args)) = exec.message else {
            panic!("expected GrepArgs");
        };
        assert_eq!(args.glob.as_deref(), Some("*.mjs"));
        assert_eq!(args.path.as_deref(), Some(r"C:\flash\testbed\src"));
        let card =
            super::super::render::render_tool_call_with(&call, false, workspace, "conv").unwrap();
        let Some(pb::tool_call::Tool::GlobToolCall(tool)) = card.tool else {
            panic!("expected a glob card");
        };
        let args = tool.args.unwrap();
        assert_eq!(args.glob_pattern, "*.mjs");
        assert_eq!(args.target_directory.as_deref(), Some(r"C:\flash\testbed\src"));
    }

    #[test]
    fn grep_exec_sets_the_native_defaults_and_the_absolute_path() {
        let workspace = r"C:\flash\testbed";
        let call = ToolCall {
            index: 0,
            call_id: "grep-1".into(),
            model_call_id: "grep-1".into(),
            name: "Grep".into(),
            arguments_text: String::new(),
            arguments: json!({
                "pattern": "hello",
                "glob": "*.mjs",
                "head_limit": 5,
                "-A": 1,
                "-B": 2,
                "-C": 3,
                "-i": true,
                "multiline": true,
                "output_mode": "count"
            }),
            argument_error: None,
        };
        let context = ExecContext {
            workspace_path: workspace.into(),
            ..ExecContext::default()
        };
        let message = request(1, &call, &context).unwrap();
        let Some(pb::agent_server_message::Message::ExecServerMessage(exec)) = message.message
        else {
            panic!("expected an ExecServerMessage");
        };
        let Some(pb::exec_server_message::Message::GrepArgs(args)) = exec.message else {
            panic!("expected GrepArgs");
        };
        assert_eq!(args.pattern, "hello");
        assert_eq!(args.path.as_deref(), Some(workspace));
        assert_eq!(args.case_insensitive, Some(true));
        assert_eq!(args.multiline, Some(true));
        assert_eq!(args.offset, Some(0));
        assert_eq!(args.output_mode.as_deref(), Some("count"));
        assert_eq!(args.glob.as_deref(), Some("*.mjs"));
        assert_eq!(args.head_limit, Some(5));
        assert_eq!(args.context_before, Some(2));
        assert_eq!(args.context_after, Some(1));
        assert_eq!(args.context, Some(3));

        let omitted = ToolCall {
            arguments: json!({ "pattern": "hello", "path": "src" }),
            ..call
        };
        let args = super::grep_args(&omitted, workspace);
        assert_eq!(args.path.as_deref(), Some(r"C:\flash\testbed\src"));
        assert_eq!(args.case_insensitive, Some(false));
        assert_eq!(args.multiline, Some(false));
        assert_eq!(args.offset, Some(0));
        assert_eq!(args.output_mode.as_deref(), Some("content"));
        assert!(args.glob.is_none());
        assert!(args.head_limit.is_none());
        assert!(args.context.is_none());
    }
}
