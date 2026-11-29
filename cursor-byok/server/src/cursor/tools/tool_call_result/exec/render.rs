//! Renders command execution output for Cursor.
use serde_json::Value;

use crate::{cursor::protocol::proto::agent::v1 as pb, model::ToolCall, Error, Result};

pub(super) fn read(result: &pb::ReadResult, call: &ToolCall) -> Result<pb::ReadToolResult> {
    use pb::{read_result::Result as Input, read_tool_result::Result as Output};
    let result = match result.result.as_ref() {
        Some(Input::Success(success)) => Output::Success(pb::ReadToolSuccess {
            is_empty: match success.output.as_ref() {
                Some(pb::read_success::Output::Content(content)) => content.is_empty(),
                Some(pb::read_success::Output::Data(data)) => data.is_empty(),
                None => true,
            },
            exceeded_limit: success.truncated,
            total_lines: success.total_lines.max(0) as u32,
            file_size: success.file_size.max(0).min(u32::MAX as i64) as u32,
            path: success.path.clone(),
            read_range: read_range(call),
            include_line_numbers: call
                .arguments
                .get("include_line_numbers")
                .and_then(Value::as_bool),
            output: success.output.as_ref().map(|output| match output {
                pb::read_success::Output::Content(content) => {
                    pb::read_tool_success::Output::Content(content.clone())
                }
                pb::read_success::Output::Data(data) => {
                    pb::read_tool_success::Output::Data(data.clone())
                }
            }),
            ..Default::default()
        }),
        Some(Input::Error(value)) => error_read(&value.error),
        Some(Input::Rejected(value)) => error_read(&value.reason),
        Some(Input::FileNotFound(value)) => error_read(&format!("file not found: {}", value.path)),
        Some(Input::PermissionDenied(value)) => {
            error_read(&format!("permission denied: {}", value.path))
        }
        Some(Input::InvalidFile(value)) => error_read(&value.reason),
        None => return Err(missing("read")),
    };
    Ok(pb::ReadToolResult {
        result: Some(result),
    })
}

fn error_read(message: &str) -> pb::read_tool_result::Result {
    pb::read_tool_result::Result::Error(pb::ReadToolError {
        error_message: message.into(),
    })
}

fn read_range(call: &ToolCall) -> Option<pb::ReadRange> {
    // Native read bubbles (001f362a offset 40 limit 90, 003e7a8a limit 80 with
    // no offset) store an inclusive range. A missing offset starts at line 1,
    // so the Read line is `L1-80`, not `L0-80`. The end line is start+limit-1
    // (40+90-1 = 129).
    let limit = call
        .arguments
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value as u32)?;
    let start_line = match call.arguments.get("offset").and_then(Value::as_u64) {
        Some(offset) => offset as u32,
        None => 1,
    };
    Some(pb::ReadRange {
        start_line,
        end_line: start_line.saturating_add(limit).saturating_sub(1),
    })
}

pub(super) fn write(result: &pb::WriteResult) -> Result<pb::EditResult> {
    use pb::{edit_result::Result as Output, write_result::Result as Input};
    let result = match result.result.as_ref() {
        Some(Input::Success(success)) => Output::Success(pb::EditSuccess {
            path: success.path.clone(),
            after_full_file_content: success.file_content_after_write.clone().unwrap_or_default(),
            ..Default::default()
        }),
        Some(Input::PermissionDenied(value)) => {
            Output::WritePermissionDenied(pb::EditWritePermissionDenied {
                path: value.path.clone(),
                error: value.error.clone(),
                is_readonly: value.is_readonly,
            })
        }
        Some(Input::NoSpace(value)) => edit_error(&value.path, "no space left"),
        Some(Input::Error(value)) => edit_error(&value.path, &value.error),
        Some(Input::Rejected(value)) => Output::Rejected(pb::EditRejected {
            path: value.path.clone(),
            reason: value.reason.clone(),
        }),
        None => return Err(missing("write")),
    };
    Ok(pb::EditResult {
        result: Some(result),
    })
}

fn edit_error(path: &str, message: &str) -> pb::edit_result::Result {
    pb::edit_result::Result::Error(pb::EditError {
        path: path.into(),
        error: message.into(),
        model_visible_error: Some(message.into()),
    })
}

pub(super) fn diagnostics(result: &pb::DiagnosticsResult) -> Result<pb::ReadLintsToolResult> {
    use pb::{diagnostics_result::Result as Input, read_lints_tool_result::Result as Output};
    let result = match result.result.as_ref() {
        Some(Input::Success(success)) => {
            let diagnostics = success
                .diagnostics
                .iter()
                .map(|diagnostic| pb::DiagnosticItem {
                    severity: diagnostic.severity,
                    range: diagnostic.range.as_ref().map(|range| pb::DiagnosticRange {
                        start: range.start,
                        end: range.end,
                    }),
                    message: diagnostic.message.clone(),
                    source: diagnostic.source.clone(),
                    code: diagnostic.code.clone(),
                    is_stale: diagnostic.is_stale,
                })
                .collect::<Vec<_>>();
            Output::Success(pb::ReadLintsToolSuccess {
                file_diagnostics: vec![pb::FileDiagnostics {
                    path: success.path.clone(),
                    diagnostics_count: diagnostics.len() as i32,
                    diagnostics,
                }],
                total_files: 1,
                total_diagnostics: success.total_diagnostics,
            })
        }
        Some(Input::Error(value)) => lint_error(&value.error),
        Some(Input::Rejected(value)) => lint_error(&value.reason),
        Some(Input::FileNotFound(value)) => lint_error(&format!("file not found: {}", value.path)),
        Some(Input::PermissionDenied(value)) => {
            lint_error(&format!("permission denied: {}", value.path))
        }
        None => return Err(missing("diagnostics")),
    };
    Ok(pb::ReadLintsToolResult {
        result: Some(result),
    })
}

fn lint_error(message: &str) -> pb::read_lints_tool_result::Result {
    pb::read_lints_tool_result::Result::Error(pb::ReadLintsToolError {
        error_message: message.into(),
    })
}

pub(super) fn mcp(result: &pb::McpResult) -> Result<pb::McpToolResult> {
    use pb::{mcp_result::Result as Input, mcp_tool_result::Result as Output};
    let result = match result.result.as_ref() {
        Some(Input::Success(value)) => Output::Success(value.clone()),
        Some(Input::Error(value)) => mcp_error(&value.error),
        Some(Input::Rejected(value)) => Output::Rejected(value.clone()),
        Some(Input::PermissionDenied(value)) => Output::PermissionDenied(value.clone()),
        Some(Input::ToolNotFound(value)) => {
            mcp_error(&format!("MCP tool not found: {}", value.name))
        }
        Some(Input::ServerNotFound(value)) => {
            mcp_error(&format!("MCP server not found: {}", value.name))
        }
        Some(Input::Approved(_)) => {
            return Err(Error::Protocol("MCP approval is not terminal".into()))
        }
        None => return Err(missing("MCP")),
    };
    Ok(pb::McpToolResult {
        result: Some(result),
    })
}

fn mcp_error(message: &str) -> pb::mcp_tool_result::Result {
    pb::mcp_tool_result::Result::Error(pb::McpToolError {
        error: message.into(),
        read_tool_def_reminder: String::new(),
    })
}

pub(super) fn task(
    result: &pb::SubagentResult,
    call: &crate::model::ToolCall,
    started_at_ms: u64,
) -> Result<pb::TaskResult> {
    use pb::{subagent_result::Result as Input, task_result::Result as Output};
    let result = match result.result.as_ref() {
        Some(Input::Success(value)) => {
            let is_background = value.background_reason
                != pb::SubagentBackgroundReason::Unspecified as i32
                || call
                    .arguments
                    .get("run_in_background")
                    .and_then(serde_json::Value::as_bool)
                    == Some(true);
            Output::Success(pb::TaskSuccess {
                agent_id: Some(value.agent_id.clone()),
                is_background,
                duration_ms: Some(
                    crate::cursor::tools::runtime::now_ms().saturating_sub(started_at_ms),
                ),
                result_suffix: value.final_message.clone(),
                background_reason: value.background_reason,
                transcript_path: value.transcript_path.clone(),
                ..Default::default()
            })
        }
        Some(Input::Error(value)) => Output::Error(pb::TaskError {
            error: value.error.clone(),
        }),
        None => return Err(missing("subagent")),
    };
    Ok(pb::TaskResult {
        result: Some(result),
    })
}

/// Map client `SubagentAwaitResult` into the `AwaitToolCall` result oneof.
pub(super) fn await_from_subagent(result: &pb::SubagentAwaitResult) -> Result<pb::AwaitResult> {
    use pb::{await_result::Result as Out, subagent_await_result::Result as In};
    let mapped = match result.result.as_ref() {
        Some(In::Complete(done)) => Out::Complete(pb::AwaitTaskComplete {
            task_id: done.agent_id.clone(),
            runtime_ms: 0,
            output_file_path: done.transcript_path.clone().unwrap_or_default(),
            output_length: 0,
            regex_requested: false,
            regex_match: None,
            exit_code: None,
            wake_reason: done.final_message.clone(),
        }),
        Some(In::StillRunning(running)) => Out::StillRunning(pb::AwaitTaskStillRunning {
            task_id: running.agent_id.clone(),
            runtime_ms: 0,
            output_file_path: running.transcript_path.clone().unwrap_or_default(),
            output_length: 0,
            regex_requested: false,
            regex_match: None,
            wake_reason: None,
        }),
        Some(In::NotFound(missing_agent)) => Out::Error(pb::AwaitError {
            error: format!(
                "await not_found agent_id={}. Numeric shell ids are read from terminal files before this path; this id was not a shell file.",
                missing_agent.agent_id
            ),
        }),
        Some(In::Error(error)) => Out::Error(pb::AwaitError {
            error: error.error.clone(),
        }),
        None => return Err(missing("await")),
    };
    Ok(pb::AwaitResult {
        result: Some(mapped),
    })
}

/// Glob is encoded as GrepArgs with an empty pattern. The card and the
/// no-match text use the call's glob_pattern and target_directory instead.
pub(super) fn glob_query(call: &ToolCall) -> (String, String) {
    // Same names as codec::request::first_argument. That helper is private
    // to the codec module. An empty glob_pattern must not hide `glob`.
    let argument = |names: &[&str]| {
        names.iter().find_map(|name| {
            call.arguments
                .get(*name)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
        })
    };
    let pattern = argument(&["glob_pattern", "glob"]).unwrap_or("").to_string();
    let path = argument(&["target_directory", "path"])
        .unwrap_or("workspace")
        .to_string();
    (pattern, path)
}

pub(super) fn glob(result: &pb::GrepResult, call: &ToolCall) -> Result<pb::GlobToolResult> {
    use pb::{glob_tool_result::Result as Output, grep_result::Result as Input};
    let (pattern, path) = glob_query(call);
    let result = match result.result.as_ref() {
        Some(Input::Success(success)) => {
            let files = success
                .active_editor_result
                .iter()
                .chain(success.workspace_results.values())
                .find_map(|result| match result.result.as_ref() {
                    Some(pb::grep_union_result::Result::Files(files)) => Some(files),
                    _ => None,
                });
            Output::Success(pb::GlobToolSuccess {
                pattern: if success.pattern.is_empty() {
                    pattern
                } else {
                    success.pattern.clone()
                },
                path: if success.path.is_empty() {
                    path
                } else {
                    success.path.clone()
                },
                files: files.map(|value| value.files.clone()).unwrap_or_default(),
                total_files: files.map_or(0, |value| value.total_files),
                client_truncated: files.is_some_and(|value| value.client_truncated),
                ripgrep_truncated: files.is_some_and(|value| value.ripgrep_truncated),
            })
        }
        Some(Input::Error(value)) => Output::Error(pb::GlobToolError {
            error: value.error.clone(),
        }),
        None => return Err(missing("glob")),
    };
    Ok(pb::GlobToolResult {
        result: Some(result),
    })
}

/// Cursor's shell card is a success only when the result case is `success`
/// and the exit code is 0. The failure case is an error card even when the
/// exit code is 0 (the window showed an error for `ffmpeg -version` while the
/// model text treated that exit as the program's own output). A nonzero exit
/// on a success case is the other way around: the bubble marks every success
/// case as status success, and the model was told the command failed.
/// Rewrite the case so both eyes use the same rule. A still-running success
/// stays a success: the window attaches a live terminal only when `shellId`
/// is non-zero, and a made-up id would open the wrong terminal.
pub(super) fn align_shell_card(result: &mut pb::ShellResult, is_error: bool) {
    let Some(inner) = result.result.take() else {
        return;
    };
    result.result = Some(match inner {
        pb::shell_result::Result::Failure(failure) if !is_error => {
            pb::shell_result::Result::Success(success_from_failure(failure))
        }
        pb::shell_result::Result::Success(success) if is_error => {
            pb::shell_result::Result::Failure(failure_from_success(success))
        }
        other => other,
    });
}

fn success_from_failure(failure: pb::ShellFailure) -> pb::ShellSuccess {
    pb::ShellSuccess {
        command: failure.command,
        working_directory: failure.working_directory,
        exit_code: failure.exit_code,
        signal: failure.signal,
        stdout: failure.stdout,
        stderr: failure.stderr,
        execution_time: failure.execution_time,
        output_location: failure.output_location,
        interleaved_output: failure.interleaved_output,
        local_execution_time_ms: failure.local_execution_time_ms,
        output_head: failure.output_head,
        output_tail: failure.output_tail,
        elided_chars: failure.elided_chars,
        ..Default::default()
    }
}

fn failure_from_success(success: pb::ShellSuccess) -> pb::ShellFailure {
    pb::ShellFailure {
        command: success.command,
        working_directory: success.working_directory,
        exit_code: success.exit_code,
        signal: success.signal,
        stdout: success.stdout,
        stderr: success.stderr,
        execution_time: success.execution_time,
        output_location: success.output_location,
        interleaved_output: success.interleaved_output,
        aborted: false,
        local_execution_time_ms: success.local_execution_time_ms,
        output_head: success.output_head,
        output_tail: success.output_tail,
        elided_chars: success.elided_chars,
        ..Default::default()
    }
}

/// An `ls` timeout is not an error case in Cursor's bubble translation, so the
/// card finishes as completed while the model is told the listing timed out.
/// The error case is the one that shows the message.
pub(super) fn align_ls_card(result: &pb::LsResult, model_text: &str, is_error: bool) -> pb::LsResult {
    let Some(pb::ls_result::Result::Timeout(timeout)) = &result.result else {
        return result.clone();
    };
    if !is_error {
        return result.clone();
    }
    let path = timeout
        .directory_tree_root
        .as_ref()
        .map(|root| root.abs_path.clone())
        .unwrap_or_default();
    pb::LsResult {
        result: Some(pb::ls_result::Result::Error(pb::LsError {
            path,
            error: model_text.to_string(),
        })),
    }
}

/// Native background shells are a ShellToolCall: is_background on the result,
/// USER_REQUEST, shell_id, and pid. The spawn message has no terminals folder,
/// so the request context's folder is copied onto the card when it is set.
pub(super) fn background_shell(
    result: &pb::BackgroundShellSpawnResult,
    terminals_folder: &str,
) -> pb::ShellResult {
    use pb::background_shell_spawn_result::Result as R;
    let folder = (!terminals_folder.is_empty()).then(|| terminals_folder.to_string());
    let (mapped, pid) = match result.result.as_ref() {
        Some(R::Success(success)) => (
            pb::shell_result::Result::Success(pb::ShellSuccess {
                command: success.command.clone(),
                working_directory: success.working_directory.clone(),
                shell_id: Some(success.shell_id),
                pid: success.pid,
                background_reason: Some(pb::ShellBackgroundReason::UserRequest as i32),
                ..Default::default()
            }),
            success.pid,
        ),
        Some(R::Error(error)) => (
            pb::shell_result::Result::SpawnError(pb::ShellSpawnError {
                command: error.command.clone(),
                working_directory: error.working_directory.clone(),
                error: error.error.clone(),
            }),
            None,
        ),
        Some(R::Rejected(rejected)) => (pb::shell_result::Result::Rejected(rejected.clone()), None),
        Some(R::PermissionDenied(denied)) => {
            (pb::shell_result::Result::PermissionDenied(denied.clone()), None)
        }
        Some(R::SandboxUnsupported(unsupported)) => (
            pb::shell_result::Result::SpawnError(pb::ShellSpawnError {
                command: unsupported.command.clone(),
                working_directory: unsupported.working_directory.clone(),
                error: unsupported.reason.clone(),
            }),
            None,
        ),
        None => (
            pb::shell_result::Result::SpawnError(pb::ShellSpawnError {
                error: "background shell returned no result".into(),
                ..Default::default()
            }),
            None,
        ),
    };
    pb::ShellResult {
        is_background: Some(true),
        terminals_folder: folder,
        pid,
        result: Some(mapped),
        ..Default::default()
    }
}

/// Card copy of a grep result. `searched` is the absolute path the args used.
/// A leading `./` or `.\` is removed from file paths shown on the card. The
/// model-facing text is left as the client sent it.
pub(super) fn grep_result(result: &pb::GrepResult, searched: Option<&str>) -> pb::GrepResult {
    let mut result = result.clone();
    if let Some(pb::grep_result::Result::Success(success)) = result.result.as_mut() {
        if let Some(path) = searched.filter(|path| !path.is_empty()) {
            success.path = path.to_string();
        }
        if let Some(active) = success.active_editor_result.as_mut() {
            strip_grep_union(active);
        }
        for union in success.workspace_results.values_mut() {
            strip_grep_union(union);
        }
    }
    result
}

fn strip_grep_union(union: &mut pb::GrepUnionResult) {
    use pb::grep_union_result::Result as R;
    match union.result.as_mut() {
        Some(R::Files(files)) => {
            for file in &mut files.files {
                *file = strip_dot_slash(file);
            }
        }
        Some(R::Count(counts)) => {
            for count in &mut counts.counts {
                count.file = strip_dot_slash(&count.file);
            }
        }
        Some(R::Content(content)) => {
            for file in &mut content.matches {
                file.file = strip_dot_slash(&file.file);
            }
        }
        None => {}
    }
}

fn strip_dot_slash(path: &str) -> String {
    path.strip_prefix("./")
        .or_else(|| path.strip_prefix(".\\"))
        .unwrap_or(path)
        .to_string()
}

fn missing(name: &str) -> Error {
    Error::Protocol(format!("{name} returned no result"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ToolCall;
    use serde_json::json;

    fn call(arguments: serde_json::Value) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "Read".into(),
            arguments_text: String::new(),
            arguments,
            argument_error: None,
        }
    }

    #[test]
    fn read_range_matches_native_inclusive_lines() {
        let missing_offset = read_range(&call(json!({"limit": 80}))).unwrap();
        assert_eq!(missing_offset.start_line, 1);
        assert_eq!(missing_offset.end_line, 80);
        let ranged = read_range(&call(json!({"offset": 40, "limit": 90}))).unwrap();
        assert_eq!(ranged.start_line, 40);
        assert_eq!(ranged.end_line, 129);
    }
}
