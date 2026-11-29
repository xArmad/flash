//! Converts MCP completions into Tool results.
//! Canonical failures produced before an MCP request reaches the Cursor client.

use crate::{
    cursor::{protocol::proto::agent::v1 as pb, tools::codec},
    model::{ToolCall, ToolResult},
    Result,
};

use super::{now_ms, ToolCompletion};

pub(crate) fn failure(call: &ToolCall, error: String) -> Result<ToolCompletion> {
    let server = codec::mcp_server_argument(call);
    let tool_name = codec::mcp_tool_argument(call);
    let arguments = call
        .arguments
        .get("arguments")
        .and_then(serde_json::Value::as_object)
        .map(codec::json_object_to_prost)
        .unwrap_or_default();
    Ok(ToolCompletion::new(
        call,
        now_ms(),
        ToolResult {
            call_id: call.call_id.clone(),
            content: error.clone(),
            is_error: true,
            image: None,
        },
        pb::tool_call::Tool::McpToolCall(pb::McpToolCall {
            args: Some(pb::McpArgs {
                name: tool_name.clone(),
                args: arguments,
                tool_call_id: call.call_id.clone(),
                provider_identifier: server.clone(),
                tool_name,
                server_identifier: server,
                ..Default::default()
            }),
            result: Some(pb::McpToolResult {
                result: Some(pb::mcp_tool_result::Result::Error(pb::McpToolError {
                    error,
                    read_tool_def_reminder: String::new(),
                })),
            }),
            description: call
                .arguments
                .get("description")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string),
        }),
    ))
}
