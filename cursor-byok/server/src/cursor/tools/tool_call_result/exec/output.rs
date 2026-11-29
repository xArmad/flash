//! Parses and persists command execution output.
use crate::{cursor::protocol::proto::agent::v1 as pb, model::ToolCall, Error, Result};

pub(super) fn output(
    message: &pb::exec_client_message::Message,
    call: &ToolCall,
    terminals_folder: Option<&str>,
) -> Result<(String, bool)> {
    use pb::exec_client_message::Message;
    match message {
        Message::ShellResult(value) | Message::MiniSweAgentBashResult(value) => shell(value, call),
        // block_until_ms 0 comes back as this, not ShellResult. The message has
        // no terminals folder; the request context's folder is passed in. None
        // still remembers the shell id so Await can search project terminals.
        Message::BackgroundShellSpawnResult(value) => background_spawn(value, terminals_folder),
        Message::ReadResult(value) | Message::RedactedReadResult(value) => read(value),
        Message::WriteResult(value) => write(value),
        Message::DeleteResult(value) => delete(value),
        Message::GrepResult(value) => grep(value, call),
        Message::DiagnosticsResult(value) => diagnostics(value, call),
        Message::McpResult(value) => mcp(value),
        Message::ReadMcpResourceExecResult(value) => read_mcp(value),
        Message::ListMcpResourcesExecResult(value) => list_mcp_resources(value),
        Message::SubagentResult(value) => task(value, call),
        Message::SubagentAwaitResult(value) => await_subagent(value),
        Message::WriteShellStdinResult(value) => write_shell_stdin(value),
        Message::LsResult(value) => ls(value),
        Message::ConversationSearchResult(value) => conversation_search(value),
        _ => Err(Error::Protocol(
            "unsupported terminal ExecClientMessage".into(),
        )),
    }
}

fn background_spawn(
    value: &pb::BackgroundShellSpawnResult,
    terminals_folder: Option<&str>,
) -> Result<(String, bool)> {
    use pb::background_shell_spawn_result::Result as R;
    match value
        .result
        .as_ref()
        .ok_or_else(|| missing("background shell"))?
    {
        R::Success(success) => {
            let folder = terminals_folder
                .filter(|folder| !folder.is_empty())
                .map(str::to_string);
            super::super::shell_await::remember(Some(success.shell_id), success.pid, folder.clone());
            let path = terminal_path(folder.as_deref(), success.shell_id);
            let pid = success
                .pid
                .map(|pid| pid.to_string())
                .unwrap_or_else(|| "unavailable".into());
            Ok((
                format!(
                    "Started in the background (shell_id {}, pid {pid}). Output streams to {path}. Use Await with shell_id {} to wait for output or exit; do not start it again.",
                    success.shell_id, success.shell_id
                ),
                false,
            ))
        }
        R::Error(error) => Ok((error.error.clone(), true)),
        R::Rejected(rejected) => Ok((rejected.reason.clone(), true)),
        R::PermissionDenied(denied) => Ok((denied.error.clone(), true)),
        R::SandboxUnsupported(unsupported) => Ok((unsupported.reason.clone(), true)),
    }
}

fn terminal_path(folder: Option<&str>, shell_id: u32) -> String {
    let Some(folder) = folder.filter(|folder| !folder.is_empty()) else {
        return "unknown".into();
    };
    let sep = if folder.contains('\\') { '\\' } else { '/' };
    let folder = folder.trim_end_matches(['/', '\\']);
    format!("{folder}{sep}{shell_id}.txt")
}

fn conversation_search(value: &pb::ConversationSearchResult) -> Result<(String, bool)> {
    use pb::conversation_search_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("SearchConversations"))? {
        R::Success(ok) => {
            let lines: Vec<String> = ok
                .hits
                .iter()
                .map(|hit| {
                    format!(
                        "- {} | {} | {}",
                        hit.conversation_id,
                        hit.title,
                        hit.snippet.as_deref().unwrap_or("")
                    )
                })
                .collect();
            let body = if lines.is_empty() {
                "SearchConversations: no hits".into()
            } else {
                lines.join("\n")
            };
            Ok((body, false))
        }
        R::Error(err) => Ok((format!("SearchConversations error: {}", err.error), true)),
    }
}

fn ls(value: &pb::LsResult) -> Result<(String, bool)> {
    use pb::ls_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("ls"))? {
        R::Success(ok) => Ok((format_ls_tree(ok.directory_tree_root.as_ref()), false)),
        R::Error(err) => Ok((format!("ls error {}: {}", err.path, err.error), true)),
        R::Rejected(rej) => Ok((format!("ls rejected {}: {}", rej.path, rej.reason), true)),
        R::Timeout(timeout) => Ok((
            format!(
                "ls timed out\n{}",
                format_ls_tree(timeout.directory_tree_root.as_ref())
            ),
            true,
        )),
    }
}

const LS_MAX_DEPTH: usize = 3;
const LS_MAX_ENTRIES: usize = 500;

fn format_ls_tree(root: Option<&pb::LsDirectoryTreeNode>) -> String {
    let Some(root) = root else {
        return "ls: empty directory tree".into();
    };
    let mut lines = vec![root.abs_path.clone()];
    let mut entries = 0usize;
    let mut truncated = false;
    walk_ls(root, 0, &mut lines, &mut entries, &mut truncated);
    if lines.len() == 1 {
        format!("{} ({} files in subtree)", root.abs_path, root.num_files)
    } else {
        if truncated {
            lines.push(format!(
                "  … stopped after {LS_MAX_ENTRIES} entries (depth {LS_MAX_DEPTH})"
            ));
        }
        lines.join("\n")
    }
}

fn walk_ls(
    node: &pb::LsDirectoryTreeNode,
    depth: usize,
    lines: &mut Vec<String>,
    entries: &mut usize,
    truncated: &mut bool,
) {
    if *truncated || depth >= LS_MAX_DEPTH {
        return;
    }
    let indent = "  ".repeat(depth + 1);
    for file in &node.children_files {
        if *entries >= LS_MAX_ENTRIES {
            *truncated = true;
            return;
        }
        lines.push(format!("{indent}{}", file.name));
        *entries += 1;
    }
    for dir in &node.children_dirs {
        if *entries >= LS_MAX_ENTRIES {
            *truncated = true;
            return;
        }
        let name = dir
            .abs_path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(&dir.abs_path);
        lines.push(format!("{indent}{name}/"));
        *entries += 1;
        walk_ls(dir, depth + 1, lines, entries, truncated);
        if *truncated {
            return;
        }
    }
}

fn write_shell_stdin(value: &pb::WriteShellStdinResult) -> Result<(String, bool)> {
    use pb::write_shell_stdin_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("WriteShellStdin"))? {
        R::Success(ok) => Ok((
            format!(
                "wrote stdin to shell_id={} (file_len_before={})",
                ok.shell_id, ok.terminal_file_length_before_input_written
            ),
            false,
        )),
        R::Error(err) => Ok((format!("WriteShellStdin error: {}", err.error), true)),
    }
}

fn await_subagent(value: &pb::SubagentAwaitResult) -> Result<(String, bool)> {
    use pb::subagent_await_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("await"))? {
        R::Complete(done) => Ok((
            format!(
                "await complete agent_id={} tools={} {}",
                done.agent_id,
                done.tool_call_count,
                done.final_message.as_deref().unwrap_or("")
            ),
            false,
        )),
        R::StillRunning(running) => Ok((
            format!(
                "await still_running agent_id={} transcript={}",
                running.agent_id,
                running.transcript_path.as_deref().unwrap_or("")
            ),
            false,
        )),
        R::NotFound(missing_agent) => Ok((
            format!(
                "await not_found agent_id={}. Numeric shell ids are read from terminal files before this path; this id was not a shell file.",
                missing_agent.agent_id
            ),
            true,
        )),
        R::Error(error) => Ok((
            format!(
                "await error agent_id={}: {}",
                error.agent_id.as_deref().unwrap_or(""),
                error.error
            ),
            true,
        )),
    }
}

fn shell(value: &pb::ShellResult, call: &ToolCall) -> Result<(String, bool)> {
    use pb::shell_result::Result as R;
    let output = match value.result.as_ref().ok_or_else(|| missing("shell"))? {
        R::Success(success) if shell_still_running(value, success, call) => {
            super::super::shell_await::remember(
                success.shell_id,
                success.pid.or(value.pid),
                value.terminals_folder.clone(),
            );
            return Ok((background_notice(value, success), false));
        }
        R::Success(success) => {
            // Harness persistent PowerShell appends `[exit code: N]` only when
            // the command failed. A zero code is the default for an unset
            // field, so a clean command stays a success with no marker.
            // An empty finish names the exit code so a hang is not this sentence.
            let mut text = shell_text(
                &success.stdout,
                &success.stderr,
                success.interleaved_output.as_deref(),
                success.output_head.as_deref(),
                success.output_tail.as_deref(),
                success.elided_chars,
                success.output_location.as_ref(),
                success.exit_code,
            );
            let failed = success.exit_code != 0 || !success.signal.is_empty();
            if !success.signal.is_empty() {
                text.push_str(&format!("\n[shell killed by signal: {}]", success.signal));
            } else if success.exit_code != 0 {
                text.push_str(&format!("\n[exit code: {}]", success.exit_code));
            }
            return Ok((text, failed));
        }
        // Cursor sends ShellFailure when the script is unhappy, including a
        // program that printed its normal banner and exited 0. The old arm
        // dropped exit_code and always told the model the command failed.
        R::Failure(failure) => {
            let mut text = shell_text(
                &failure.stdout,
                &failure.stderr,
                failure.interleaved_output.as_deref(),
                failure.output_head.as_deref(),
                failure.output_tail.as_deref(),
                failure.elided_chars,
                failure.output_location.as_ref(),
                failure.exit_code,
            );
            let failed = failure.aborted || failure.exit_code != 0 || !failure.signal.is_empty();
            if failure.aborted {
                text.push_str("\n[shell aborted]");
            }
            if !failure.signal.is_empty() {
                text.push_str(&format!("\n[shell killed by signal: {}]", failure.signal));
            } else if failure.exit_code != 0 {
                text.push_str(&format!("\n[exit code: {}]", failure.exit_code));
            }
            return Ok((text, failed));
        }
        R::Timeout(timeout) => format!(
            "shell timed out after {}ms in {}",
            timeout.timeout_ms, timeout.working_directory
        ),
        R::Rejected(rejected) => rejected.reason.clone(),
        R::SpawnError(error) => error.error.clone(),
        R::PermissionDenied(denied) => denied.error.clone(),
    };
    Ok((output, true))
}

/// Cursor can elide a large result instead of sending stdout/stderr: the head,
/// the tail, and the number of omitted characters, or a file the whole output
/// was written to (the Shell exec asks for that above 40 KB). A result with
/// only those fields is not an empty command. Calling it
/// "shell completed without output" told the model a command printed nothing
/// while its output sat in the terminal file.
fn shell_text(
    stdout: &str,
    stderr: &str,
    interleaved: Option<&str>,
    head: Option<&str>,
    tail: Option<&str>,
    elided_chars: Option<u32>,
    location: Option<&pb::OutputLocation>,
    exit_code: i32,
) -> String {
    let location = location.filter(|location| !location.file_path.trim().is_empty());
    let mut text = if !stdout.is_empty() || !stderr.is_empty() {
        streams(stdout, stderr)
    } else if let Some(interleaved) = interleaved.filter(|value| !value.is_empty()) {
        interleaved.to_string()
    } else if let Some(captured) = head_and_tail(head, tail, elided_chars) {
        captured
    } else if let Some(location) = location {
        file_output_notice(location)
    } else {
        format!("shell completed without output (exit code {exit_code})")
    };
    if let Some(location) = location {
        let notice = file_output_notice(location);
        if !text.contains(&notice) {
            text.push('\n');
            text.push_str(&notice);
        }
    }
    text
}

fn head_and_tail(head: Option<&str>, tail: Option<&str>, elided_chars: Option<u32>) -> Option<String> {
    let head = head.unwrap_or("");
    let tail = tail.unwrap_or("");
    if head.is_empty() && tail.is_empty() {
        return None;
    }
    let elided = elided_chars.unwrap_or(0);
    Some(if elided > 0 {
        format!("{head}\n\n[elided: {elided} chars]\n\n{tail}")
    } else {
        format!("{head}{tail}")
    })
}

fn file_output_notice(location: &pb::OutputLocation) -> String {
    format!(
        "Shell output was written to {} ({} lines, {} bytes). Read that file to see it.",
        location.file_path, location.line_count, location.size_bytes
    )
}

/// A shell that Cursor backgrounded, or that sat until block_until_ms with no
/// output and no real exit. shell_id, ms_to_wait, and background_reason are
/// set on the background success. A clean empty exit has none of them and a
/// short execution time.
fn shell_still_running(value: &pb::ShellResult, success: &pb::ShellSuccess, call: &ToolCall) -> bool {
    if value.is_background == Some(true) || success.ms_to_wait.is_some() || success.shell_id.is_some() {
        return true;
    }
    if let Some(reason) = success.background_reason {
        if reason != pb::ShellBackgroundReason::Unspecified as i32 {
            return true;
        }
    }
    let Some(limit) = call
        .arguments
        .get("block_until_ms")
        .and_then(serde_json::Value::as_i64)
    else {
        return false;
    };
    if limit <= 0 {
        return false;
    }
    let elapsed = i64::from(
        success
            .local_execution_time_ms
            .filter(|ms| *ms > 0)
            .unwrap_or(success.execution_time),
    );
    if elapsed <= 0 {
        return false;
    }
    // Elided output and a file pointer are output. A command that finished
    // and wrote its result to a terminal file must not be called still running
    // just because stdout/stderr are empty.
    let output_empty = success.stdout.is_empty()
        && success.stderr.is_empty()
        && success
            .interleaved_output
            .as_ref()
            .map(|text| text.is_empty())
            .unwrap_or(true)
        && success.output_head.as_deref().is_none_or(str::is_empty)
        && success.output_tail.as_deref().is_none_or(str::is_empty)
        && success
            .output_location
            .as_ref()
            .is_none_or(|location| location.file_path.trim().is_empty());
    output_empty && success.exit_code == 0 && success.signal.is_empty() && elapsed + 2_000 >= limit
}

fn background_notice(value: &pb::ShellResult, success: &pb::ShellSuccess) -> String {
    let ms = success
        .ms_to_wait
        .or(success.local_execution_time_ms)
        .unwrap_or(success.execution_time)
        .max(0);
    let seconds = ms / 1000;
    let shell_id = success
        .shell_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| "unavailable".into());
    let path = terminal_file(value, success);
    let mut text = format!(
        "Command is still running in the background after {seconds}s (shell_id {shell_id}, output so far in {path}). Use Await with shell_id {shell_id} and block_until_ms 60000-240000 to wait, or kill it."
    );
    let partial = if success.stdout.is_empty() && success.stderr.is_empty() {
        success
            .interleaved_output
            .clone()
            .filter(|value| !value.is_empty())
            .or_else(|| {
                head_and_tail(
                    success.output_head.as_deref(),
                    success.output_tail.as_deref(),
                    success.elided_chars,
                )
            })
            .unwrap_or_default()
    } else {
        streams(&success.stdout, &success.stderr)
    };
    let partial = partial.trim();
    if !partial.is_empty() && partial != "shell completed without output" {
        text.push('\n');
        text.push_str(partial);
    }
    text
}

fn terminal_file(value: &pb::ShellResult, success: &pb::ShellSuccess) -> String {
    if let Some(path) = success
        .output_location
        .as_ref()
        .map(|location| location.file_path.as_str())
        .filter(|path| !path.is_empty())
    {
        return path.to_string();
    }
    if let (Some(folder), Some(id)) = (
        value.terminals_folder.as_deref().filter(|folder| !folder.is_empty()),
        success.shell_id,
    ) {
        let sep = if folder.contains('\\') { '\\' } else { '/' };
        let folder = folder.trim_end_matches(['/', '\\']);
        return format!("{folder}{sep}{id}.txt");
    }
    "unknown".into()
}

fn streams(stdout: &str, stderr: &str) -> String {
    match (stdout.is_empty(), stderr.is_empty()) {
        (false, false) => format!("{stdout}\n\n<stderr>\n{stderr}\n</stderr>"),
        (false, true) => stdout.into(),
        (true, false) => stderr.into(),
        (true, true) => "shell completed without output".into(),
    }
}

fn read(value: &pb::ReadResult) -> Result<(String, bool)> {
    use pb::{read_result::Result as R, read_success::Output};
    match value.result.as_ref().ok_or_else(|| missing("read"))? {
        R::Success(success) => Ok((
            match success.output.as_ref() {
                Some(Output::Content(text)) => text.clone(),
                Some(Output::Data(bytes)) => format!("read binary bytes={}", bytes.len()),
                None => format!("read success path={}", success.path),
            },
            false,
        )),
        R::Error(error) => Ok((error.error.clone(), true)),
        R::Rejected(rejected) => Ok((rejected.reason.clone(), true)),
        R::FileNotFound(value) => Ok((format!("file not found: {}", value.path), true)),
        R::PermissionDenied(value) => Ok((format!("permission denied: {}", value.path), true)),
        R::InvalidFile(value) => Ok((value.reason.clone(), true)),
    }
}

fn write(value: &pb::WriteResult) -> Result<(String, bool)> {
    use pb::write_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("write"))? {
        R::Success(success) => Ok((
            success.file_content_after_write.clone().unwrap_or_else(|| {
                format!(
                    "write success path={} lines={}",
                    success.path, success.lines_created
                )
            }),
            false,
        )),
        R::PermissionDenied(value) => Ok((value.error.clone(), true)),
        R::NoSpace(value) => Ok((format!("no space left: {}", value.path), true)),
        R::Error(value) => Ok((value.error.clone(), true)),
        R::Rejected(value) => Ok((value.reason.clone(), true)),
    }
}

fn delete(value: &pb::DeleteResult) -> Result<(String, bool)> {
    use pb::delete_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("delete"))? {
        R::Success(value) => Ok((format!("delete success path={}", value.path), false)),
        R::FileNotFound(value) => Ok((format!("file not found: {}", value.path), true)),
        R::NotFile(value) => Ok((format!("not file: {}", value.path), true)),
        R::PermissionDenied(value) => Ok((value.client_visible_error.clone(), true)),
        R::FileBusy(value) => Ok((format!("file busy: {}", value.path), true)),
        R::Rejected(value) => Ok((value.reason.clone(), true)),
        R::Error(value) => Ok((value.error.clone(), true)),
    }
}

fn grep(value: &pb::GrepResult, call: &ToolCall) -> Result<(String, bool)> {
    use pb::grep_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("grep"))? {
        R::Success(value) => Ok((grep_success(value, call), false)),
        R::Error(value) => Ok((value.error.clone(), true)),
    }
}

fn grep_success(value: &pb::GrepSuccess, call: &ToolCall) -> String {
    let mut lines = Vec::new();
    if let Some(result) = &value.active_editor_result {
        grep_union(result, &mut lines);
    }
    let mut workspaces = value.workspace_results.iter().collect::<Vec<_>>();
    workspaces.sort_unstable_by_key(|(name, _)| *name);
    for (_, result) in workspaces {
        grep_union(result, &mut lines);
    }
    let glob = call.name.eq_ignore_ascii_case("glob");
    if lines.is_empty() {
        if glob {
            let (pattern, path) = super::render::glob_query(call);
            format!("No matches found for glob `{pattern}` in {path}")
        } else {
            format!(
                "No matches found for pattern `{}` in {}",
                value.pattern, value.path
            )
        }
    } else if glob {
        let (pattern, path) = super::render::glob_query(call);
        let mut out = vec![format!("Glob `{pattern}` in {path}")];
        out.extend(lines);
        out.join("\n")
    } else {
        lines.join("\n")
    }
}

fn grep_union(value: &pb::GrepUnionResult, lines: &mut Vec<String>) {
    use pb::grep_union_result::Result as R;
    match value.result.as_ref() {
        Some(R::Files(value)) => {
            lines.extend(value.files.iter().cloned());
            grep_truncation(
                value.client_truncated,
                value.ripgrep_truncated,
                value.total_files,
                "files",
                lines,
            );
        }
        Some(R::Count(value)) => {
            lines.extend(
                value
                    .counts
                    .iter()
                    .map(|count| format!("{}:{}", count.file, count.count)),
            );
            grep_truncation(
                value.client_truncated,
                value.ripgrep_truncated,
                value.total_matches,
                "matches",
                lines,
            );
        }
        Some(R::Content(value)) => {
            for file in &value.matches {
                lines.extend(file.matches.iter().map(|matched| {
                    let separator = if matched.is_context_line { '-' } else { ':' };
                    let truncated = if matched.content_truncated {
                        " [line truncated]"
                    } else {
                        ""
                    };
                    format!(
                        "{}{separator}{}{separator}{}{truncated}",
                        file.file, matched.line_number, matched.content
                    )
                }));
            }
            grep_truncation(
                value.client_truncated,
                value.ripgrep_truncated,
                value.total_matched_lines,
                "matched lines",
                lines,
            );
        }
        None => {}
    }
}

fn grep_truncation(
    client_truncated: bool,
    ripgrep_truncated: bool,
    total: i32,
    unit: &str,
    lines: &mut Vec<String>,
) {
    if client_truncated || ripgrep_truncated {
        lines.push(format!("[Results truncated; {total} total {unit}]"));
    }
}

fn diagnostics(value: &pb::DiagnosticsResult, call: &ToolCall) -> Result<(String, bool)> {
    use pb::diagnostics_result::Result as R;
    match value
        .result
        .as_ref()
        .ok_or_else(|| missing("diagnostics"))?
    {
        R::Success(value) => Ok((diagnostics_success(value, call), false)),
        R::Error(value) => Ok((value.error.clone(), true)),
        R::Rejected(value) => Ok((value.reason.clone(), true)),
        R::FileNotFound(value) => Ok((format!("file not found: {}", value.path), true)),
        R::PermissionDenied(value) => Ok((format!("permission denied: {}", value.path), true)),
    }
}

/// `codec::request` encodes only `paths[0]` into the `DiagnosticsArgs` exec, and
/// `DiagnosticsSuccess` carries a single `path`, so a multi-path ReadLints call
/// only ever inspects the first entry. Name the rest instead of letting a clean
/// result for one file read as a clean bill of health for all of them.
fn unchecked_lint_paths(call: &ToolCall) -> Vec<&str> {
    call.arguments
        .get("paths")
        .and_then(serde_json::Value::as_array)
        .map(|paths| {
            paths
                .iter()
                .skip(1)
                .filter_map(serde_json::Value::as_str)
                .filter(|path| !path.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn diagnostics_success(value: &pb::DiagnosticsSuccess, call: &ToolCall) -> String {
    let unchecked = unchecked_lint_paths(call);
    let notice = (!unchecked.is_empty()).then(|| {
        format!(
            "[Only {} was checked; ReadLints reads one path per call. Not checked: {}]",
            value.path,
            unchecked.join(", ")
        )
    });
    if value.diagnostics.is_empty() {
        let clean = format!("No diagnostics found in {}", value.path);
        return match notice {
            Some(notice) => format!("{clean}\n{notice}"),
            None => clean,
        };
    }
    let mut lines = value
        .diagnostics
        .iter()
        .map(|diagnostic| {
            let location = diagnostic_location(&value.path, diagnostic.range.as_ref());
            let mut labels = vec![diagnostic_severity(diagnostic.severity)];
            if !diagnostic.source.is_empty() {
                labels.push(diagnostic.source.as_str());
            }
            if !diagnostic.code.is_empty() {
                labels.push(diagnostic.code.as_str());
            }
            if diagnostic.is_stale {
                labels.push("stale");
            }
            format!(
                "{}: [{}] {}",
                location,
                labels.join(" "),
                diagnostic.message
            )
        })
        .collect::<Vec<_>>();
    if value.total_diagnostics != value.diagnostics.len() as i32 {
        lines.push(format!(
            "[Reported {} diagnostics; received {} details]",
            value.total_diagnostics,
            value.diagnostics.len()
        ));
    }
    lines.extend(notice);
    lines.join("\n")
}

fn diagnostic_location(path: &str, range: Option<&pb::Range>) -> String {
    let Some(range) = range else {
        return path.into();
    };
    let Some(start) = &range.start else {
        return path.into();
    };
    let mut location = format!(
        "{}:{}:{}",
        path,
        start.line.saturating_add(1),
        start.column.saturating_add(1)
    );
    if let Some(end) = &range.end {
        location.push_str(&format!(
            "-{}:{}",
            end.line.saturating_add(1),
            end.column.saturating_add(1)
        ));
    }
    location
}

fn diagnostic_severity(value: i32) -> &'static str {
    match pb::DiagnosticSeverity::try_from(value) {
        Ok(pb::DiagnosticSeverity::Error) => "error",
        Ok(pb::DiagnosticSeverity::Warning) => "warning",
        Ok(pb::DiagnosticSeverity::Information) => "information",
        Ok(pb::DiagnosticSeverity::Hint) => "hint",
        Ok(pb::DiagnosticSeverity::Unspecified) | Err(_) => "diagnostic",
    }
}

fn mcp(value: &pb::McpResult) -> Result<(String, bool)> {
    use pb::mcp_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("mcp"))? {
        R::Success(value) => Ok((mcp_content(value)?, value.is_error)),
        R::Error(value) => Ok((value.error.clone(), true)),
        R::Rejected(value) => Ok((value.reason.clone(), true)),
        R::PermissionDenied(value) => Ok((value.error.clone(), true)),
        R::ToolNotFound(value) => Ok((format!("MCP tool not found: {}", value.name), true)),
        R::ServerNotFound(value) => Ok((format!("MCP server not found: {}", value.name), true)),
        R::Approved(_) => Err(Error::Protocol("MCP approval is not terminal".into())),
    }
}

fn mcp_content(success: &pb::McpSuccess) -> Result<String> {
    let mut content = Vec::new();
    for item in &success.content {
        match item.content.as_ref() {
            Some(pb::mcp_tool_result_content_item::Content::Text(text)) => {
                if !text.text.is_empty() {
                    content.push(text.text.clone());
                }
                if let Some(location) = &text.output_location {
                    content.push(format!(
                        "MCP output file: {} ({} bytes, {} lines)",
                        location.file_path, location.size_bytes, location.line_count
                    ));
                }
            }
            Some(pb::mcp_tool_result_content_item::Content::Image(image)) => content.push(format!(
                "MCP image: {} ({} bytes)",
                image.mime_type,
                image.data.len()
            )),
            None => {}
        }
    }
    if let Some(structured) = &success.structured_content {
        let value = serde_json::Value::Object(
            structured
                .fields
                .iter()
                .map(|(key, value)| (key.clone(), super::super::prost_json(value)))
                .collect(),
        );
        content.push(serde_json::to_string_pretty(&value)?);
    }
    Ok(if content.is_empty() {
        "MCP tool completed without content".into()
    } else {
        content.join("\n\n")
    })
}

fn read_mcp(value: &pb::ReadMcpResourceExecResult) -> Result<(String, bool)> {
    use pb::read_mcp_resource_exec_result::Result as R;
    match value
        .result
        .as_ref()
        .ok_or_else(|| missing("read MCP resource"))?
    {
        R::Success(value) => Ok((
            match value.content.as_ref() {
                Some(pb::read_mcp_resource_success::Content::Text(text)) => text.clone(),
                Some(pb::read_mcp_resource_success::Content::Blob(blob)) => {
                    format!("read MCP resource blob={}", blob.len())
                }
                None => format!("read MCP resource uri={}", value.uri),
            },
            false,
        )),
        R::Error(value) => Ok((value.error.clone(), true)),
        R::Rejected(value) => Ok((value.reason.clone(), true)),
        R::NotFound(value) => Ok((format!("MCP resource not found: {}", value.uri), true)),
    }
}

fn list_mcp_resources(value: &pb::ListMcpResourcesExecResult) -> Result<(String, bool)> {
    use pb::list_mcp_resources_exec_result::Result as R;
    match value
        .result
        .as_ref()
        .ok_or_else(|| missing("list MCP resources"))?
    {
        R::Success(success) if success.resources.is_empty() => Ok(("No MCP resources.".into(), false)),
        R::Success(success) => {
            let lines = success.resources.iter().map(|resource| {
                let name = resource.name.as_deref().filter(|name| !name.is_empty()).unwrap_or(resource.uri.as_str());
                format!("{name} server={} uri={}", resource.server, resource.uri)
            });
            Ok((lines.collect::<Vec<_>>().join("\n"), false))
        }
        R::Error(error) => Ok((error.error.clone(), true)),
        R::Rejected(rejected) => Ok((rejected.reason.clone(), true)),
    }
}

fn task(value: &pb::SubagentResult, call: &ToolCall) -> Result<(String, bool)> {
    use pb::subagent_result::Result as R;
    match value.result.as_ref().ok_or_else(|| missing("subagent"))? {
        R::Success(value) if creates_subagent(call) => {
            let name = call
                .arguments
                .get("description")
                .and_then(serde_json::Value::as_str)
                .filter(|name| !name.is_empty())
                .ok_or_else(|| Error::Protocol("Task call is missing description".into()))?;
            if value.agent_id.is_empty() {
                return Err(Error::Protocol("Task result is missing agent_id".into()));
            }
            let identity = format!("Subagent name: {name}\nSubagent ID: {}", value.agent_id);
            let content = value
                .final_message
                .as_deref()
                .filter(|message| !message.is_empty())
                .map_or(identity.clone(), |message| {
                    format!("{identity}\n\n{message}")
                });
            Ok((content, false))
        }
        R::Success(value) => Ok((value.final_message.clone().unwrap_or_default(), false)),
        R::Error(value) => Ok((value.error.clone(), true)),
    }
}

fn creates_subagent(call: &ToolCall) -> bool {
    matches!(
        call.arguments
            .get("resume")
            .and_then(serde_json::Value::as_str),
        None | Some("self")
    )
}

fn missing(name: &str) -> Error {
    Error::Protocol(format!("{name} returned no result"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read_lints(paths: serde_json::Value) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "lints".into(),
            model_call_id: "model:0".into(),
            name: "ReadLints".into(),
            arguments_text: String::new(),
            arguments: json!({ "paths": paths }),
            argument_error: None,
        }
    }

    fn clean_result(path: &str) -> pb::exec_client_message::Message {
        pb::exec_client_message::Message::DiagnosticsResult(pb::DiagnosticsResult {
            result: Some(pb::diagnostics_result::Result::Success(
                pb::DiagnosticsSuccess {
                    path: path.into(),
                    diagnostics: Vec::new(),
                    total_diagnostics: 0,
                },
            )),
        })
    }

    /// The codec encodes only `paths[0]` into the DiagnosticsArgs exec, so a
    /// clean result for that one path must not read as "these files are all
    /// clean" for the paths that were never looked at.
    #[test]
    fn read_lints_names_the_paths_it_did_not_check() {
        let call = read_lints(json!(["a.ts", "b.ts", "c.ts"]));
        let (content, is_error) = output(&clean_result("a.ts"), &call, None).unwrap();
        assert!(!is_error);
        assert!(content.contains("a.ts"));
        assert!(
            content.contains("b.ts") && content.contains("c.ts"),
            "unchecked paths must be reported, got: {content}"
        );
    }

    /// The overwhelmingly common single-path call must be byte-for-byte
    /// unchanged.
    #[test]
    fn read_lints_single_path_result_is_unchanged() {
        let call = read_lints(json!(["a.ts"]));
        let (content, _) = output(&clean_result("a.ts"), &call, None).unwrap();
        assert_eq!(content, "No diagnostics found in a.ts");
    }

    /// The notice belongs on a result that did report diagnostics too: those
    /// diagnostics are still only a.ts's.
    #[test]
    fn read_lints_reports_unchecked_paths_alongside_diagnostics() {
        let call = read_lints(json!(["a.ts", "b.ts"]));
        let message = pb::exec_client_message::Message::DiagnosticsResult(pb::DiagnosticsResult {
            result: Some(pb::diagnostics_result::Result::Success(
                pb::DiagnosticsSuccess {
                    path: "a.ts".into(),
                    diagnostics: vec![pb::Diagnostic {
                        message: "unused import".into(),
                        severity: pb::DiagnosticSeverity::Warning as i32,
                        ..Default::default()
                    }],
                    total_diagnostics: 1,
                },
            )),
        });
        let (content, _) = output(&message, &call, None).unwrap();
        assert!(content.contains("unused import"));
        assert!(
            content.contains("Not checked: b.ts"),
            "unchecked paths must be reported, got: {content}"
        );
    }

    fn shell_message(exit_code: i32, stdout: &str, interleaved: Option<&str>) -> pb::exec_client_message::Message {
        pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                exit_code,
                stdout: stdout.into(),
                interleaved_output: interleaved.map(str::to_owned),
                ..Default::default()
            })),
            ..Default::default()
        })
    }

    /// A nonzero ShellSuccess used to look like a clean command. The harness
    /// puts `[exit code: N]` on that result so the model stops and looks.
    #[test]
    fn shell_nonzero_exit_is_visible() {
        let call = read_lints(json!([]));
        let (content, is_error) = output(&shell_message(2, "nope", None), &call, None).unwrap();
        assert!(is_error);
        assert!(content.contains("nope"));
        assert!(content.contains("[exit code: 2]"));
    }

    #[test]
    fn shell_zero_exit_has_no_marker() {
        let call = read_lints(json!([]));
        let (content, is_error) = output(&shell_message(0, "ok", None), &call, None).unwrap();
        assert!(!is_error);
        assert_eq!(content, "ok");
    }

    fn shell_failure(exit_code: i32, stderr: &str, aborted: bool) -> pb::exec_client_message::Message {
        pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Failure(pb::ShellFailure {
                exit_code,
                stderr: stderr.into(),
                aborted,
                ..Default::default()
            })),
            ..Default::default()
        })
    }

    /// A ShellFailure with exit 0 is the program's own output. ffmpeg -version
    /// was stored this way and the model was told the command failed.
    #[test]
    fn shell_failure_exit_zero_is_success() {
        let call = read_lints(json!([]));
        let (content, is_error) = output(
            &shell_failure(0, "ffmpeg version 8.1", false),
            &call,
            None,
        )
        .unwrap();
        assert!(!is_error, "{content}");
        assert_eq!(content, "ffmpeg version 8.1");
    }

    #[test]
    fn shell_failure_nonzero_names_the_exit_code() {
        let call = read_lints(json!([]));
        let (content, is_error) = output(&shell_failure(1, "nope", false), &call, None).unwrap();
        assert!(is_error);
        assert!(content.contains("[exit code: 1]"), "{content}");
    }

    #[test]
    fn shell_failure_aborted_stays_an_error() {
        let call = read_lints(json!([]));
        let (content, is_error) = output(&shell_failure(0, "partial", true), &call, None).unwrap();
        assert!(is_error);
        assert!(content.contains("[shell aborted]"), "{content}");
    }

    /// Some client results put the text only in interleaved_output.
    #[test]
    fn shell_uses_interleaved_output_when_stdout_is_empty() {
        let call = read_lints(json!([]));
        let (content, is_error) = output(&shell_message(0, "", Some("from-interleaved")), &call, None).unwrap();
        assert!(!is_error);
        assert_eq!(content, "from-interleaved");
    }

    fn shell_call(block_until_ms: i64) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "sh".into(),
            model_call_id: "sh".into(),
            name: "Shell".into(),
            arguments_text: String::new(),
            arguments: json!({ "command": "node scripts/media-check.mjs", "block_until_ms": block_until_ms }),
            argument_error: None,
        }
    }

    /// A backgrounded shell must not look like a finished empty command.
    #[test]
    fn shell_background_names_the_shell_and_partial_output() {
        let call = shell_call(240_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            is_background: Some(true),
            terminals_folder: Some("C:\\Users\\armad\\.cursor\\projects\\Gymrat\\terminals".into()),
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                shell_id: Some(7),
                ms_to_wait: Some(240_000),
                stdout: "partial".into(),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error);
        assert!(content.starts_with(
            "Command is still running in the background after 240s (shell_id 7, output so far in C:\\Users\\armad\\.cursor\\projects\\Gymrat\\terminals\\7.txt). Use Await with shell_id 7 and block_until_ms 60000-240000 to wait, or kill it."
        ));
        assert!(content.contains("partial"));
        assert!(!content.contains("shell completed without output"));
    }

    /// shell_id without is_background is still a live shell. Cursor sets the id
    /// on the background success and leaves it off a real exit.
    #[test]
    fn shell_id_without_is_background_is_still_running() {
        let call = shell_call(30_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                shell_id: Some(3),
                ms_to_wait: Some(30_000),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error);
        assert!(content.contains("shell_id 3"));
        assert!(content.contains("after 30s"));
    }

    /// Waiting out block_until_ms and getting an empty exit 0 is the hung case
    /// (media-check returned the old phrase after 240s while the process lived).
    #[test]
    fn shell_that_sat_until_block_until_ms_is_still_running() {
        let call = shell_call(240_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                exit_code: 0,
                local_execution_time_ms: Some(240_100),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error, "{content}");
        assert!(content.contains("still running in the background"));
        assert!(content.contains("shell_id unavailable"));
    }

    #[test]
    fn shell_empty_exit_names_the_exit_code() {
        let call = shell_call(30_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                exit_code: 0,
                local_execution_time_ms: Some(40),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error);
        assert_eq!(content, "shell completed without output (exit code 0)");
    }

    /// Cursor's elided form: stdout/stderr empty, only head, tail, and the
    /// omitted character count. This used to read as "without output".
    #[test]
    fn shell_success_keeps_the_elided_head_and_tail() {
        let call = shell_call(30_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                exit_code: 0,
                output_head: Some("first lines\n".into()),
                output_tail: Some("last lines\n".into()),
                elided_chars: Some(9_000),
                local_execution_time_ms: Some(40),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error, "{content}");
        assert!(content.contains("first lines"), "{content}");
        assert!(content.contains("last lines"), "{content}");
        assert!(content.contains("elided: 9000"), "{content}");
        assert!(!content.contains("without output"), "{content}");
    }

    /// The Shell exec asks Cursor to write output above 40 KB to a terminal
    /// file. The model has to be told where it went.
    #[test]
    fn shell_success_with_file_output_names_the_terminal_file() {
        let call = shell_call(30_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                exit_code: 0,
                output_location: Some(pb::OutputLocation {
                    file_path: r"C:\term\12.txt".into(),
                    size_bytes: 120_000,
                    line_count: 4_000,
                }),
                local_execution_time_ms: Some(40),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error, "{content}");
        assert!(content.contains(r"C:\term\12.txt"), "{content}");
        assert!(content.contains("4000 lines"), "{content}");
        assert!(!content.contains("without output"), "{content}");
    }

    /// A finished command whose output went to a file is not "still running"
    /// just because it took the whole block_until_ms.
    #[test]
    fn shell_that_sat_until_block_until_ms_with_file_output_is_not_still_running() {
        let call = shell_call(240_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Success(pb::ShellSuccess {
                exit_code: 0,
                output_location: Some(pb::OutputLocation {
                    file_path: r"C:\term\13.txt".into(),
                    size_bytes: 10,
                    line_count: 1,
                }),
                local_execution_time_ms: Some(240_100),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error, "{content}");
        assert!(!content.contains("still running"), "{content}");
        assert!(content.contains(r"C:\term\13.txt"), "{content}");
    }

    #[test]
    fn shell_failure_keeps_the_elided_head_and_tail() {
        let call = shell_call(30_000);
        let message = pb::exec_client_message::Message::ShellResult(pb::ShellResult {
            result: Some(pb::shell_result::Result::Failure(pb::ShellFailure {
                exit_code: 1,
                output_head: Some("start\n".into()),
                output_tail: Some("end\n".into()),
                elided_chars: Some(500),
                local_execution_time_ms: Some(40),
                ..Default::default()
            })),
            ..Default::default()
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(is_error, "{content}");
        assert!(content.contains("start"), "{content}");
        assert!(content.contains("end"), "{content}");
        assert!(content.contains("[exit code: 1]"), "{content}");
    }

    #[test]
    fn glob_no_match_names_the_pattern_and_directory() {
        let call = ToolCall {
            index: 0,
            call_id: "g".into(),
            model_call_id: "g".into(),
            name: "Glob".into(),
            arguments_text: String::new(),
            arguments: json!({"glob_pattern": "**/*.rs", "target_directory": "server/src"}),
            argument_error: None,
        };
        let success = pb::GrepSuccess::default();
        let text = grep_success(&success, &call);
        assert_eq!(text, "No matches found for glob `**/*.rs` in server/src");
        let card = super::super::render::glob(
            &pb::GrepResult {
                result: Some(pb::grep_result::Result::Success(success)),
            },
            &call,
        )
        .unwrap();
        let Some(pb::glob_tool_result::Result::Success(card)) = card.result else {
            panic!("expected glob success");
        };
        assert_eq!(card.pattern, "**/*.rs");
        assert_eq!(card.path, "server/src");
    }

    #[test]
    fn ls_text_shows_nested_directories() {
        let nested = pb::LsDirectoryTreeNode {
            abs_path: "root/src/tools".into(),
            children_files: vec![pb::ls_directory_tree_node::File {
                name: "mod.rs".into(),
                terminal_metadata: None,
            }],
            ..Default::default()
        };
        let child = pb::LsDirectoryTreeNode {
            abs_path: "root/src".into(),
            children_dirs: vec![nested],
            children_files: vec![pb::ls_directory_tree_node::File {
                name: "lib.rs".into(),
                terminal_metadata: None,
            }],
            ..Default::default()
        };
        let root = pb::LsDirectoryTreeNode {
            abs_path: "root".into(),
            children_dirs: vec![child],
            ..Default::default()
        };
        let text = format_ls_tree(Some(&root));
        assert!(text.contains("src/"), "{text}");
        assert!(text.contains("tools/"), "{text}");
        assert!(text.contains("mod.rs"), "{text}");
        assert!(text.contains("lib.rs"), "{text}");
    }

    /// The card strips a leading ./ or .\. The text the model reads keeps it.
    #[test]
    fn grep_model_text_keeps_a_leading_dot_slash() {
        let call = ToolCall {
            index: 0,
            call_id: "grep".into(),
            model_call_id: "grep".into(),
            name: "Grep".into(),
            arguments_text: String::new(),
            arguments: json!({"pattern": "hi"}),
            argument_error: None,
        };
        let mut workspace_results = std::collections::HashMap::new();
        workspace_results.insert(
            "ws".into(),
            pb::GrepUnionResult {
                result: Some(pb::grep_union_result::Result::Content(
                    pb::GrepContentResult {
                        matches: vec![pb::GrepFileMatch {
                            file: r".\src\greet.mjs".into(),
                            matches: vec![pb::GrepContentMatch {
                                line_number: 3,
                                content: "hi".into(),
                                ..Default::default()
                            }],
                        }],
                        ..Default::default()
                    },
                )),
            },
        );
        let message = pb::exec_client_message::Message::GrepResult(pb::GrepResult {
            result: Some(pb::grep_result::Result::Success(pb::GrepSuccess {
                pattern: "hi".into(),
                path: ".".into(),
                workspace_results,
                ..Default::default()
            })),
        });
        let (content, is_error) = output(&message, &call, None).unwrap();
        assert!(!is_error);
        assert!(content.contains(r".\src\greet.mjs"), "{content}");
    }
}
