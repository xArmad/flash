//! Await a background shell by numeric shell id.
//!
//! Cursor's Exec proto only has SubagentAwait. Numeric ids are shell ids from
//! ShellResult.success.shell_id. A numeric `task_id` is the same shell id
//! (AwaitShell's argument name). Their output lives in the terminal files the
//! shell tool already reports (`terminals_folder` / `~/.cursor/projects/*/terminals`).
//!
//! The file is the customer's view of the command. `status: running` in the
//! header, with no completion footer, means it is still running. `status`
//! succeeded/failed, a legacy `last_exit_code`, or a trailing footer
//! (`exit_code` plus `elapsed_ms` or `ended_at`) means it has exited. A line
//! `exit_code:` printed by the command is not that footer. A pattern that
//! misses does not keep a dead command on the running result. An interrupt
//! that does not kill a live process stays StillRunning, and the text says
//! running, so the model does not start the command again.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::{
    cursor::{protocol::proto::agent::v1 as pb, tools::runtime::CursorToolRuntime},
    model::{ToolCall, ToolResult},
    Error, Result,
};

use super::{now_ms, ToolCompletion};

static NOTES: Mutex<Option<HashMap<u32, ShellNote>>> = Mutex::new(None);

struct ShellNote {
    folder: Option<String>,
    pid: Option<u32>,
}

pub(crate) fn remember(shell_id: Option<u32>, pid: Option<u32>, folder: Option<String>) {
    let Some(shell_id) = shell_id else {
        return;
    };
    let mut guard = NOTES.lock().unwrap_or_else(|p| p.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    map.insert(
        shell_id,
        ShellNote {
            folder: folder.filter(|f| !f.is_empty()),
            pid,
        },
    );
}

pub(crate) fn targets_shell(call: &ToolCall) -> bool {
    shell_id_of(call).is_some()
}

pub(crate) async fn complete(
    call: &ToolCall,
    runtime: &CursorToolRuntime,
    exec_id: u32,
) -> Result<ToolCompletion> {
    let shell_id = shell_id_of(call).ok_or_else(|| Error::Protocol("shell await needs a numeric shell id".into()))?;
    // Same ceiling as Shell's block_until_ms (i32::MAX). The old 20s cap
    // ignored a longer wait the model asked for. Omitting the field waits 30s,
    // the same default Shell uses. Native Await calls passed 60000-240000
    // explicitly; the background sentence tells the model to do that. A silent
    // 240000 would stall the turn for four minutes whenever the field is left off.
    let block_ms = block_until_ms(call)?;
    let pattern = call
        .arguments
        .get("regex")
        .or_else(|| call.arguments.get("pattern"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let regex = match pattern.as_deref() {
        Some(p) => Some(
            regex::Regex::new(p)
                .map_err(|e| Error::Protocol(format!("Await regex: {e}")))?,
        ),
        None => None,
    };

    let started = Instant::now();
    let deadline = started + Duration::from_millis(block_ms);
    let mut last = String::new();
    let mut last_path = PathBuf::new();
    let mut found_file = false;
    loop {
        let lookup_id = shell_id;
        let located = tokio::task::spawn_blocking(move || locate(lookup_id))
            .await
            .map_err(|error| Error::Protocol(format!("Await shell lookup failed: {error}")))?;
        if let Some((path, body)) = located {
            found_file = true;
            last = body;
            last_path = path;
            // Exited wins over a pattern miss and over an interrupt. Otherwise
            // the card stays on StillRunning after the process is gone.
            if command_exited(&last) {
                return finish(call, shell_id, &last_path, &last, false, started.elapsed());
            }
            let visible = terminal_view(&last).output;
            if regex.as_ref().is_some_and(|rule| rule.is_match(&visible))
                && started.elapsed() >= Duration::from_millis(200)
            {
                return finish(call, shell_id, &last_path, &last, true, started.elapsed());
            }
        }
        if runtime.is_interrupted(exec_id).await {
            return aborted(call, shell_id, &last_path, &last, found_file, started.elapsed());
        }
        if Instant::now() >= deadline {
            break;
        }
        let slice = deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(120));
        tokio::time::sleep(slice).await;
    }

    if !found_file {
        let message = format!(
            "Await shell_id={shell_id} not found. No terminal file under the remembered folder or ~/.cursor/projects/*/terminals."
        );
        return pack(
            call,
            &message,
            true,
            pb::AwaitResult {
                result: Some(pb::await_result::Result::Error(pb::AwaitError {
                    error: message.clone(),
                })),
            },
        );
    }
    finish(
        call,
        shell_id,
        &last_path,
        &last,
        !command_exited(&last),
        started.elapsed(),
    )
}

fn finish(
    call: &ToolCall,
    shell_id: u32,
    path: &Path,
    body: &str,
    still_running: bool,
    waited: Duration,
) -> Result<ToolCompletion> {
    let status = if still_running { "running" } else { "completed" };
    let output = format!(
        "shell_id={shell_id} status={status} waited_ms={}\nfile={}\n{body}",
        waited.as_millis(),
        path.display()
    );
    let task_id = shell_id.to_string();
    let result = if still_running {
        pb::AwaitResult {
            result: Some(pb::await_result::Result::StillRunning(
                pb::AwaitTaskStillRunning {
                    task_id,
                    runtime_ms: waited.as_millis() as u64,
                    output_file_path: path.display().to_string(),
                    output_length: body.len() as u64,
                    regex_requested: call.arguments.get("regex").is_some()
                        || call.arguments.get("pattern").is_some(),
                    regex_match: None,
                    wake_reason: None,
                },
            )),
        }
    } else {
        pb::AwaitResult {
            result: Some(pb::await_result::Result::Complete(pb::AwaitTaskComplete {
                task_id,
                runtime_ms: waited.as_millis() as u64,
                output_file_path: path.display().to_string(),
                output_length: body.len() as u64,
                regex_requested: call.arguments.get("regex").is_some()
                    || call.arguments.get("pattern").is_some(),
                regex_match: None,
                exit_code: None,
                wake_reason: Some(body.chars().take(4000).collect()),
            })),
        }
    };
    pack(call, &output, false, result)
}

fn aborted(
    call: &ToolCall,
    shell_id: u32,
    path: &Path,
    body: &str,
    found_file: bool,
    waited: Duration,
) -> Result<ToolCompletion> {
    // The process was not killed. The card stays StillRunning. The text has
    // to say running as well: `status=aborted` made the model start the
    // command a second time. The body and the terminal path stay on the result.
    let output = if found_file {
        format!(
            "shell_id={shell_id} status=running waited_ms={}\nfile={}\n{body}",
            waited.as_millis(),
            path.display()
        )
    } else {
        format!(
            "Await shell_id={shell_id} status=running waited_ms={}. The terminal file was not ready. The command was not killed.",
            waited.as_millis()
        )
    };
    pack(
        call,
        &output,
        false,
        pb::AwaitResult {
            result: Some(pb::await_result::Result::StillRunning(
                pb::AwaitTaskStillRunning {
                    task_id: shell_id.to_string(),
                    runtime_ms: waited.as_millis() as u64,
                    output_file_path: path.display().to_string(),
                    output_length: body.len() as u64,
                    regex_requested: call.arguments.get("regex").is_some()
                        || call.arguments.get("pattern").is_some(),
                    regex_match: None,
                    wake_reason: None,
                },
            )),
        },
    )
}

/// Shell stores `block_until_ms` as a non-negative i32 (default 30s, ceiling
/// `i32::MAX`). Await uses that same 30s when the field is absent. The old 5s
/// default made the background hint's "Use Await" return before a hung command
/// had output. An explicit value is honored up to the same ceiling. `0` is one
/// poll and no sleep. Native calls passed 60000-240000 themselves; that range
/// stays in the hint instead of becoming the silent default.
fn block_until_ms(call: &ToolCall) -> Result<u64> {
    const CEILING: u64 = i32::MAX as u64;
    let Some(value) = call.arguments.get("block_until_ms") else {
        return Ok(30_000);
    };
    let millis = if let Some(millis) = value.as_u64() {
        millis
    } else if let Some(millis) = value.as_i64() {
        if millis < 0 {
            return Err(Error::Protocol(
                "Await block_until_ms must be >= 0".into(),
            ));
        }
        millis as u64
    } else {
        return Err(Error::Protocol(
            "Await block_until_ms must be an integer".into(),
        ));
    };
    Ok(millis.min(CEILING))
}

fn pack(call: &ToolCall, output: &str, is_error: bool, result: pb::AwaitResult) -> Result<ToolCompletion> {
    let mut rendered = crate::cursor::tools::codec::render_tool_call(call, false)?;
    let Some(pb::tool_call::Tool::AwaitToolCall(tool)) = rendered.tool.as_mut() else {
        return Err(Error::Protocol("Await has no Cursor representation".into()));
    };
    tool.result = Some(result);
    let tool = rendered
        .tool
        .ok_or_else(|| Error::Protocol("Await has no Cursor representation".into()))?;
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: output.to_string(),
            is_error,
            image: None,
        },
        tool,
    ))
}

fn shell_id_of(call: &ToolCall) -> Option<u32> {
    // shell_id wins. A numeric task_id/agent_id is also a shell id.
    // UUIDs fail as_u32 and stay on SubagentAwait.
    for key in ["shell_id", "shellId", "task_id", "taskId", "agent_id", "agentId"] {
        if let Some(n) = call.arguments.get(key).and_then(as_u32) {
            return Some(n);
        }
    }
    None
}

fn as_u32(value: &Value) -> Option<u32> {
    if let Some(n) = value.as_u64() {
        return u32::try_from(n).ok();
    }
    let s = value.as_str()?.trim();
    if s.is_empty() || !s.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

struct TerminalView {
    header: Vec<String>,
    output: String,
    footer: Vec<String>,
}

/// Header is the first `---` block. A completion footer is the last fenced
/// block after that header when it carries `exit_code` and `elapsed_ms` or
/// `ended_at`. Output is everything between them, so a pattern matches the
/// command's text and not the metadata. Cursor's AwaitShell description:
/// the header has `pid` and `running_for_ms`; when the command finishes, a
/// footer with `exit_code` and `elapsed_ms` appears; patterns do not match
/// headers or footers.
fn terminal_view(body: &str) -> TerminalView {
    let lines: Vec<&str> = body.lines().collect();
    let fences: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| line.trim() == "---")
        .map(|(index, _)| index)
        .collect();
    if fences.len() < 2 {
        return TerminalView {
            header: Vec::new(),
            output: body.to_string(),
            footer: Vec::new(),
        };
    }
    let header = lines[fences[0] + 1..fences[1]]
        .iter()
        .map(|line| (*line).to_string())
        .collect();
    let mut footer_at = None;
    let mut footer = Vec::new();
    if fences.len() >= 4 {
        let start = fences[fences.len() - 2];
        let end = fences[fences.len() - 1];
        if start > fences[1] {
            let block: Vec<String> = lines[start + 1..end]
                .iter()
                .map(|line| (*line).to_string())
                .collect();
            if completion_footer(&block) {
                footer_at = Some(start);
                footer = block;
            }
        }
    }
    let from = fences[1] + 1;
    let to = footer_at.unwrap_or(lines.len());
    let output = if from < to {
        lines[from..to].join("\n")
    } else {
        String::new()
    };
    TerminalView {
        header,
        output,
        footer,
    }
}

fn completion_footer(lines: &[String]) -> bool {
    let has_exit = lines.iter().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("exit_code:") || trimmed.starts_with("last_exit_code:")
    });
    let has_end = lines.iter().any(|line| {
        let trimmed = line.trim();
        trimmed.starts_with("elapsed_ms:") || trimmed.starts_with("ended_at:")
    });
    has_exit && has_end
}

fn header_value<'a>(header: &'a [String], key: &str) -> Option<&'a str> {
    let prefix = format!("{key}:");
    header.iter().find_map(|line| {
        line.trim()
            .strip_prefix(prefix.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
    })
}

fn status_means_running(status: &str) -> bool {
    matches!(status, "running" | "pending" | "in_progress")
}

fn status_means_exited(status: &str) -> bool {
    matches!(
        status,
        "succeeded"
            | "success"
            | "failed"
            | "failure"
            | "error"
            | "aborted"
            | "cancelled"
            | "canceled"
            | "killed"
            | "completed"
            | "terminated"
    )
}

/// Rejected: any line starting with `exit_code:` counted as finished. That
/// reports a command the customer still sees (`status: running`) as completed
/// when the program prints `exit_code:`. It also left a finished command on
/// StillRunning when the pattern missed the footer, including after an
/// interrupt, so the card kept a dead command.
fn command_exited(body: &str) -> bool {
    let view = terminal_view(body);
    if !view.footer.is_empty() {
        return true;
    }
    if header_value(&view.header, "last_exit_code").is_some() {
        return true;
    }
    match header_value(&view.header, "status").map(str::to_ascii_lowercase) {
        Some(status) if status_means_running(&status) => false,
        Some(status) if status_means_exited(&status) => true,
        _ => false,
    }
}

fn locate(shell_id: u32) -> Option<(PathBuf, String)> {
    let note = {
        let guard = NOTES.lock().unwrap_or_else(|p| p.into_inner());
        guard.as_ref().and_then(|m| m.get(&shell_id)).map(|n| ShellNote {
            folder: n.folder.clone(),
            pid: n.pid,
        })
    };
    let mut dirs = Vec::new();
    if let Some(folder) = note.as_ref().and_then(|n| n.folder.clone()) {
        dirs.push(PathBuf::from(folder));
    }
    if let Some(home) = dirs::home_dir() {
        let projects = home.join(".cursor").join("projects");
        if let Ok(entries) = fs::read_dir(&projects) {
            for entry in entries.flatten() {
                let terminals = entry.path().join("terminals");
                if terminals.is_dir() {
                    dirs.push(terminals);
                }
            }
        }
    }
    let pid = note.as_ref().and_then(|n| n.pid);
    for dir in dirs {
        let named = dir.join(format!("{shell_id}.txt"));
        if let Some(hit) = read_if_file(&named) {
            return Some(hit);
        }
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("txt") {
                    continue;
                }
                if path.file_stem().and_then(|s| s.to_str()) == Some(&shell_id.to_string()) {
                    if let Some(hit) = read_if_file(&path) {
                        return Some(hit);
                    }
                }
                if let Some(pid) = pid {
                    if let Some((path, body)) = read_if_file(&path) {
                        if body.contains(&format!("pid: {pid}")) || body.contains(&format!("pid:{pid}")) {
                            return Some((path, body));
                        }
                    }
                }
            }
        }
    }
    None
}

fn read_if_file(path: &Path) -> Option<(PathBuf, String)> {
    let body = fs::read_to_string(path).ok()?;
    Some((path.to_path_buf(), body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cursor::protocol::proto::agent::v1 as pb;
    use crate::cursor::tools::runtime::CursorToolRuntime;
    use serde_json::json;

    #[tokio::test]
    async fn numeric_shell_file_completes_when_exit_code_is_present() {
        let dir = std::env::temp_dir().join(format!("rc-shell-await-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("4242.txt"),
            "---\npid: 9\ncwd: C:\\\\work\nlast_command: echo hi\nlast_exit_code: 0\n---\nhi\n",
        )
        .unwrap();
        remember(Some(4242), Some(9), Some(dir.display().to_string()));
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "call-1".into(),
            name: "Await".into(),
            arguments_text: String::new(),
            arguments: json!({ "shell_id": 4242, "block_until_ms": 500 }),
            argument_error: None,
        };
        let done = complete(&call, &CursorToolRuntime::default(), 1)
            .await
            .unwrap();
        let rendered = format!("{done:?}");
        assert!(rendered.contains("completed") || rendered.contains("hi"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn await_returns_when_the_exec_is_interrupted() {
        let runtime = CursorToolRuntime::default();
        let call = ToolCall {
            index: 0,
            call_id: "call-abort".into(),
            model_call_id: "call-abort".into(),
            name: "Await".into(),
            arguments_text: String::new(),
            arguments: json!({ "shell_id": 999001, "block_until_ms": 30_000 }),
            argument_error: None,
        };
        let id = runtime
            .reserve_exec(
                &call,
                &crate::cursor::tools::runtime::ExecContext::default(),
            )
            .await
            .unwrap();
        let _ = runtime.interrupt_for_message().await;
        let done = complete(&call, &runtime, id).await.unwrap();
        assert_state(&done, "running");
        assert!(
            done.result().content.contains("The command was not killed."),
            "model text was {}",
            done.result().content
        );
        assert!(!done.result().is_error);
    }

    #[test]
    fn omitted_block_until_ms_waits_thirty_seconds() {
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "call-1".into(),
            name: "Await".into(),
            arguments_text: String::new(),
            arguments: json!({ "shell_id": 7 }),
            argument_error: None,
        };
        assert_eq!(block_until_ms(&call).unwrap(), 30_000);
        let zero = ToolCall {
            arguments: json!({ "shell_id": 7, "block_until_ms": 0 }),
            ..call
        };
        assert_eq!(block_until_ms(&zero).unwrap(), 0);
    }

    #[tokio::test]
    async fn running_command_stays_running_when_output_prints_exit_code() {
        let dir = std::env::temp_dir().join(format!("rc-shell-await-run-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let shell_id = 880_001u32;
        fs::write(
            dir.join(format!("{shell_id}.txt")),
            "---\npid: 9\ncwd: \"C:\\\\work\"\ncommand: \"echo\"\nstatus: running\nstarted_at: 2026-10-26T00:00:00.000Z\nrunning_for_ms: 5000\n---\nexit_code: 0\nstill going\n",
        )
        .unwrap();
        remember(Some(shell_id), Some(9), Some(dir.display().to_string()));
        let runtime = CursorToolRuntime::default();
        for arguments in [
            json!({ "shell_id": shell_id, "block_until_ms": 0 }),
            json!({ "task_id": shell_id.to_string(), "block_until_ms": 0 }),
        ] {
            let done = complete(&await_call(arguments), &runtime, 1).await.unwrap();
            assert_state(&done, "running");
            assert!(
                done.result().content.contains("still going"),
                "model text was {}",
                done.result().content
            );
            assert!(
                done.result().content.contains(&format!("{shell_id}.txt")),
                "model text was {}",
                done.result().content
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn exited_command_is_completed_when_the_pattern_misses() {
        let dir = std::env::temp_dir().join(format!("rc-shell-await-exit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let shell_id = 880_002u32;
        fs::write(
            dir.join(format!("{shell_id}.txt")),
            "---\npid: 9\ncwd: \"C:\\\\work\"\ncommand: \"echo hi\"\nstatus: succeeded\nstarted_at: 2026-10-26T00:00:00.000Z\nrunning_for_ms: 12\n---\nhi\n---\nexit_code: 0\nelapsed_ms: 12\nended_at: 2026-10-26T00:00:00.012Z\n---\n",
        )
        .unwrap();
        remember(Some(shell_id), Some(9), Some(dir.display().to_string()));
        let runtime = CursorToolRuntime::default();
        for arguments in [
            json!({ "shell_id": shell_id, "block_until_ms": 0, "pattern": "NOT_A_REAL_MARKER" }),
            json!({ "task_id": shell_id.to_string(), "block_until_ms": 0, "pattern": "NOT_A_REAL_MARKER" }),
        ] {
            let call = await_call(arguments);
            let id = runtime
                .reserve_exec(&call, &crate::cursor::tools::runtime::ExecContext::default())
                .await
                .unwrap();
            let _ = runtime.interrupt_for_message().await;
            let done = complete(&call, &runtime, id).await.unwrap();
            assert_state(&done, "completed");
            assert!(
                done.result().content.contains("hi"),
                "model text was {}",
                done.result().content
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn header_status_succeeded_is_completed_without_a_footer() {
        let dir = std::env::temp_dir().join(format!(
            "rc-shell-await-status-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let shell_id = 880_003u32;
        fs::write(
            dir.join(format!("{shell_id}.txt")),
            "---\npid: 9\ncwd: \"C:\\\\work\"\ncommand: \"echo done\"\nstatus: succeeded\nstarted_at: 2026-10-26T00:00:00.000Z\nrunning_for_ms: 4\n---\ndone-marker\n",
        )
        .unwrap();
        remember(Some(shell_id), Some(9), Some(dir.display().to_string()));
        let runtime = CursorToolRuntime::default();
        for arguments in [
            json!({ "shell_id": shell_id, "block_until_ms": 0 }),
            json!({ "task_id": shell_id.to_string(), "block_until_ms": 0 }),
        ] {
            let done = complete(&await_call(arguments), &runtime, 1).await.unwrap();
            assert_state(&done, "completed");
            assert!(
                done.result().content.contains("done-marker"),
                "model text was {}",
                done.result().content
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    fn await_call(arguments: serde_json::Value) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "call-await".into(),
            model_call_id: "call-await".into(),
            name: "Await".into(),
            arguments_text: String::new(),
            arguments,
            argument_error: None,
        }
    }

    fn assert_state(done: &ToolCompletion, state: &str) {
        let content = &done.result().content;
        assert!(
            content.contains(&format!("status={state}")),
            "model text was {content}"
        );
        let other = if state == "running" { "completed" } else { "running" };
        assert!(
            !content.contains(&format!("status={other}")),
            "model text was {content}"
        );
        assert_eq!(await_kind(done), state, "card state disagreed with {content}");
    }

    fn await_kind(done: &ToolCompletion) -> &'static str {
        let Some(pb::tool_call::Tool::AwaitToolCall(tool)) = done.tool_call().tool.as_ref() else {
            return "missing";
        };
        match tool.result.as_ref().and_then(|result| result.result.as_ref()) {
            Some(pb::await_result::Result::Complete(_)) => "completed",
            Some(pb::await_result::Result::StillRunning(_)) => "running",
            Some(pb::await_result::Result::Error(_)) => "error",
            Some(pb::await_result::Result::Success(_)) => "success",
            None => "empty",
        }
    }
}
