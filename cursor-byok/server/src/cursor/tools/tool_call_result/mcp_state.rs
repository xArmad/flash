//! Tracks MCP state required to build Tool results.
use serde_json::Value;

use crate::{cursor::protocol::proto::agent::v1 as pb, model::ToolResult, Error, Result};

use super::{prost_json, ToolCompletion};
use crate::cursor::tools::runtime::PendingExec;

pub(super) fn complete(
    pending: PendingExec,
    result: &pb::McpStateExecResult,
) -> Result<ToolCompletion> {
    let call = &pending.call;
    let server_filter = call.arguments.get("server").and_then(Value::as_str);
    let tool_filter = call.arguments.get("toolName").and_then(Value::as_str);
    if tool_filter.is_some() && server_filter.is_none() {
        return Err(Error::Protocol(
            "GetMcpTools toolName requires server".into(),
        ));
    }
    let pattern = call
        .arguments
        .get("pattern")
        .and_then(Value::as_str)
        .map(regex::Regex::new)
        .transpose()
        .map_err(|error| Error::Protocol(format!("invalid GetMcpTools pattern: {error}")))?;
    let args = pb::GetMcpToolsArgs {
        server: server_filter.map(str::to_string),
        tool_name: tool_filter.map(str::to_string),
        pattern: call
            .arguments
            .get("pattern")
            .and_then(Value::as_str)
            .map(str::to_string),
        tool_call_id: call.call_id.clone(),
    };
    let (content, is_error, result) = match result
        .result
        .as_ref()
        .ok_or_else(|| Error::Protocol("McpStateExecResult is missing result".into()))?
    {
        pb::mcp_state_exec_result::Result::Success(success) => {
            // Flash called GetMcpTools(server: "browser") and got {tools: []}
            // because this compared the argument to server_identifier only.
            // The real id is cursor-ide-browser. An empty success looks like
            // "that server has no tools", so the model went to Playwright.
            // Match the identifier or the display name, case-insensitive
            // substring. A miss is an error that names the servers we have.
            let requested = server_filter.map(str::trim).filter(|value| !value.is_empty());
            let selected: Vec<_> = success
                .servers
                .iter()
                .filter(|server| requested.is_none_or(|value| server_matches(value, server)))
                .collect();
            if requested.is_some() && selected.is_empty() {
                let message = no_server_match(requested.unwrap_or(""), &success.servers);
                return Ok(failed_completion(call, pending.started_at_ms, &args, &message));
            }
            let mut matches = Vec::new();
            for server in selected {
                let status = server.status.as_deref().unwrap_or("unknown");
                let server_matches_pattern = pattern
                    .as_ref()
                    .is_none_or(|pattern| pattern.is_match(&server.server_identifier));
                let mut matched_tool = false;
                for tool in &server.tools {
                    if tool_filter.is_some_and(|value| value != tool.tool_name)
                        || (!server_matches_pattern
                            && pattern
                                .as_ref()
                                .is_some_and(|pattern| !pattern.is_match(&tool.tool_name)))
                    {
                        continue;
                    }
                    matched_tool = true;
                    matches.push(serde_json::json!({
                        "server": server.server_identifier,
                        "serverName": server.server_name,
                        "serverStatus": status,
                        "toolName": tool.tool_name,
                        "description": tool.description,
                        "inputSchema": schema(tool),
                    }));
                }
                if !matched_tool && server_matches_pattern {
                    matches.push(serde_json::json!({
                        "server": server.server_identifier,
                        "serverName": server.server_name,
                        "serverStatus": status,
                        "tools": [],
                    }));
                }
            }
            let mut content = serde_json::json!({ "tools": matches });
            if server_filter.is_some() {
                let instructions = success
                    .servers
                    .iter()
                    .filter(|server| requested.is_none_or(|value| server_matches(value, server)))
                    .flat_map(|server| &server.instructions)
                    .map(|value| value.instructions.as_str())
                    .filter(|value| !value.trim().is_empty())
                    .collect::<Vec<_>>();
                if !instructions.is_empty() {
                    content["serverInstructions"] = serde_json::json!(instructions);
                }
            }
            let content = serde_json::to_string_pretty(&content)?;
            let wire = pb::get_mcp_tools_agent_result::Result::Success(pb::GetMcpToolsSuccess {
                content: content.clone(),
                output_file_path: None,
            });
            (content, false, wire)
        }
        pb::mcp_state_exec_result::Result::Error(error) => failure(&error.error),
        pb::mcp_state_exec_result::Result::Rejected(rejected) => failure(&rejected.reason),
    };
    Ok(ToolCompletion::new(
        call,
        pending.started_at_ms,
        ToolResult {
            call_id: call.call_id.clone(),
            content,
            is_error,
            image: None,
        },
        pb::tool_call::Tool::GetMcpToolsToolCall(pb::GetMcpToolsToolCall {
            args: Some(args),
            result: Some(pb::GetMcpToolsAgentResult {
                result: Some(result),
            }),
        }),
    ))
}

fn server_matches(filter: &str, server: &pb::McpStateServer) -> bool {
    let needle = filter.to_ascii_lowercase();
    server
        .server_identifier
        .to_ascii_lowercase()
        .contains(&needle)
        || server.server_name.to_ascii_lowercase().contains(&needle)
}

fn no_server_match(filter: &str, servers: &[pb::McpStateServer]) -> String {
    let available = servers
        .iter()
        .map(|server| {
            if server.server_name.is_empty() || server.server_name == server.server_identifier {
                server.server_identifier.clone()
            } else {
                format!("{} ({})", server.server_identifier, server.server_name)
            }
        })
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>();
    let listed = if available.is_empty() {
        "none".to_string()
    } else {
        available.join(", ")
    };
    format!("No MCP server matched '{filter}'. Available servers: {listed}.")
}

fn failed_completion(
    call: &crate::model::ToolCall,
    started_at_ms: u64,
    args: &pb::GetMcpToolsArgs,
    message: &str,
) -> ToolCompletion {
    let (content, is_error, result) = failure(message);
    ToolCompletion::new(
        call,
        started_at_ms,
        ToolResult {
            call_id: call.call_id.clone(),
            content,
            is_error,
            image: None,
        },
        pb::tool_call::Tool::GetMcpToolsToolCall(pb::GetMcpToolsToolCall {
            args: Some(args.clone()),
            result: Some(pb::GetMcpToolsAgentResult {
                result: Some(result),
            }),
        }),
    )
}

fn failure(message: &str) -> (String, bool, pb::get_mcp_tools_agent_result::Result) {
    (
        message.into(),
        true,
        pb::get_mcp_tools_agent_result::Result::Error(pb::GetMcpToolsError {
            error: message.into(),
        }),
    )
}

fn schema(tool: &pb::McpToolDefinition) -> Value {
    let raw = tool.input_schema_json.clone().unwrap_or_else(|| {
        tool.input_schema
            .as_ref()
            .map(prost_json)
            .and_then(|value| serde_json::to_string(&value).ok())
            .unwrap_or_else(|| "{}".into())
    });
    serde_json::from_str(&raw).unwrap_or(Value::String(raw))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cursor::tools::runtime::{ExecContext, ExecStage, PendingExec};
    use crate::model::ToolCall;

    fn pending(arguments: Value) -> PendingExec {
        PendingExec {
            call: ToolCall {
                index: 0,
                call_id: "call-1".into(),
                model_call_id: "model-1".into(),
                name: "GetMcpTools".into(),
                arguments_text: String::new(),
                arguments,
                argument_error: None,
            },
            context: ExecContext::default(),
            started_at_ms: 1,
            stdout: String::new(),
            stderr: String::new(),
            stage: ExecStage::Direct,
        }
    }

    fn browser() -> pb::McpStateServer {
        pb::McpStateServer {
            server_name: "Cursor Browser".into(),
            server_identifier: "cursor-ide-browser".into(),
            tools: vec![pb::McpToolDefinition {
                tool_name: "browser_navigate".into(),
                description: "Open a URL".into(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn state(servers: Vec<pb::McpStateServer>) -> pb::McpStateExecResult {
        pb::McpStateExecResult {
            result: Some(pb::mcp_state_exec_result::Result::Success(
                pb::McpStateSuccess { servers },
            )),
        }
    }

    #[test]
    fn browser_substring_matches_the_ide_server() {
        let done = complete(
            pending(serde_json::json!({ "server": "Browser" })),
            &state(vec![browser()]),
        )
        .unwrap();
        assert!(!done.result().is_error);
        assert!(done.result().content.contains("browser_navigate"));
        assert!(done.result().content.contains("cursor-ide-browser"));
    }

    #[test]
    fn an_unknown_server_lists_the_real_identifiers() {
        let done = complete(
            pending(serde_json::json!({ "server": "playwright" })),
            &state(vec![browser()]),
        )
        .unwrap();
        assert!(done.result().is_error);
        assert_eq!(
            done.result().content,
            "No MCP server matched 'playwright'. Available servers: cursor-ide-browser (Cursor Browser)."
        );
        let pb::tool_call::Tool::GetMcpToolsToolCall(tool) = &done.tool_call().tool.as_ref().unwrap() else {
            panic!("expected GetMcpTools");
        };
        assert!(matches!(
            tool.result.as_ref().and_then(|result| result.result.as_ref()),
            Some(pb::get_mcp_tools_agent_result::Result::Error(_))
        ));
    }
}
