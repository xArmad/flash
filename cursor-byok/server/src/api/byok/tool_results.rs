//! Native port of the bridge's model-facing tool-result shaping.
//!
//! Pi currently wraps a Cursor Read result in the same `<path>`/`<content>`
//! envelope as the DeepSeek harness and gives Shell results a banner-free,
//! tail-preserving shape. The context pipeline then applies a deterministic
//! per-result cap. This module applies the same rules to the raw native
//! request body before it is recorded and sent upstream, so a future removal
//! of Pi does not also remove the tool contract the model was tuned against.
//!
//! The transforms are pure functions of one result (and its tool call's
//! arguments). They never depend on message age or on another result, which
//! keeps the provider cache prefix stable across turns. Images and tool errors
//! are left alone; a Read that is already in the envelope is not wrapped again.

use std::collections::HashMap;

use regex::Regex;
use serde_json::Value;

use super::protocol::Protocol;

const READ_MAX_LINES: usize = 2_000;
const READ_MAX_LINE_CHARS: usize = 2_000;
const READ_MAX_BYTES: usize = 50 * 1024;
const SHELL_OUTPUT_CHARS: usize = 16_000;
const TOOL_RESULT_CAP: usize = 32_000;
const READ_RESULT_CAP: usize = 200_000;
const CAP_MARKER: &str =
    "\n\n[... result truncated; use read offset/limit or a narrower command ...]\n\n";
const READ_ENVELOPE_PREFIX: &str = "<path>";

/// Shape the tool-result messages in one native request body in place.
pub(super) fn shape_body(protocol: Protocol, body: &mut Value) {
    match protocol {
        Protocol::Chat => shape_chat(body),
        Protocol::Messages => shape_messages(body),
        Protocol::Responses => shape_responses(body),
    }
}

#[derive(Clone, Debug)]
struct ToolCall {
    name: String,
    args: Value,
}

fn shape_chat(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    let mut calls = HashMap::new();
    for message in messages.iter() {
        collect_chat_calls(message, &mut calls);
    }
    for message in messages.iter_mut() {
        if message.get("role").and_then(Value::as_str) != Some("tool") {
            continue;
        }
        let call = message
            .get("tool_call_id")
            .and_then(Value::as_str)
            .and_then(|id| calls.get(id));
        let fallback = message.get("name").and_then(Value::as_str).map(|name| ToolCall {
            name: name.to_owned(),
            args: Value::Null,
        });
        let tool = call.or(fallback.as_ref());
        let is_error = bool_field(message, &["is_error", "isError"]);
        if let Some(content) = message.get_mut("content") {
            shape_content(content, tool, is_error);
        }
    }
}

fn collect_chat_calls(message: &Value, calls: &mut HashMap<String, ToolCall>) {
    let Some(tool_calls) = message.get("tool_calls").and_then(Value::as_array) else {
        return;
    };
    for call in tool_calls {
        let Some(id) = call.get("id").and_then(Value::as_str) else {
            continue;
        };
        let function = call.get("function").unwrap_or(&Value::Null);
        let Some(name) = function.get("name").and_then(Value::as_str) else {
            continue;
        };
        let args = function.get("arguments").map(parse_tool_args).unwrap_or(Value::Null);
        calls.insert(
            id.to_owned(),
            ToolCall {
                name: name.to_owned(),
                args,
            },
        );
    }
}

fn shape_messages(body: &mut Value) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    let mut calls = HashMap::new();
    for message in messages.iter() {
        let Some(content) = message.get("content").and_then(Value::as_array) else {
            continue;
        };
        for block in content {
            if block.get("type").and_then(Value::as_str) != Some("tool_use") {
                continue;
            }
            let (Some(id), Some(name)) = (
                block.get("id").and_then(Value::as_str),
                block.get("name").and_then(Value::as_str),
            ) else {
                continue;
            };
            let args = block.get("input").cloned().unwrap_or(Value::Null);
            calls.insert(
                id.to_owned(),
                ToolCall {
                    name: name.to_owned(),
                    args,
                },
            );
        }
    }
    for message in messages.iter_mut() {
        let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) else {
            continue;
        };
        for block in content.iter_mut() {
            if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            let call = block
                .get("tool_use_id")
                .and_then(Value::as_str)
                .and_then(|id| calls.get(id));
            let is_error = bool_field(block, &["is_error", "isError"]);
            if let Some(result_content) = block.get_mut("content") {
                shape_content(result_content, call, is_error);
            }
        }
    }
}

fn shape_responses(body: &mut Value) {
    let Some(input) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return;
    };
    let mut calls = HashMap::new();
    for item in input.iter() {
        if item.get("type").and_then(Value::as_str) != Some("function_call") {
            continue;
        }
        let Some(call_id) = item.get("call_id").and_then(Value::as_str) else {
            continue;
        };
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let args = item
            .get("arguments")
            .map(parse_tool_args)
            .unwrap_or(Value::Null);
        calls.insert(
            call_id.to_owned(),
            ToolCall {
                name: name.to_owned(),
                args,
            },
        );
    }
    for item in input.iter_mut() {
        if item.get("type").and_then(Value::as_str) != Some("function_call_output") {
            continue;
        }
        let call = item
            .get("call_id")
            .and_then(Value::as_str)
            .and_then(|id| calls.get(id));
        let is_error = bool_field(item, &["is_error", "isError"]);
        if let Some(output) = item.get_mut("output") {
            shape_content(output, call, is_error);
        }
    }
}

fn parse_tool_args(value: &Value) -> Value {
    match value {
        Value::String(text) => serde_json::from_str(text).unwrap_or(Value::Null),
        Value::Null => Value::Null,
        _ => value.clone(),
    }
}

fn bool_field(value: &Value, names: &[&str]) -> bool {
    names
        .iter()
        .find_map(|name| value.get(*name).and_then(Value::as_bool))
        .unwrap_or(false)
}

/// Shape a tool result's `content`, which may be a string or a list of content
/// parts. A result with an image is left untouched: wrapping an image caption
/// in a file envelope hides the picture from the model.
fn shape_content(content: &mut Value, tool: Option<&ToolCall>, is_error: bool) {
    match content {
        Value::String(text) => {
            *text = shape_text(text, tool, is_error);
        }
        Value::Array(parts) => {
            if parts.iter().any(is_image_part) {
                return;
            }
            for part in parts {
                if part.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                let Some(text) = part.get("text").and_then(Value::as_str).map(str::to_owned) else {
                    continue;
                };
                let shaped = shape_text(&text, tool, is_error);
                part["text"] = Value::String(shaped);
            }
        }
        _ => {}
    }
}

fn is_image_part(part: &Value) -> bool {
    matches!(
        part.get("type").and_then(Value::as_str),
        Some("image" | "image_url" | "input_image" | "output_image")
    )
}

fn shape_text(text: &str, tool: Option<&ToolCall>, is_error: bool) -> String {
    let name = tool.map(|call| call.name.as_str()).unwrap_or_default();
    let shaped = if is_read_tool(name) {
        if is_error
            || text.trim_start().to_ascii_lowercase().starts_with("file not found:")
            || text.starts_with(READ_ENVELOPE_PREFIX)
        {
            text.to_owned()
        } else {
            format_read_for_model(
                read_path(tool),
                text,
                read_number(tool, "offset"),
                read_number(tool, "limit"),
            )
        }
    } else if is_shell_tool(name) {
        model_shell_output(text)
    } else {
        text.to_owned()
    };
    cap_tool_text(&shaped, name)
}

fn read_path(tool: Option<&ToolCall>) -> &str {
    tool.and_then(|call| {
        call.args
            .get("file_path")
            .or_else(|| call.args.get("path"))
            .or_else(|| call.args.get("filePath"))
            .and_then(Value::as_str)
    })
    .unwrap_or_default()
}

fn read_number(tool: Option<&ToolCall>, key: &str) -> Option<u64> {
    tool.and_then(|call| call.args.get(key).and_then(Value::as_u64))
}

fn is_read_tool(name: &str) -> bool {
    matches!(name.to_ascii_lowercase().as_str(), "read" | "readfile")
}

fn is_shell_tool(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "bash" | "shell" | "powershell" | "run_terminal_cmd" | "terminal" | "run_command" | "pwsh"
    )
}

/// Pi's `formatReadForModel`, kept byte-for-byte for ASCII output. `N: ` is a
/// model-facing prefix, never file text; every footer tells the model how to
/// continue instead of falsely claiming EOF.
fn format_read_for_model(
    file_path: &str,
    raw: &str,
    offset: Option<u64>,
    limit: Option<u64>,
) -> String {
    let (text, upstream_cut) = strip_upstream_read_cut(&raw.replace("\r\n", "\n").replace('\r', "\n"));
    let start = offset.filter(|value| *value > 0).unwrap_or(1) as usize;
    let mut split: Vec<String> = if text.is_empty() {
        Vec::new()
    } else {
        text.split('\n').map(str::to_owned).collect()
    };
    let lines_before_pop = split.len();
    if split.last().is_some_and(String::is_empty) {
        split.pop();
    }
    let requested = limit
        .filter(|value| *value > 0)
        .unwrap_or(READ_MAX_LINES as u64) as usize;
    let max_lines = requested.min(READ_MAX_LINES);
    let mut shown = Vec::new();
    let mut bytes = 0usize;
    let mut capped_by_bytes = upstream_cut;
    for raw_line in &split {
        if shown.len() >= max_lines {
            break;
        }
        let line = truncate_read_line(raw_line);
        let size = line.len() + usize::from(!shown.is_empty());
        if bytes + size > READ_MAX_BYTES {
            capped_by_bytes = true;
            break;
        }
        bytes += size;
        shown.push(line);
    }
    let end_line = if shown.is_empty() {
        start.saturating_sub(1)
    } else {
        start + shown.len() - 1
    };
    let more_in_chunk = shown.len() < split.len();
    let know_total = !upstream_cut && start == 1;
    let requested_limit = limit.filter(|value| *value > 0).unwrap_or(0) as usize;
    let filled_limit = requested_limit > 0
        && !shown.is_empty()
        && shown.len().max(lines_before_pop) >= requested_limit.min(READ_MAX_LINES)
        && shown.len() == split.len();
    let footer = if capped_by_bytes {
        format!(
            "(Output capped. Showing lines {start}-{end_line}. Use offset={} to continue.)",
            end_line + 1
        )
    } else if more_in_chunk {
        if know_total {
            format!(
                "(Showing lines {start}-{end_line} of {}. Use offset={} to continue.)",
                split.len(),
                end_line + 1
            )
        } else {
            format!(
                "(Showing lines {start}-{end_line}. Use offset={} to continue.)",
                end_line + 1
            )
        }
    } else if filled_limit {
        format!(
            "(Showing lines {start}-{end_line}. Use offset={} to continue.)",
            end_line + 1
        )
    } else {
        format!("(End of file - total {end_line} lines)")
    };
    let numbered = shown
        .iter()
        .enumerate()
        .map(|(index, line)| format!("{}: {line}", start + index))
        .collect::<Vec<_>>();
    let body = if numbered.is_empty() {
        footer
    } else {
        format!("{}\n\n{footer}", numbered.join("\n"))
    };
    format!("<path>{file_path}</path>\n<type>file</type>\n<content>\n{body}\n</content>")
}

fn truncate_read_line(line: &str) -> String {
    if line.chars().count() <= READ_MAX_LINE_CHARS {
        return line.to_owned();
    }
    let prefix = line.chars().take(READ_MAX_LINE_CHARS).collect::<String>();
    format!("{prefix}... (line truncated to {READ_MAX_LINE_CHARS} chars)")
}

fn strip_upstream_read_cut(text: &str) -> (String, bool) {
    let re = Regex::new(
        r"\n\n\[truncated: Read result exceeded \d+ bytes; showing \d+ of \d+ bytes\]$",
    )
    .expect("static read-cut regex");
    if re.is_match(text) {
        (re.replace(text, "").into_owned(), true)
    } else {
        (text.to_owned(), false)
    }
}

/// Pi's `modelShellOutput`: remove the Visual Studio Developer PowerShell
/// login banner, trim, preserve the background notice, and keep the tail where
/// a failure is printed. The later `compact_tool_text` pass removes terminal
/// noise without interpreting the command output.
fn model_shell_output(raw: &str) -> String {
    let clean = raw.trim_start_matches('\u{feff}');
    let lines = clean
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect::<Vec<_>>();
    let mut kept = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let window = lines[index..lines.len().min(index + 8)].join("\n");
        if is_star_line(lines[index]) && window.contains("Developer PowerShell") {
            let mut stars = 0;
            while index < lines.len() && stars < 2 {
                if is_star_line(lines[index]) {
                    stars += 1;
                }
                index += 1;
            }
            while index < lines.len() && lines[index].trim().is_empty() {
                index += 1;
            }
            continue;
        }
        kept.push(lines[index]);
        index += 1;
    }
    let text = kept.join("\n").trim().to_owned();
    if text.contains("still running in the background") {
        return text;
    }
    if text.is_empty() {
        return "shell completed without output".into();
    }
    let text = compact_tool_text(&text);
    if text.chars().count() <= SHELL_OUTPUT_CHARS {
        return text;
    }
    let tail = text
        .chars()
        .rev()
        .take(SHELL_OUTPUT_CHARS)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    format!("[output truncated; showing the tail]\n{tail}")
}

fn is_star_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.len() >= 10 && trimmed.chars().all(|character| character == '*')
}

fn compact_tool_text(text: &str) -> String {
    if text.chars().count() < 64 {
        return text.to_owned();
    }
    let ansi = Regex::new(
        r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]",
    )
    .expect("static ANSI regex");
    let mut value = if text.contains('\u{1b}') {
        ansi.replace_all(text, "").into_owned()
    } else {
        text.to_owned()
    };
    if value.contains('\r') {
        value = value.replace("\r\n", "\n");
        if value.contains('\r') {
            value = value
                .split('\n')
                .map(|line| line.rsplit('\r').next().unwrap_or(line))
                .collect::<Vec<_>>()
                .join("\n");
        }
    }
    let lines = value.split('\n').collect::<Vec<_>>();
    let mut out = Vec::new();
    let mut blank_run = 0;
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index].trim_end_matches(|c| c == ' ' || c == '\t');
        if line.is_empty() {
            blank_run += 1;
            if blank_run <= 2 {
                out.push(String::new());
            }
            index += 1;
            continue;
        }
        blank_run = 0;
        let mut next = index + 1;
        while next < lines.len()
            && lines[next].trim_end_matches(|c| c == ' ' || c == '\t') == line
        {
            next += 1;
        }
        let run = next - index;
        if run > 2 {
            out.push(line.to_owned());
            out.push(format!("[… previous line repeated {} more times]", run - 1));
            index = next;
        } else {
            out.push(line.to_owned());
            index += 1;
        }
    }
    let first_non_blank = out.iter().position(|line| !line.is_empty()).unwrap_or(out.len());
    let result = out[first_non_blank..].join("\n");
    if result.chars().count() < value.chars().count() {
        result
    } else {
        value
    }
}

fn cap_tool_text(text: &str, tool_name: &str) -> String {
    let cap = if is_read_tool(tool_name) {
        READ_RESULT_CAP
    } else {
        TOOL_RESULT_CAP
    };
    if text.chars().count() <= cap {
        return text.to_owned();
    }
    let room = cap.saturating_sub(CAP_MARKER.chars().count()).max(1);
    let head = room * 3 / 4;
    let tail = room - head;
    let chars = text.chars().collect::<Vec<_>>();
    let head_text = chars.iter().take(head).collect::<String>();
    let tail_text = chars
        .iter()
        .skip(chars.len().saturating_sub(tail))
        .collect::<String>();
    format!("{head_text}{CAP_MARKER}{tail_text}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read_tool(path: &str) -> ToolCall {
        ToolCall {
            name: "Read".into(),
            args: json!({ "file_path": path, "offset": 2, "limit": 2 }),
        }
    }

    #[test]
    fn chat_read_result_gets_numbered_and_footer() {
        let mut body = json!({
            "messages": [
                {"role": "assistant", "tool_calls": [{"id": "r1", "type": "function", "function": {"name": "Read", "arguments": "{\"file_path\":\"C:/repo/a.js\",\"offset\":2,\"limit\":2}"}}]},
                {"role": "tool", "tool_call_id": "r1", "content": "line2\nline3\nline4"}
            ]
        });
        shape_body(Protocol::Chat, &mut body);
        let content = body["messages"][1]["content"].as_str().unwrap();
        assert!(content.starts_with("<path>C:/repo/a.js</path>\n<type>file</type>\n<content>\n2: line2\n3: line3"));
        assert!(content.ends_with("(Showing lines 2-3. Use offset=4 to continue.)\n</content>"));
    }

    #[test]
    fn read_envelope_is_idempotent() {
        let tool = read_tool("C:/repo/a.js");
        let shaped = format_read_for_model("C:/repo/a.js", "a\nb\n", None, None);
        assert_eq!(shape_text(&shaped, Some(&tool), false), shaped);
    }

    #[test]
    fn upstream_read_cut_does_not_claim_eof() {
        let raw = "a\nb\n\n\n[truncated: Read result exceeded 64 bytes; showing 2 of 9 bytes]";
        let shaped = format_read_for_model("C:/repo/a.js", raw, None, None);
        assert!(shaped.contains("(Output capped. Showing lines 1-2. Use offset=3 to continue.)"));
        assert!(!shaped.contains("End of file"));
        assert!(!shaped.contains("[truncated: Read result exceeded"));
    }

    #[test]
    fn shell_banner_is_removed_and_empty_output_is_named() {
        let raw = "\n**********\n** Visual Studio 2022 Developer PowerShell v17.0\n** Copyright (c) Microsoft Corporation\n**********\n\n";
        assert_eq!(model_shell_output(raw), "shell completed without output");
    }

    #[test]
    fn shell_background_notice_survives_banner_removal() {
        let raw = "still running in the background\n**********\n** Visual Studio 2022 Developer PowerShell v17.0\n** Copyright (c) Microsoft Corporation\n**********\n";
        assert_eq!(model_shell_output(raw), "still running in the background");
    }

    #[test]
    fn shell_keeps_the_tail_when_capped() {
        let raw = format!("head\n{}", "x".repeat(SHELL_OUTPUT_CHARS + 30));
        let shaped = model_shell_output(&raw);
        assert!(shaped.starts_with("[output truncated; showing the tail]\n"));
        assert!(shaped.ends_with(&"x".repeat(SHELL_OUTPUT_CHARS)));
    }

    #[test]
    fn generic_cap_is_deterministic_and_keeps_both_ends() {
        let text = format!("{}{}", "a".repeat(TOOL_RESULT_CAP), "z".repeat(20));
        let capped = cap_tool_text(&text, "Grep");
        assert!(capped.starts_with('a'));
        assert!(capped.ends_with(&"z".repeat(20)));
        assert!(capped.contains(CAP_MARKER));
        assert!(capped.chars().count() <= TOOL_RESULT_CAP);
        assert_eq!(cap_tool_text(&capped, "Grep"), capped);
    }

    #[test]
    fn chat_shell_result_uses_native_shell_name() {
        let mut body = json!({
            "messages": [
                {"role": "assistant", "tool_calls": [{"id": "s1", "function": {"name": "Shell", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": "s1", "content": "line\n**********\n** Visual Studio 2022 Developer PowerShell v17.0\n** Copyright (c) Microsoft Corporation\n**********\n"}
            ]
        });
        shape_body(Protocol::Chat, &mut body);
        assert_eq!(body["messages"][1]["content"], "line");
    }

    #[test]
    fn anthropic_tool_result_is_shaped_by_its_tool_use() {
        let mut body = json!({
            "messages": [
                {"role": "assistant", "content": [{"type": "tool_use", "id": "r1", "name": "Read", "input": {"path": "a.js"}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "r1", "content": "one\ntwo"}]}
            ]
        });
        shape_body(Protocol::Messages, &mut body);
        let content = body["messages"][1]["content"][0]["content"].as_str().unwrap();
        assert!(content.starts_with("<path>a.js</path>"));
        assert!(content.contains("1: one\n2: two"));
    }

    #[test]
    fn responses_function_output_is_shaped_by_its_call() {
        let mut body = json!({
            "input": [
                {"type": "function_call", "call_id": "r1", "name": "Read", "arguments": "{\"path\":\"a.js\"}"},
                {"type": "function_call_output", "call_id": "r1", "output": "one\ntwo"}
            ]
        });
        shape_body(Protocol::Responses, &mut body);
        let output = body["input"][1]["output"].as_str().unwrap();
        assert!(output.starts_with("<path>a.js</path>"));
    }
}
