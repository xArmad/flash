//! Dispatches server-local Tool calls.
//! Synchronous local tool dispatch.

use crate::{
    cursor::tools::runtime::ExecContext,
    model::ToolCall,
    Result,
};

use super::ToolStart;
use crate::cursor::tools::tool_call_result as result;

pub(super) fn start(
    call: &ToolCall,
    message_index: usize,
    context: &ExecContext,
) -> Result<ToolStart> {
    Ok(ToolStart {
        messages: Vec::new(),
        completion: Some(result::local(call, message_index, context)?),
    })
}

/// The same dispatch, off the runtime: `result::local_off_runtime` moves the
/// tools that spawn a child process or walk the filesystem onto the blocking
/// pool. A blocking call on a Tokio worker parks that worker, and enough of
/// them park the whole runtime - which is the 2026-11-18 freeze: sockets
/// LISTENING, 0 % CPU, no log line, no heartbeat.
pub(super) async fn start_off_runtime(
    call: ToolCall,
    message_index: usize,
    context: ExecContext,
) -> Result<ToolStart> {
    Ok(ToolStart {
        messages: Vec::new(),
        completion: Some(result::local_off_runtime(call, message_index, context).await?),
    })
}

pub(super) fn subagents_disabled(call: &ToolCall) -> Result<ToolStart> {
    Ok(ToolStart {
        messages: Vec::new(),
        completion: Some(result::subagents_disabled(call)?),
    })
}
