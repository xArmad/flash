//! Renders Tool calls and results as Cursor Tool cards.
use serde_json::Value;

use crate::{
    cursor::{
        protocol::proto::agent::v1 as pb,
        tools::{
            codec, edit,
            tool_call_result::{self as tool_result, ToolCompletion},
        },
    },
    model::ToolCall,
    Error, Result,
};

use super::server_interaction;

pub(crate) fn edit_path_partial(call: &ToolCall, path: &str) -> pb::AgentServerMessage {
    server_interaction(pb::interaction_update::Message::PartialToolCall(
        pb::PartialToolCallUpdate {
            call_id: call.call_id.clone(),
            tool_call: Some(pb::ToolCall {
                hook_additional_contexts: Vec::new(),
                tool_call_id: Some(call.call_id.clone()),
                started_at_ms: None,
                completed_at_ms: None,
                tool: Some(pb::tool_call::Tool::EditToolCall(pb::EditToolCall {
                    args: Some(pb::EditArgs {
                        path: path.into(),
                        stream_content: None,
                    }),
                    result: None,
                })),
            }),
            args_text_delta: String::new(),
            model_call_id: call.model_call_id.clone(),
        },
    ))
}

pub(crate) fn edit_content_delta(call: &ToolCall, content: String) -> pb::AgentServerMessage {
    server_interaction(pb::interaction_update::Message::ToolCallDelta(Box::new(
        pb::ToolCallDeltaUpdate {
            call_id: call.call_id.clone(),
            tool_call_delta: Some(Box::new(pb::ToolCallDelta {
                delta: Some(pb::tool_call_delta::Delta::EditToolCallDelta(
                    pb::EditToolCallDelta {
                        stream_content_delta: content,
                    },
                )),
            })),
            model_call_id: call.model_call_id.clone(),
        },
    )))
}

pub(crate) fn task_partial(
    call: &ToolCall,
    description: &str,
    prompt: &str,
    subagent: &str,
    model: &str,
    resume: &str,
    environment: &str,
) -> pb::AgentServerMessage {
    server_interaction(pb::interaction_update::Message::PartialToolCall(
        pb::PartialToolCallUpdate {
            call_id: call.call_id.clone(),
            tool_call: Some(pb::ToolCall {
                hook_additional_contexts: Vec::new(),
                tool_call_id: Some(call.call_id.clone()),
                started_at_ms: None,
                completed_at_ms: None,
                tool: Some(pb::tool_call::Tool::TaskToolCall(pb::TaskToolCall {
                    args: Some(pb::TaskArgs {
                        description: description.into(),
                        prompt: prompt.into(),
                        subagent_type: Some(subagent_type(subagent)),
                        model: (!model.is_empty()).then(|| model.into()),
                        resume: (!resume.is_empty()).then(|| resume.into()),
                        agent_id: None,
                        attachments: Vec::new(),
                        mode: 0,
                        responding_to_message_ids: Vec::new(),
                        environment: execution_environment(
                            (!environment.is_empty()).then_some(environment),
                        ),
                        machine: None,
                    }),
                    result: None,
                    ..Default::default()
                })),
            }),
            args_text_delta: String::new(),
            model_call_id: call.model_call_id.clone(),
        },
    ))
}

pub(crate) fn create_plan_partial(
    call: &ToolCall,
    name: &str,
    plan: &str,
    overview: &str,
) -> pb::AgentServerMessage {
    server_interaction(pb::interaction_update::Message::PartialToolCall(
        pb::PartialToolCallUpdate {
            call_id: call.call_id.clone(),
            tool_call: Some(pb::ToolCall {
                hook_additional_contexts: Vec::new(),
                tool_call_id: Some(call.call_id.clone()),
                started_at_ms: None,
                completed_at_ms: None,
                tool: Some(pb::tool_call::Tool::CreatePlanToolCall(
                    pb::CreatePlanToolCall {
                        args: Some(pb::CreatePlanArgs {
                            plan: plan.into(),
                            todos: tool_result::todo_items(&call.arguments),
                            overview: overview.into(),
                            name: name.into(),
                            is_project: tool_result::plan_is_project(&call.arguments),
                            phases: tool_result::plan_phases(&call.arguments),
                        }),
                        result: None,
                    },
                )),
            }),
            args_text_delta: String::new(),
            model_call_id: call.model_call_id.clone(),
        },
    ))
}

pub fn tool_started(
    call: &ToolCall,
    dynamic_mcp: Option<&pb::McpToolDefinition>,
    workspace: &str,
    conversation_id: &str,
) -> Result<pb::AgentServerMessage> {
    let tool_call = match dynamic_mcp {
        Some(definition) => render_dynamic_mcp(call, definition, false),
        None => render_tool_call_with(call, false, workspace, conversation_id)?,
    };
    Ok(server_interaction(
        pb::interaction_update::Message::ToolCallStarted(pb::ToolCallStartedUpdate {
            call_id: call.call_id.clone(),
            tool_call: Some(tool_call),
            model_call_id: call.model_call_id.clone(),
        }),
    ))
}

pub fn dynamic_mcp_placeholder(definition: &pb::McpToolDefinition, call_id: &str) -> pb::ToolCall {
    dynamic_mcp_tool_call(call_id, None, definition, false, false)
}

pub fn render_dynamic_mcp(
    call: &ToolCall,
    definition: &pb::McpToolDefinition,
    completed: bool,
) -> pb::ToolCall {
    dynamic_mcp_tool_call(
        &call.call_id,
        Some(&call.arguments),
        definition,
        true,
        completed,
    )
}

fn dynamic_mcp_tool_call(
    call_id: &str,
    arguments: Option<&Value>,
    definition: &pb::McpToolDefinition,
    started: bool,
    completed: bool,
) -> pb::ToolCall {
    let timestamp = now_ms();
    pb::ToolCall {
        hook_additional_contexts: Vec::new(),
        tool_call_id: Some(call_id.into()),
        started_at_ms: started.then_some(timestamp),
        completed_at_ms: completed.then_some(timestamp),
        tool: Some(pb::tool_call::Tool::McpToolCall(pb::McpToolCall {
            args: Some(pb::McpArgs {
                name: definition.name.clone(),
                args: arguments
                    .and_then(Value::as_object)
                    .map(codec::json_object_to_prost)
                    .unwrap_or_default(),
                tool_call_id: call_id.into(),
                provider_identifier: definition.provider_identifier.clone(),
                tool_name: definition.tool_name.clone(),
                ..Default::default()
            }),
            result: None,
            description: Some(definition.description.clone()),
        })),
    }
}

pub fn tool_completed(call: &ToolCall, completion: &ToolCompletion) -> pb::AgentServerMessage {
    server_interaction(pb::interaction_update::Message::ToolCallCompleted(
        pb::ToolCallCompletedUpdate {
            call_id: call.call_id.clone(),
            tool_call: Some(completion.tool_call().clone()),
            model_call_id: call.model_call_id.clone(),
        },
    ))
}

pub fn tool_placeholder(name: &str, call_id: &str) -> Result<pb::ToolCall> {
    use pb::tool_call::Tool;
    let tool = match normalized(name).as_str() {
        "shell" | "bash" => Tool::ShellToolCall(pb::ShellToolCall::default()),
        "delete" => Tool::DeleteToolCall(pb::DeleteToolCall::default()),
        "glob" => Tool::GlobToolCall(pb::GlobToolCall::default()),
        "grep" => Tool::GrepToolCall(pb::GrepToolCall::default()),
        "read" => Tool::ReadToolCall(pb::ReadToolCall::default()),
        "todowrite" => Tool::UpdateTodosToolCall(pb::UpdateTodosToolCall::default()),
        // ReadTodos, ReportBug, BlameByFilePath, CreateGoal, and UpdateGoal
        // make Cursor's AgentResponseAdapter throw "Unsupported tool type"
        // and write `[Tool: <case>]` into the assistant text. The session
        // has no model-only completion: every ToolCompletion carries a
        // protobuf tool call, and tool-started plus tool-completed are
        // always emitted. FetchCloudAgentData is a case that adapter maps
        // to a generic card (Et.UNSPECIFIED) and its summary/error string
        // can hold the real result. CommunicateUpdate and SendFinalSummary
        // also map to that card, but the workbench reads communicateUpdate
        // currentStep as the progress step and sendFinalSummary
        // args.finalSummary as the subagent summary. SetActiveBranch
        // success has no text field. The other names below stay on their
        // own variants.
        "readtodos" | "reportbug" | "blamebyfilepath" | "creategoal" | "updategoal"
        | "fetchcloudagentdata" => {
            Tool::FetchCloudAgentDataToolCall(pb::FetchCloudAgentDataToolCall::default())
        }
        "searchconversations" => {
            Tool::SearchConversationsToolCall(pb::SearchConversationsToolCall::default())
        }
        "reflect" => Tool::ReflectToolCall(pb::ReflectToolCall::default()),
        "sendfinalsummary" => Tool::SendFinalSummaryToolCall(pb::SendFinalSummaryToolCall::default()),
        "sendtouser" => Tool::SendToUserToolCall(pb::SendToUserToolCall::default()),
        "setactivebranch" => Tool::SetActiveBranchToolCall(pb::SetActiveBranchToolCall::default()),
        "applyagentdiff" => Tool::ApplyAgentDiffToolCall(pb::ApplyAgentDiffToolCall::default()),
        "strreplace" | "editnotebook" | "write" => Tool::EditToolCall(pb::EditToolCall::default()),
        "readlints" => Tool::ReadLintsToolCall(pb::ReadLintsToolCall::default()),
        "callmcptool" | "semblesearch" | "semblefindrelated" => {
            Tool::McpToolCall(pb::McpToolCall::default())
        }
        "createplan" => Tool::CreatePlanToolCall(pb::CreatePlanToolCall::default()),
        "websearch" => Tool::WebSearchToolCall(pb::WebSearchToolCall::default()),
        "task" => Tool::TaskToolCall(pb::TaskToolCall::default()),
        "fetchmcpresource" => Tool::ReadMcpResourceToolCall(pb::ReadMcpResourceToolCall::default()),
        "listmcpresources" => {
            Tool::ListMcpResourcesToolCall(pb::ListMcpResourcesToolCall::default())
        }
        "askquestion" => Tool::AskQuestionToolCall(pb::AskQuestionToolCall::default()),
        "webfetch" => Tool::WebFetchToolCall(pb::WebFetchToolCall::default()),
        "switchmode" => Tool::SwitchModeToolCall(pb::SwitchModeToolCall::default()),
        "generateimage" => Tool::GenerateImageToolCall(pb::GenerateImageToolCall::default()),
        "updatecurrentstep" => {
            Tool::CommunicateUpdateToolCall(pb::CommunicateUpdateToolCall::default())
        }
        "getmcptools" => Tool::GetMcpToolsToolCall(pb::GetMcpToolsToolCall::default()),
        "await" | "awaitshell" => Tool::AwaitToolCall(pb::AwaitToolCall::default()),
        "writeshellstdin" => Tool::WriteShellStdinToolCall(pb::WriteShellStdinToolCall::default()),
        "ls" => Tool::LsToolCall(pb::LsToolCall::default()),
        _ => return Err(Error::Protocol(format!("unsupported tool: {name}"))),
    };
    Ok(pb::ToolCall {
        hook_additional_contexts: Vec::new(),
        tool_call_id: Some(call_id.into()),
        started_at_ms: None,
        completed_at_ms: None,
        tool: Some(tool),
    })
}

pub fn render_tool_call(call: &ToolCall, completed: bool) -> Result<pb::ToolCall> {
    render_tool_call_with(call, completed, "", "")
}

pub fn render_tool_call_with(
    call: &ToolCall,
    completed: bool,
    workspace: &str,
    conversation_id: &str,
) -> Result<pb::ToolCall> {
    if is_mcp_auth(call) {
        let server_identifier = call
            .arguments
            .get("server")
            .and_then(Value::as_str)
            .filter(|server| !server.is_empty())
            .ok_or_else(|| Error::Protocol("CallMcpTool mcp_auth is missing server".into()))?;
        let timestamp = now_ms();
        return Ok(pb::ToolCall {
            hook_additional_contexts: Vec::new(),
            tool_call_id: Some(call.call_id.clone()),
            started_at_ms: Some(timestamp),
            completed_at_ms: completed.then_some(timestamp),
            tool: Some(pb::tool_call::Tool::McpAuthToolCall(pb::McpAuthToolCall {
                args: Some(pb::McpAuthArgs {
                    server_identifier: server_identifier.into(),
                    tool_call_id: call.call_id.clone(),
                }),
                result: None,
            })),
        });
    }
    let mut output = tool_placeholder(&call.name, &call.call_id)?;
    let timestamp = now_ms();
    output.started_at_ms = Some(timestamp);
    if completed {
        output.completed_at_ms = Some(timestamp);
    }
    let string = |name: &str| {
        call.arguments
            .get(name)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    };
    let optional = |name: &str| {
        call.arguments
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    // 与执行侧一致的参数别名兼容(如 Claude Code 习惯的 file_path),仅影响展示。
    let aliased = |names: &[&str]| -> String {
        names
            .iter()
            .find_map(|name| call.arguments.get(name).and_then(Value::as_str))
            .unwrap_or_default()
            .to_string()
    };
    let optional_aliased = |names: &[&str]| -> Option<String> {
        names
            .iter()
            .find_map(|name| call.arguments.get(name).and_then(Value::as_str))
            .map(str::to_string)
    };
    match output.tool.as_mut() {
        Some(pb::tool_call::Tool::ShellToolCall(tool)) => {
            tool.description = optional("description");
            tool.args = Some(super::request::shell_card_args(
                call,
                workspace,
                conversation_id,
            )?);
        }
        Some(pb::tool_call::Tool::DeleteToolCall(tool)) => {
            tool.args = Some(pb::DeleteArgs {
                path: aliased(&["path", "file_path", "filePath"]),
                tool_call_id: call.call_id.clone(),
            })
        }
        Some(pb::tool_call::Tool::GlobToolCall(tool)) => {
            // The exec already accepts `glob`/`path`; the card must show the
            // arguments that were actually searched, or the window shows an
            // empty pattern for a glob that ran.
            let target_directory = optional_aliased(&["target_directory", "path"]);
            tool.args = Some(pb::GlobToolArgs {
                target_directory: super::request::glob_directory(
                    target_directory.as_deref(),
                    workspace,
                ),
                glob_pattern: aliased(&["glob_pattern", "glob"]),
            })
        }
        Some(pb::tool_call::Tool::GrepToolCall(tool)) => {
            tool.args = Some(super::request::grep_args(call, workspace));
        }
        Some(pb::tool_call::Tool::ReadToolCall(tool)) => {
            tool.args = Some(pb::ReadToolArgs {
                path: aliased(&["path", "file_path", "filePath"]),
                offset: call
                    .arguments
                    .get("offset")
                    .and_then(Value::as_i64)
                    .map(|value| value as i32),
                limit: call
                    .arguments
                    .get("limit")
                    .and_then(Value::as_i64)
                    .map(|value| value as i32),
                include_line_numbers: call
                    .arguments
                    .get("include_line_numbers")
                    .and_then(Value::as_bool),
            })
        }
        Some(pb::tool_call::Tool::UpdateTodosToolCall(tool)) => {
            tool.args = Some(pb::UpdateTodosArgs {
                todos: tool_result::todo_items(&call.arguments),
                merge: call
                    .arguments
                    .get("merge")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        }
        Some(pb::tool_call::Tool::SearchConversationsToolCall(tool)) => {
            tool.args = Some(pb::ConversationSearchArgs {
                query: aliased(&["query", "search_term", "q"]),
                tool_call_id: call.call_id.clone(),
                limit: call
                    .arguments
                    .get("limit")
                    .and_then(Value::as_i64)
                    .map(|v| v as i32),
            })
        }
        Some(pb::tool_call::Tool::ReflectToolCall(tool)) => {
            tool.args = Some(pb::ReflectArgs {
                unexpected_action_outcomes: optional("unexpected_action_outcomes")
                    .unwrap_or_default(),
                relevant_instructions: optional("relevant_instructions").unwrap_or_default(),
                scenario_analysis: optional("scenario_analysis").unwrap_or_default(),
                critical_synthesis: optional("critical_synthesis").unwrap_or_default(),
                next_steps: optional("next_steps").unwrap_or_default(),
                tool_call_id: call.call_id.clone(),
            })
        }
        Some(pb::tool_call::Tool::SendFinalSummaryToolCall(tool)) => {
            tool.args = Some(pb::SendFinalSummaryArgs {
                final_summary: optional("final_summary"),
            })
        }
        Some(pb::tool_call::Tool::SendToUserToolCall(tool)) => {
            tool.args = Some(pb::SendToUserArgs {
                message: optional("message").unwrap_or_default(),
            })
        }
        Some(pb::tool_call::Tool::SetActiveBranchToolCall(tool)) => {
            tool.args = Some(pb::SetActiveBranchArgs {
                path: optional_aliased(&["path", "file_path"]).unwrap_or_default(),
                branch_name: optional("branch_name")
                    .or_else(|| optional("branch"))
                    .unwrap_or_default(),
            })
        }
        Some(pb::tool_call::Tool::ApplyAgentDiffToolCall(tool)) => {
            tool.args = Some(pb::ApplyAgentDiffArgs {
                agent_id: optional("agent_id").unwrap_or_default(),
            })
        }
        Some(pb::tool_call::Tool::FetchCloudAgentDataToolCall(tool)) => {
            tool.args = Some(pb::FetchCloudAgentDataArgs {
                bc_ids: Vec::new(),
                sources: Vec::new(),
                statuses: Vec::new(),
                include_team_wide: false,
                include_archived: false,
                limit: None,
                include_transcript: false,
                active_since: String::new(),
            })
        }
        Some(pb::tool_call::Tool::EditToolCall(tool)) => {
            let stream_content = if normalized(&call.name) == "write" {
                optional_aliased(&["contents", "content"]).unwrap_or_default()
            } else {
                optional("new_string").unwrap_or_default()
            };
            tool.args = Some(pb::EditArgs {
                path: if normalized(&call.name) == "editnotebook" {
                    string("target_notebook")
                } else {
                    aliased(&["path", "file_path", "filePath"])
                },
                stream_content: Some(edit::normalize_newlines(&stream_content)),
            })
        }
        Some(pb::tool_call::Tool::ReadLintsToolCall(tool)) => {
            tool.args = Some(pb::ReadLintsToolArgs {
                paths: call
                    .arguments
                    .get("paths")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
            })
        }
        Some(pb::tool_call::Tool::McpToolCall(tool)) => {
            tool.description = optional("description");
            if let Some(tool_name) = semble_tool_name(&call.name) {
                let mut arguments = call.arguments.as_object().cloned().unwrap_or_default();
                arguments.remove("description");
                tool.args = Some(pb::McpArgs {
                    name: tool_name.into(),
                    args: codec::json_object_to_prost(&arguments),
                    tool_call_id: call.call_id.clone(),
                    provider_identifier: "builtin-semble".into(),
                    tool_name: tool_name.into(),
                    server_identifier: "builtin-semble".into(),
                    ..Default::default()
                });
            } else {
                // Cursor stores the bubble as mcp-{provider_identifier}-{tool_name}.
                // An empty provider was stored as mcp--browser_navigate and the
                // params omitted serverName. The id is the CallMcpTool `server`
                // argument. The exec keeps the route's provider (browser-use vs
                // the long server id); this card is what the bubble stores.
                // `name` stays the tool name (`browser_navigate`), same as tool_name.
                let server = super::request::mcp_server_argument(call);
                let tool_name = super::request::mcp_tool_argument(call);
                tool.args = Some(pb::McpArgs {
                    name: tool_name.clone(),
                    args: call
                        .arguments
                        .get("arguments")
                        .and_then(Value::as_object)
                        .map(codec::json_object_to_prost)
                        .unwrap_or_default(),
                    tool_call_id: call.call_id.clone(),
                    provider_identifier: server.clone(),
                    tool_name,
                    server_identifier: server,
                    ..Default::default()
                });
            }
        }
        Some(pb::tool_call::Tool::CreatePlanToolCall(tool)) => {
            tool.args = Some(pb::CreatePlanArgs {
                plan: string("plan"),
                todos: tool_result::todo_items(&call.arguments),
                overview: string("overview"),
                name: string("name"),
                is_project: tool_result::plan_is_project(&call.arguments),
                phases: tool_result::plan_phases(&call.arguments),
            })
        }
        Some(pb::tool_call::Tool::WebSearchToolCall(tool)) => {
            tool.args = Some(pb::WebSearchArgs {
                search_term: aliased(&["search_term", "query"]),
                tool_call_id: call.call_id.clone(),
            })
        }
        Some(pb::tool_call::Tool::TaskToolCall(tool)) => {
            tool.args = Some(pb::TaskArgs {
                description: string("description"),
                prompt: string("prompt"),
                subagent_type: Some(subagent_type(&string("subagent_type"))),
                model: optional("model"),
                resume: optional("resume"),
                agent_id: None,
                attachments: call
                    .arguments
                    .get("file_attachments")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                mode: 0,
                responding_to_message_ids: Vec::new(),
                environment: execution_environment(optional("environment").as_deref()),
                machine: None,
            })
        }
        Some(pb::tool_call::Tool::ReadMcpResourceToolCall(tool)) => {
            tool.args = Some(pb::ReadMcpResourceExecArgs {
                server: string("server"),
                uri: string("uri"),
                download_path: optional("downloadPath"),
                tool_call_id: call.call_id.clone(),
                smart_mode_approval: None,
            })
        }
        Some(pb::tool_call::Tool::ListMcpResourcesToolCall(tool)) => {
            tool.args = Some(pb::ListMcpResourcesExecArgs {
                server: optional("server"),
            })
        }
        Some(pb::tool_call::Tool::WebFetchToolCall(tool)) => {
            tool.args = Some(pb::WebFetchArgs {
                url: string("url"),
                tool_call_id: call.call_id.clone(),
            })
        }
        Some(pb::tool_call::Tool::SwitchModeToolCall(tool)) => {
            tool.args = Some(pb::SwitchModeArgs {
                target_mode_id: string("target_mode_id"),
                explanation: optional("explanation"),
                tool_call_id: call.call_id.clone(),
            })
        }
        Some(pb::tool_call::Tool::GenerateImageToolCall(tool)) => {
            tool.args = Some(pb::GenerateImageArgs {
                description: string("description"),
                file_path: optional("filename"),
                reference_image_paths: call
                    .arguments
                    .get("reference_image_paths")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                aspect_ratio: optional("aspect_ratio"),
            })
        }
        Some(pb::tool_call::Tool::CommunicateUpdateToolCall(tool)) => {
            tool.args = Some(pb::CommunicateUpdateArgs {
                current_step: optional("current_step"),
                final_summary: optional("final_summary"),
                completed_subtitle: optional("completed_subtitle"),
            })
        }
        Some(pb::tool_call::Tool::WriteShellStdinToolCall(tool)) => {
            tool.args = Some(pb::WriteShellStdinArgs {
                // Same parse as the exec request: a numeric string is a real id.
                // as_u64() alone turns "123" into 0 and the card writes the wrong shell.
                shell_id: call
                    .arguments
                    .get("shell_id")
                    .and_then(|value| {
                        value
                            .as_u64()
                            .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
                    })
                    .unwrap_or_default() as u32,
                // Same aliases as the exec request: the card is what the
                // customer sees, and an empty `chars` there hides the input
                // that was actually written.
                chars: aliased(&["chars", "text", "input"]),
            })
        }
        Some(pb::tool_call::Tool::GetMcpToolsToolCall(tool)) => {
            tool.args = Some(pb::GetMcpToolsArgs {
                server: optional("server"),
                tool_name: optional("toolName"),
                pattern: optional("pattern"),
                tool_call_id: call.call_id.clone(),
            })
        }
        Some(pb::tool_call::Tool::LsToolCall(tool)) => {
            tool.args = Some(pb::LsArgs {
                path: aliased(&["path", "target_directory", "directory"]),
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
                ..Default::default()
            })
        }
        Some(pb::tool_call::Tool::AskQuestionToolCall(tool)) => {
            // The dialog is built in query.rs. Leaving this card empty showed
            // a blank question in the chat after the customer answered.
            tool.args = Some(super::query::ask_question_args(call)?);
        }
        Some(pb::tool_call::Tool::AwaitToolCall(tool)) => {
            let task_id = optional_aliased(&["task_id", "agent_id", "shell_id"]).unwrap_or_else(
                || {
                    call.arguments
                        .get("shell_id")
                        .or_else(|| call.arguments.get("task_id"))
                        .and_then(Value::as_u64)
                        .map(|id| id.to_string())
                        .unwrap_or_default()
                },
            );
            tool.args = Some(pb::AwaitArgs {
                task_id,
                block_until_ms: call
                    .arguments
                    .get("block_until_ms")
                    .and_then(Value::as_u64)
                    .map(|v| v.min(u64::from(u32::MAX)) as u32),
                regex: optional("regex"),
            })
        }
        _ => {}
    }
    Ok(output)
}

fn is_mcp_auth(call: &ToolCall) -> bool {
    normalized(&call.name) == "callmcptool"
        && call
            .arguments
            .get("toolName")
            .and_then(Value::as_str)
            .is_some_and(|tool| normalized(tool) == "mcpauth")
}

fn subagent_type(name: &str) -> pb::SubagentType {
    use pb::subagent_type::Type;
    let r#type = match name.to_ascii_lowercase().as_str() {
        "" | "generalpurpose" => Type::Unspecified(pb::SubagentTypeUnspecified {}),
        "explore" => Type::Explore(pb::SubagentTypeExplore {}),
        "browser-use" | "browseruse" => Type::BrowserUse(pb::SubagentTypeBrowserUse {}),
        "shell" => Type::Shell(pb::SubagentTypeShell {}),
        "bash" => Type::Bash(pb::SubagentTypeBash {}),
        "debug" => Type::Debug(pb::SubagentTypeDebug {}),
        "cursor-guide" | "cursorguide" => Type::CursorGuide(pb::SubagentTypeCursorGuide {}),
        "computer-use" | "computeruse" => Type::ComputerUse(pb::SubagentTypeComputerUse {}),
        _ => Type::Custom(pb::SubagentTypeCustom { name: name.into() }),
    };
    pb::SubagentType {
        r#type: Some(r#type),
    }
}

fn execution_environment(value: Option<&str>) -> i32 {
    match value {
        Some("cloud") => pb::SubagentExecutionEnvironment::Cloud as i32,
        Some("local") | None => pb::SubagentExecutionEnvironment::Local as i32,
        Some(_) => pb::SubagentExecutionEnvironment::Unspecified as i32,
    }
}

fn normalized(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn semble_tool_name(name: &str) -> Option<&'static str> {
    match normalized(name).as_str() {
        "semblesearch" => Some("search"),
        "semblefindrelated" => Some("find_related"),
        _ => None,
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::{render_tool_call, tool_placeholder};
    use crate::cursor::protocol::proto::agent::v1 as pb;
    use crate::model::ToolCall;
    use serde_json::json;

    #[test]
    fn ask_question_card_shows_the_prompt_and_the_options() {
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "AskQuestion".into(),
            arguments_text: String::new(),
            arguments: json!({
                "title": "Pick one",
                "questions": [{
                    "id": "q1",
                    "question": "Which page?",
                    "options": [{"description": "Home page"}]
                }]
            }),
            argument_error: None,
        };
        let rendered = render_tool_call(&call, false).unwrap();
        let Some(pb::tool_call::Tool::AskQuestionToolCall(tool)) = rendered.tool else {
            panic!("expected AskQuestionToolCall");
        };
        let args = tool.args.expect("question card args");
        assert_eq!(args.title, "Pick one");
        assert_eq!(args.questions[0].prompt, "Which page?");
        assert_eq!(args.questions[0].options[0].label, "Home page");
    }

    #[test]
    fn bash_renders_as_a_shell_placeholder() {
        // The dispatcher treats `bash`/`Bash` as a Shell alias, so the streaming
        // placeholder must too; otherwise a `Bash` tool call aborts the turn with
        // `unsupported tool: bash` before it ever runs.
        for name in ["shell", "Shell", "bash", "Bash"] {
            let tool = tool_placeholder(name, "call-1").unwrap().tool;
            assert!(
                matches!(tool, Some(pb::tool_call::Tool::ShellToolCall(_))),
                "{name} should render as a Shell tool"
            );
        }
    }

    #[test]
    fn unrenderable_local_tools_use_the_generic_card() {
        for name in [
            "ReadTodos",
            "report_bug",
            "BlameByFilePath",
            "createGoal",
            "UpdateGoal",
        ] {
            let tool = tool_placeholder(name, "call-1").unwrap().tool;
            assert!(
                matches!(
                    tool,
                    Some(pb::tool_call::Tool::FetchCloudAgentDataToolCall(_))
                ),
                "{name} must not use a variant Cursor cannot render"
            );
        }
    }

    #[test]
    fn tools_cursor_already_renders_keep_their_own_variants() {
        let cases = [
            ("SendFinalSummary", "summary"),
            ("SetActiveBranch", "branch"),
            ("FetchCloudAgentData", "cloud"),
            ("UpdateCurrentStep", "step"),
            ("TodoWrite", "todos"),
            ("Reflect", "reflect"),
        ];
        for (name, label) in cases {
            let tool = tool_placeholder(name, "call-1").unwrap().tool;
            let got = match tool {
                Some(pb::tool_call::Tool::SendFinalSummaryToolCall(_)) => "summary",
                Some(pb::tool_call::Tool::SetActiveBranchToolCall(_)) => "branch",
                Some(pb::tool_call::Tool::FetchCloudAgentDataToolCall(_)) => "cloud",
                Some(pb::tool_call::Tool::CommunicateUpdateToolCall(_)) => "step",
                Some(pb::tool_call::Tool::UpdateTodosToolCall(_)) => "todos",
                Some(pb::tool_call::Tool::ReflectToolCall(_)) => "reflect",
                _ => "other",
            };
            assert_eq!(got, label, "{name} changed variant");
        }
    }

    #[test]
    fn write_shell_stdin_parses_a_numeric_string_id() {
        let call = ToolCall {
            index: 0,
            call_id: "stdin".into(),
            model_call_id: "stdin".into(),
            name: "WriteShellStdin".into(),
            arguments_text: String::new(),
            arguments: json!({"shell_id": "4242", "chars": "y\n"}),
            argument_error: None,
        };
        let rendered = render_tool_call(&call, false).unwrap();
        let Some(pb::tool_call::Tool::WriteShellStdinToolCall(tool)) = rendered.tool else {
            panic!("expected WriteShellStdin");
        };
        assert_eq!(tool.args.unwrap().shell_id, 4242);
    }

    #[test]
    fn write_shell_stdin_card_shows_the_text_alias_the_exec_writes() {
        // The exec accepts chars|text|input. The card read only `chars`, so a
        // `text` call wrote to the shell while the bubble showed no input.
        for (field, value) in [("chars", "y\n"), ("text", "yes\n"), ("input", "ok\n")] {
            let mut arguments = json!({ "shell_id": 7 });
            arguments[field] = json!(value);
            let call = sample_call("WriteShellStdin", arguments);
            let rendered = render_tool_call(&call, false).unwrap();
            let Some(pb::tool_call::Tool::WriteShellStdinToolCall(tool)) = rendered.tool else {
                panic!("expected WriteShellStdin");
            };
            assert_eq!(tool.args.unwrap().chars, value, "{field}");
        }
    }

    fn sample_call(name: &str, arguments: serde_json::Value) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: name.into(),
            arguments_text: String::new(),
            arguments,
            argument_error: None,
        }
    }

    #[test]
    fn call_mcp_tool_card_sets_the_server_on_the_name_fields() {
        let rendered = render_tool_call(
            &sample_call(
                "CallMcpTool",
                json!({
                    "server": "cursor-ide-browser",
                    "toolName": "browser_navigate",
                    "arguments": {"url": "https://example.com"}
                }),
            ),
            false,
        )
        .unwrap();
        let Some(pb::tool_call::Tool::McpToolCall(tool)) = rendered.tool else {
            panic!("expected an MCP card");
        };
        let args = tool.args.unwrap();
        assert_eq!(args.name, "browser_navigate");
        assert_eq!(args.tool_name, "browser_navigate");
        assert_eq!(args.provider_identifier, "cursor-ide-browser");
        assert_eq!(args.server_identifier, "cursor-ide-browser");

        let aliased = render_tool_call(
            &sample_call(
                "CallMcpTool",
                json!({
                    "serverName": "cursor-ide-browser",
                    "tool_name": "browser_navigate"
                }),
            ),
            false,
        )
        .unwrap();
        let Some(pb::tool_call::Tool::McpToolCall(tool)) = aliased.tool else {
            panic!("expected an MCP card");
        };
        let args = tool.args.unwrap();
        assert_eq!(args.name, "browser_navigate");
        assert_eq!(args.tool_name, "browser_navigate");
        assert_eq!(args.provider_identifier, "cursor-ide-browser");
        assert_eq!(args.server_identifier, "cursor-ide-browser");
    }

    #[test]
    fn grep_card_args_match_the_native_defaults() {
        let workspace = r"C:\flash\testbed";
        let rendered = super::render_tool_call_with(
            &sample_call(
                "Grep",
                json!({
                    "pattern": "hello",
                    "glob": "*.mjs",
                    "head_limit": 5,
                    "-C": 2
                }),
            ),
            false,
            workspace,
            "",
        )
        .unwrap();
        let Some(pb::tool_call::Tool::GrepToolCall(tool)) = rendered.tool else {
            panic!("expected a grep card");
        };
        let args = tool.args.unwrap();
        assert_eq!(args.pattern, "hello");
        assert_eq!(args.path.as_deref(), Some(workspace));
        assert_eq!(args.case_insensitive, Some(false));
        assert_eq!(args.multiline, Some(false));
        assert_eq!(args.offset, Some(0));
        assert_eq!(args.output_mode.as_deref(), Some("content"));
        assert_eq!(args.glob.as_deref(), Some("*.mjs"));
        assert_eq!(args.head_limit, Some(5));
        assert_eq!(args.context, Some(2));
        assert!(args.context_before.is_none());
        assert!(args.context_after.is_none());
    }
}
