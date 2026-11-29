//! Converts server-local Tool completions into Tool results.
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde_json::{json, Value};

use crate::{
    cursor::{
        protocol::proto::agent::v1 as pb,
        tools::{codec as interaction, runtime::ExecContext},
    },
    model::{ToolCall, ToolResult},
    Error, Result,
};

use super::{now_ms, ToolCompletion};

const SUBAGENTS_DISABLED_REMINDER: &str = "<system_reminder>The user has disabled the subagent model. Please remind the user to enable it in Cursor Settings → Models → Explore Subagent Model.</system_reminder>";

pub(crate) fn local(
    call: &ToolCall,
    message_index: usize,
    context: &ExecContext,
) -> Result<ToolCompletion> {
    local_inner(call, message_index, context)
}

/// Which local tools do blocking work: a child process (`git blame`) or a
/// filesystem walk. Everything else is a in-memory card, ~microseconds.
///
/// Wrong turn, 2026-11-18: `blamebyfilepath` ran `std::process::Command::output`
/// straight on the Tokio worker inside `tool_call_dispatch::start`, which is an
/// `async fn`. A `git blame` in a 93 GB repository, or a `git` blocked behind a
/// directory lock held by another process, parks that worker for as long as the
/// child lives. A few of those at once and the runtime has no worker left: no
/// HTTP accept, no heartbeat, 0 % CPU, sockets LISTENING. That is the shape of
/// the 20:12:04Z freeze.
fn is_blocking_tool(name: &str) -> bool {
    matches!(normalized(name).as_str(), "blamebyfilepath")
}

/// The async entry point the dispatcher calls: blocking local tools run on the
/// blocking pool, so a slow `git` costs a blocking thread and never a worker.
pub(crate) async fn local_off_runtime(
    call: ToolCall,
    message_index: usize,
    context: ExecContext,
) -> Result<ToolCompletion> {
    if !is_blocking_tool(&call.name) {
        return local(&call, message_index, &context);
    }
    tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        blocking_tool_test_delay();
        local(&call, message_index, &context)
    })
    .await
    .map_err(|error| Error::Protocol(format!("local tool task failed: {error}")))?
}

/// Test seam: makes the blocking branch actually block, so the proof can show
/// the runtime keeps polling. A no-op in a production build (`#[cfg(test)]`
/// call site). The gate is process-wide and only the proof sets it: the tool
/// parks on a barrier instead of `sleep`, which makes red/green deterministic
/// (a sleep could let two tasks share one worker and hide the starvation).
#[cfg(test)]
pub(crate) static BLOCKING_TOOL_GATE: std::sync::OnceLock<(
    std::sync::Mutex<bool>,
    std::sync::Condvar,
)> = std::sync::OnceLock::new();

#[cfg(test)]
fn blocking_tool_test_delay() {
    if let Some(gate) = BLOCKING_TOOL_GATE.get() {
        // Bounded: a red run parks a worker here, and an unbounded wait would
        // hang the test instead of failing it.
        let (lock, condvar) = gate;
        let mut released = lock.lock().unwrap_or_else(|poison| poison.into_inner());
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1_500);
        while !*released {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                break;
            }
            let (next, _) = condvar.wait_timeout(released, left).unwrap_or_else(|poison| poison.into_inner());
            released = next;
        }
    }
}

fn local_inner(
    call: &ToolCall,
    message_index: usize,
    context: &ExecContext,
) -> Result<ToolCompletion> {
    match normalized(&call.name).as_str() {
        "todowrite" => todo_write(call, &context.conversation_id),
        "readtodos" => read_todos(call),
        "reportbug" => report_bug(call),
        "reflect" => reflect(call),
        "creategoal" => create_goal(call),
        "sendfinalsummary" => send_final_summary(call),
        "updategoal" => update_goal(call),
        "sendtouser" => send_to_user(call),
        "setactivebranch" => set_active_branch(call),
        "applyagentdiff" => apply_agent_diff(call),
        "blamebyfilepath" => blame_by_file_path(call, &context.workspace_path),
        "fetchcloudagentdata" => fetch_cloud_agent_data(call),
        "updatecurrentstep" => update_current_step(call, message_index),
        _ => Err(Error::Protocol(format!("unsupported tool: {}", call.name))),
    }
}

/// Cursor cannot render ReadTodos, ReportBug, BlameByFilePath, CreateGoal,
/// or UpdateGoal (`AgentResponseAdapter` throws and prints `[Tool: <case>]`).
/// `content` is still the model result. The wire card is FetchCloudAgentData,
/// which that adapter already renders, with this same text in summary or error.
fn unrenderable_card(call: &ToolCall, content: String, is_error: bool) -> Result<ToolCompletion> {
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::FetchCloudAgentDataToolCall(tool)) = rendered.tool.as_mut()
    else {
        return Err(Error::Protocol(
            "unrenderable local tool was not mapped to a generic Cursor card".into(),
        ));
    };
    tool.result = Some(pb::FetchCloudAgentDataResult {
        result: Some(if is_error {
            pb::fetch_cloud_agent_data_result::Result::Error(pb::FetchCloudAgentDataError {
                error: content.clone(),
            })
        } else {
            pb::fetch_cloud_agent_data_result::Result::Success(pb::FetchCloudAgentDataSuccess {
                summary: content.clone(),
                agent_count: 0,
                written_paths: Vec::new(),
                unavailable_bc_ids: Vec::new(),
            })
        }),
    });
    let tool = rendered.tool.ok_or_else(|| {
        Error::Protocol("unrenderable local tool was not mapped to a generic Cursor card".into())
    })?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content,
            is_error,
            image: None,
        },
        tool,
    ))
}

fn update_goal(call: &ToolCall) -> Result<ToolCompletion> {
    let raw = call
        .arguments
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("");
    // "completed" stays an alias of complete. Anything else used to become
    // Unspecified and still report success, so the model never retried.
    let status = match raw.to_ascii_lowercase().as_str() {
        "active" => pb::GoalStatus::Active as i32,
        "paused" => pb::GoalStatus::Paused as i32,
        "complete" | "completed" => pb::GoalStatus::Complete as i32,
        "cleared" => pb::GoalStatus::Cleared as i32,
        _ => {
            return unrenderable_card(
                call,
                "UpdateGoal status must be one of: active, paused, complete, cleared".into(),
                true,
            );
        }
    };
    unrenderable_card(
        call,
        format!("UpdateGoal acknowledged locally status={status}"),
        false,
    )
}

fn send_to_user(call: &ToolCall) -> Result<ToolCompletion> {
    let message = call
        .arguments
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::SendToUserToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol(
            "SendToUser has no Cursor representation".into(),
        ));
    };
    tool.result = Some(pb::SendToUserResult {
        result: Some(pb::send_to_user_result::Result::Success(
            pb::SendToUserSuccess {},
        )),
    });
    let tool = rendered
        .tool
        .ok_or_else(|| Error::Protocol("SendToUser has no Cursor representation".into()))?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: if message.is_empty() {
                "SendToUser acknowledged locally".into()
            } else {
                message
            },
            is_error: false,
            image: None,
        },
        tool,
    ))
}

fn set_active_branch(call: &ToolCall) -> Result<ToolCompletion> {
    // Wave 27: success ack only. This does not run `git checkout`.
    let branch = call
        .arguments
        .get("branch_name")
        .or_else(|| call.arguments.get("branch"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::SetActiveBranchToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol(
            "SetActiveBranch has no Cursor representation".into(),
        ));
    };
    tool.result = Some(pb::SetActiveBranchResult {
        result: Some(pb::set_active_branch_result::Result::Success(
            pb::SetActiveBranchSuccess {},
        )),
    });
    let tool = rendered.tool.ok_or_else(|| {
        Error::Protocol("SetActiveBranch has no Cursor representation".into())
    })?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: format!(
                "SetActiveBranch acknowledged locally for '{branch}'. git checkout was not run."
            ),
            is_error: false,
            image: None,
        },
        tool,
    ))
}

fn apply_agent_diff(call: &ToolCall) -> Result<ToolCompletion> {
    // Honest failure: no cloud diff applicator on Flash. Model should Write/StrReplace.
    let msg = "ApplyAgentDiff has no diff executor on this Pi Flash build. No files were changed. Use Write or StrReplace.".to_owned();
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::ApplyAgentDiffToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol(
            "ApplyAgentDiff has no Cursor representation".into(),
        ));
    };
    tool.result = Some(pb::ApplyAgentDiffResult {
        result: Some(pb::apply_agent_diff_result::Result::Error(
            pb::ApplyAgentDiffError {
                error: msg.clone(),
                applied_changes: Vec::new(),
            },
        )),
    });
    let tool = rendered.tool.ok_or_else(|| {
        Error::Protocol("ApplyAgentDiff has no Cursor representation".into())
    })?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: msg,
            is_error: true,
            image: None,
        },
        tool,
    ))
}

fn blame_by_file_path(call: &ToolCall, workspace: &str) -> Result<ToolCompletion> {
    let file_path = call
        .arguments
        .get("file_path")
        .or_else(|| call.arguments.get("path"))
        .or_else(|| call.arguments.get("filePath"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let start = call
        .arguments
        .get("start_line")
        .and_then(Value::as_i64);
    let end = call.arguments.get("end_line").and_then(Value::as_i64);
    let (content, is_error) = match run_git_blame(&file_path, workspace, start, end) {
        Ok(text) => (text, false),
        Err(error) => (error, true),
    };
    unrenderable_card(call, content, is_error)
}

fn resolve_blame_path(file_path: &str, workspace: &str) -> std::path::PathBuf {
    let path = std::path::Path::new(file_path);
    if path.is_absolute() || workspace.is_empty() {
        path.to_path_buf()
    } else {
        std::path::Path::new(workspace).join(path)
    }
}

fn run_git_blame(
    file_path: &str,
    workspace: &str,
    start: Option<i64>,
    end: Option<i64>,
) -> std::result::Result<String, String> {
    if file_path.is_empty() {
        return Err("BlameByFilePath is missing file_path".into());
    }
    let path = resolve_blame_path(file_path, workspace);
    let mut cmd = std::process::Command::new("git");
    if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        cmd.current_dir(dir);
    }
    cmd.arg("blame");
    // One bound used to be dropped unless both were set. Use the one bound
    // for both ends so `-L 12` still blames line 12.
    let start = start.filter(|line| *line > 0);
    let end = end.filter(|line| *line > 0);
    if let Some((start, end)) = match (start, end) {
        (Some(start), Some(end)) => Some((start, end)),
        (Some(start), None) => Some((start, start)),
        (None, Some(end)) => Some((end, end)),
        (None, None) => None,
    } {
        cmd.arg("-L").arg(format!("{start},{end}"));
    }
    let file_arg = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| file_path.to_string());
    cmd.arg("--").arg(file_arg);
    let output = cmd.output().map_err(|error| error.to_string())?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        Ok(if stdout.is_empty() {
            "git blame returned no lines".into()
        } else {
            stdout
        })
    } else {
        Err(if stderr.is_empty() {
            format!("git blame failed ({})", output.status)
        } else {
            stderr
        })
    }
}

fn fetch_cloud_agent_data(call: &ToolCall) -> Result<ToolCompletion> {
    let msg = "FetchCloudAgentData is a Cursor cloud feature. This Pi Flash build has no cloud agents.".to_owned();
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::FetchCloudAgentDataToolCall(tool)) = rendered.tool.as_mut()
    else {
        return Err(Error::Protocol(
            "FetchCloudAgentData has no Cursor representation".into(),
        ));
    };
    tool.result = Some(pb::FetchCloudAgentDataResult {
        result: Some(pb::fetch_cloud_agent_data_result::Result::Error(
            pb::FetchCloudAgentDataError { error: msg.clone() },
        )),
    });
    let tool = rendered.tool.ok_or_else(|| {
        Error::Protocol("FetchCloudAgentData has no Cursor representation".into())
    })?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: msg,
            is_error: true,
            image: None,
        },
        tool,
    ))
}

fn reflect(call: &ToolCall) -> Result<ToolCompletion> {
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::ReflectToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol("Reflect has no Cursor representation".into()));
    };
    tool.result = Some(pb::ReflectResult {
        result: Some(pb::reflect_result::Result::Success(pb::ReflectSuccess {})),
    });
    let tool = rendered
        .tool
        .ok_or_else(|| Error::Protocol("Reflect has no Cursor representation".into()))?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: "Reflect acknowledged locally".into(),
            is_error: false,
            image: None,
        },
        tool,
    ))
}

fn create_goal(call: &ToolCall) -> Result<ToolCompletion> {
    let objective = call
        .arguments
        .get("objective")
        .and_then(Value::as_str)
        .unwrap_or("");
    unrenderable_card(
        call,
        format!("CreateGoal acknowledged locally: {objective}"),
        false,
    )
}

fn send_final_summary(call: &ToolCall) -> Result<ToolCompletion> {
    let summary = call
        .arguments
        .get("final_summary")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::SendFinalSummaryToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol(
            "SendFinalSummary has no Cursor representation".into(),
        ));
    };
    tool.result = Some(pb::SendFinalSummaryResult {
        result: Some(pb::send_final_summary_result::Result::Success(
            pb::SendFinalSummarySuccess {
                final_summary: summary.clone(),
            },
        )),
    });
    let tool = rendered.tool.ok_or_else(|| {
        Error::Protocol("SendFinalSummary has no Cursor representation".into())
    })?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: if summary.is_empty() {
                "SendFinalSummary acknowledged locally".into()
            } else {
                summary
            },
            is_error: false,
            image: None,
        },
        tool,
    ))
}

fn report_bug(call: &ToolCall) -> Result<ToolCompletion> {
    // Wave 24: local ack — no cloud bug ingest under Pi Flash takeover.
    let title = call
        .arguments
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("bug");
    unrenderable_card(
        call,
        format!("ReportBug acknowledged locally (Flash): {title}"),
        false,
    )
}

fn read_todos(call: &ToolCall) -> Result<ToolCompletion> {
    // TodoWrite keeps a per-conversation list for the model text below.
    // ReadTodos stays this empty ack: the Pi bridge answers the real read
    // before the call reaches the proxy.
    unrenderable_card(call, r#"{"todos":[],"total_count":0}"#.into(), false)
}

pub(crate) fn subagents_disabled(call: &ToolCall) -> Result<ToolCompletion> {
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::TaskToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol("Task has no Cursor representation".into()));
    };
    tool.result = Some(pb::TaskResult {
        result: Some(pb::task_result::Result::Error(pb::TaskError {
            error: SUBAGENTS_DISABLED_REMINDER.into(),
        })),
    });
    let tool = rendered
        .tool
        .ok_or_else(|| Error::Protocol("Task has no Cursor representation".into()))?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: SUBAGENTS_DISABLED_REMINDER.into(),
            is_error: true,
            image: None,
        },
        tool,
    ))
}

/// In-memory only. Keyed by conversation id so merge:true can return the
/// full list instead of echoing the items just sent. Lost when the process exits.
static SESSION_TODOS: LazyLock<Mutex<HashMap<String, Vec<pb::TodoItem>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn todo_write(call: &ToolCall, conversation_id: &str) -> Result<ToolCompletion> {
    let incoming = todo_items(&call.arguments);
    let was_merge = call
        .arguments
        .get("merge")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let merged = {
        let mut sessions = SESSION_TODOS.lock().unwrap_or_else(|poison| poison.into_inner());
        let stored = sessions.entry(conversation_id.to_string()).or_default();
        if was_merge {
            for item in incoming {
                if !item.id.is_empty() {
                    if let Some(existing) = stored.iter_mut().find(|todo| todo.id == item.id) {
                        existing.content = item.content;
                        existing.status = item.status;
                        existing.dependencies = item.dependencies;
                        existing.updated_at = now_ms() as i64;
                        if existing.created_at == 0 {
                            existing.created_at = existing.updated_at;
                        }
                        continue;
                    }
                }
                stored.push(item);
            }
        } else {
            *stored = incoming;
        }
        stored.clone()
    };
    let content = json!({
        "merge": was_merge,
        "todos": merged.iter().map(|todo| json!({
            "id": todo.id,
            "content": todo.content,
            "status": todo_status_name(todo.status),
            "created_at": todo.created_at,
            "updated_at": todo.updated_at,
            "dependencies": todo.dependencies,
        })).collect::<Vec<_>>()
    })
    .to_string();
    let total_count = merged.len() as i32;
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::UpdateTodosToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol(
            "TodoWrite has no Cursor representation".into(),
        ));
    };
    tool.result = Some(pb::UpdateTodosResult {
        result: Some(pb::update_todos_result::Result::Success(
            pb::UpdateTodosSuccess {
                todos: merged,
                total_count,
                was_merge,
            },
        )),
    });
    let tool = rendered
        .tool
        .ok_or_else(|| Error::Protocol("TodoWrite has no Cursor representation".into()))?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content,
            is_error: false,
            image: None,
        },
        tool,
    ))
}

fn todo_status_name(status: i32) -> &'static str {
    if status == pb::TodoStatus::InProgress as i32 {
        "in_progress"
    } else if status == pb::TodoStatus::Completed as i32 {
        "completed"
    } else if status == pb::TodoStatus::Cancelled as i32 {
        "cancelled"
    } else {
        "pending"
    }
}

fn update_current_step(call: &ToolCall, message_index: usize) -> Result<ToolCompletion> {
    let current_step = call
        .arguments
        .get("current_step")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mut rendered = interaction::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::CommunicateUpdateToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol(
            "UpdateCurrentStep has no Cursor representation".into(),
        ));
    };
    let message_index = u32::try_from(message_index)
        .map_err(|_| Error::Protocol("Cursor message index space exhausted".into()))?;
    tool.result = Some(pb::CommunicateUpdateResult {
        result: Some(pb::communicate_update_result::Result::Success(
            pb::CommunicateUpdateSuccess {
                current_step: current_step.clone(),
                message_index,
            },
        )),
    });
    let tool = rendered
        .tool
        .ok_or_else(|| Error::Protocol("UpdateCurrentStep has no Cursor representation".into()))?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: serde_json::json!({
                "success": {
                    "current_step": current_step,
                    "message_index": message_index,
                }
            })
            .to_string(),
            is_error: false,
            image: None,
        },
        tool,
    ))
}

pub(crate) fn todo_items(arguments: &Value) -> Vec<pb::TodoItem> {
    todos_from(arguments.get("todos"))
}

pub(crate) fn plan_is_project(arguments: &Value) -> bool {
    arguments
        .get("is_project")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub(crate) fn plan_phases(arguments: &Value) -> Vec<pb::Phase> {
    arguments
        .get("phases")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|phase| pb::Phase {
            name: text(phase, "name"),
            todos: todos_from(phase.get("todos")),
        })
        .collect()
}

fn todos_from(value: Option<&Value>) -> Vec<pb::TodoItem> {
    let now = now_ms() as i64;
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|todo| {
            let created_at = todo_millis(todo, "created_at").unwrap_or(now);
            let updated_at = todo_millis(todo, "updated_at").unwrap_or(created_at);
            pb::TodoItem {
                id: text(todo, "id"),
                content: text(todo, "content"),
                status: match todo
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("pending")
                {
                    "in_progress" => pb::TodoStatus::InProgress as i32,
                    "completed" => pb::TodoStatus::Completed as i32,
                    "cancelled" => pb::TodoStatus::Cancelled as i32,
                    _ => pb::TodoStatus::Pending as i32,
                },
                created_at,
                updated_at,
                dependencies: todo
                    .get("dependencies")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
            }
        })
        .collect()
}

fn todo_millis(todo: &Value, name: &str) -> Option<i64> {
    let value = todo.get(name)?;
    let millis = value
        .as_i64()
        .or_else(|| value.as_u64().and_then(|millis| i64::try_from(millis).ok()))
        .filter(|millis| *millis > 0)?;
    Some(millis)
}

fn text(value: &Value, name: &str) -> String {
    value
        .get(name)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .into()
}

fn normalized(name: &str) -> String {
    name.chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(name: &str, arguments: Value) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model".into(),
            name: name.into(),
            arguments_text: String::new(),
            arguments,
            argument_error: None,
        }
    }

    fn card_text(completion: &ToolCompletion) -> (String, bool) {
        let Some(pb::tool_call::Tool::FetchCloudAgentDataToolCall(tool)) =
            completion.tool_call().tool.as_ref()
        else {
            panic!("expected the generic card, got {:?}", completion.tool_call().tool);
        };
        match tool.result.as_ref().and_then(|result| result.result.as_ref()) {
            Some(pb::fetch_cloud_agent_data_result::Result::Success(success)) => {
                (success.summary.clone(), false)
            }
            Some(pb::fetch_cloud_agent_data_result::Result::Error(error)) => {
                (error.error.clone(), true)
            }
            None => panic!("generic card has no result"),
        }
    }

    #[test]
    fn unrenderable_tools_keep_their_result_on_a_generic_card() {
        let update_goal = format!(
            "UpdateGoal acknowledged locally status={}",
            pb::GoalStatus::Complete as i32
        );
        let cases = [
            (
                call("ReadTodos", json!({})),
                r#"{"todos":[],"total_count":0}"#,
                false,
            ),
            (
                call("CreateGoal", json!({"objective": "ship the card"})),
                "CreateGoal acknowledged locally: ship the card",
                false,
            ),
            (
                call("UpdateGoal", json!({"status": "complete"})),
                update_goal.as_str(),
                false,
            ),
            (
                call("ReportBug", json!({"title": "blank read"})),
                "ReportBug acknowledged locally (Flash): blank read",
                false,
            ),
            (
                call("BlameByFilePath", json!({})),
                "BlameByFilePath is missing file_path",
                true,
            ),
        ];
        for (call, expected, is_error) in cases {
            let done = local(&call, 0, &ExecContext::default()).unwrap();
            assert_eq!(done.result().content, expected);
            assert_eq!(done.result().is_error, is_error);
            let (card, card_error) = card_text(&done);
            assert_eq!(card, expected);
            assert_eq!(card_error, is_error);
        }
    }

    #[test]
    fn blame_runs_git_and_returns_that_text() {
        // Relative to the file's directory, not the process cwd, and only
        // start_line is set so the missing end bound must still apply -L.
        let mut context = ExecContext::default();
        context.workspace_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/cursor/tools/tool_call_result")
            .display()
            .to_string();
        let done = local(
            &call(
                "BlameByFilePath",
                json!({ "file_path": "local.rs", "start_line": 1 }),
            ),
            0,
            &context,
        )
        .unwrap();
        assert!(!done.result().is_error, "{}", done.result().content);
        assert!(done.result().content.contains("Converts server-local"));
        assert!(
            !done.result().content.contains("fn todo_write"),
            "one line bound should not blame the whole file"
        );
        let (card, card_error) = card_text(&done);
        assert_eq!(card, done.result().content);
        assert!(!card_error);
    }

    /// The 2026-11-18 freeze, driven: a local tool that blocks must cost a
    /// blocking thread, not a runtime worker. On the old code the tool ran
    /// inside `tool_call_dispatch::start` on the worker itself, so enough of
    /// them parked every worker: no accept, no heartbeat, sockets LISTENING,
    /// 0 % CPU. The gate parks the tool deterministically, so this test is red
    /// on the old shape and green on `spawn_blocking`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_blocking_local_tool_does_not_park_the_runtime() {
        let slow = call(
            "BlameByFilePath",
            json!({ "file_path": "definitely/not/a/git/repo/file.rs" }),
        );
        // Opens when the test releases it; both calls park here, so a red run
        // parks both workers and the tick loop starves.
        let _ = BLOCKING_TOOL_GATE.set((
            std::sync::Mutex::new(false),
            std::sync::Condvar::new(),
        ));
        let mut tasks = Vec::new();
        for _ in 0..2 {
            tasks.push(tokio::spawn(local_off_runtime(
                slow.clone(),
                0,
                ExecContext::default(),
            )));
        }
        // While those block, the runtime must still poll: exactly what the
        // beacon's heartbeat task does, and what a parked runtime stops doing.
        let started = std::time::Instant::now();
        let mut ticks = 0;
        while ticks < 10 {
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            ticks += 1;
        }
        let elapsed = started.elapsed();
        // Release the parked calls either way, so a red run fails on the
        // elapsed time instead of waiting out the gate's own timeout.
        if let Some((lock, condvar)) = BLOCKING_TOOL_GATE.get() {
            let mut released = lock.lock().unwrap_or_else(|poison| poison.into_inner());
            *released = true;
            condvar.notify_all();
        }
        assert!(
            elapsed < std::time::Duration::from_millis(1_500),
            "the runtime was starved by a blocking local tool: 10 ticks took {elapsed:?}"
        );
        for task in tasks {
            let done = task.await.unwrap().unwrap();
            assert!(done.result().content.len() < 4096);
        }
    }

    /// A proof of the dispatch decision itself: the blocking tool is the one
    /// that leaves the runtime, and every in-memory card stays on it (moving
    /// those to the blocking pool would add a thread hop to every TodoWrite).
    #[test]
    fn only_the_child_process_tool_is_moved_off_the_runtime() {
        assert!(is_blocking_tool("BlameByFilePath"));
        assert!(is_blocking_tool("blamebyfilepath"));
        for in_memory in ["TodoWrite", "ReadTodos", "Reflect", "UpdateGoal"] {
            assert!(!is_blocking_tool(in_memory), "{in_memory} is in-memory");
        }
    }

    #[test]
    fn renderable_local_tools_keep_their_own_variants() {
        let summary = local(
            &call("SendFinalSummary", json!({"final_summary": "done"})),
            0,
            &ExecContext::default(),
        )
        .unwrap();
        assert_eq!(summary.result().content, "done");
        assert!(matches!(
            summary.tool_call().tool,
            Some(pb::tool_call::Tool::SendFinalSummaryToolCall(_))
        ));

        let cloud = local(&call("FetchCloudAgentData", json!({})), 0, &ExecContext::default()).unwrap();
        assert!(cloud.result().is_error);
        assert_eq!(
            cloud.result().content,
            "FetchCloudAgentData is a Cursor cloud feature. This Pi Flash build has no cloud agents."
        );
        let (card, card_error) = card_text(&cloud);
        assert_eq!(card, cloud.result().content);
        assert!(card_error);
    }

    #[test]
    fn update_goal_rejects_an_unknown_status() {
        let done = local(
            &call("UpdateGoal", json!({"status": "nope"})),
            0,
            &ExecContext::default(),
        )
        .unwrap();
        assert!(done.result().is_error);
        assert_eq!(
            done.result().content,
            "UpdateGoal status must be one of: active, paused, complete, cleared"
        );
    }

    #[test]
    fn todo_write_merge_returns_the_full_list() {
        let mut context = ExecContext::default();
        context.conversation_id = format!("todo-merge-{}", std::process::id());
        let first = local(
            &call(
                "TodoWrite",
                json!({"merge": false, "todos": [{"id": "a", "content": "keep", "status": "pending"}]}),
            ),
            0,
            &context,
        )
        .unwrap();
        assert!(first.result().content.contains("\"id\":\"a\""));
        let merged = local(
            &call(
                "TodoWrite",
                json!({"merge": true, "todos": [{"id": "b", "content": "add", "status": "in_progress"}]}),
            ),
            0,
            &context,
        )
        .unwrap();
        assert!(merged.result().content.contains("\"id\":\"a\""));
        assert!(merged.result().content.contains("\"id\":\"b\""));
        assert!(merged.result().content.contains("keep"));
    }

    #[test]
    fn todo_items_keep_status_and_real_timestamps() {
        let items = todo_items(&json!({
            "todos": [{
                "id": "meter",
                "content": "Show the window",
                "status": "in_progress",
                "created_at": 1_700_000_000_000_i64
            }]
        }));
        assert_eq!(items[0].status, pb::TodoStatus::InProgress as i32);
        assert_eq!(items[0].created_at, 1_700_000_000_000);
        assert_eq!(items[0].updated_at, 1_700_000_000_000);
        let fresh = todo_items(&json!({"todos": [{"id": "new", "content": "x", "status": "pending"}]}));
        assert!(fresh[0].created_at > 0);
        assert!(fresh[0].updated_at > 0);
    }

    #[test]
    fn plan_phases_and_project_flag_are_passed_through() {
        let arguments = json!({
            "is_project": true,
            "phases": [{
                "name": "Meter",
                "todos": [{"id": "a", "content": "limit", "status": "completed"}]
            }]
        });
        assert!(plan_is_project(&arguments));
        let phases = plan_phases(&arguments);
        assert_eq!(phases[0].name, "Meter");
        assert_eq!(phases[0].todos[0].status, pb::TodoStatus::Completed as i32);
        assert!(phases[0].todos[0].created_at > 0);
    }
}
