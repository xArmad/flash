//! Encodes Tool calls as Cursor InteractionQuery messages.
use serde_json::Value;

use crate::{cursor::protocol::proto::agent::v1 as pb, model::ToolCall, Error, Result};

pub fn tool_query(id: u32, call: &ToolCall) -> Result<pb::AgentServerMessage> {
    use pb::interaction_query::Query;
    let string = |name: &str| {
        call.arguments
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| Error::Protocol(format!("{} is missing {name}", call.name)))
    };
    // Claude 系模型常按 Claude Code 习惯输出别名参数(如 query),逐个回退兼容。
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
    let query = match normalized(&call.name).as_str() {
        "askquestion" => Query::AskQuestionInteractionQuery(pb::AskQuestionInteractionQuery {
            args: Some(ask_question_args(call)?),
            tool_call_id: call.call_id.clone(),
        }),
        "websearch" => Query::WebSearchRequestQuery(pb::WebSearchRequestQuery {
            args: Some(pb::WebSearchArgs {
                search_term: string_aliased(&["search_term", "query"])?,
                tool_call_id: call.call_id.clone(),
            }),
        }),
        "webfetch" => Query::WebFetchRequestQuery(pb::WebFetchRequestQuery {
            args: Some(pb::WebFetchArgs {
                url: string("url")?,
                tool_call_id: call.call_id.clone(),
            }),
            skip_approval: false,
            smart_mode_approval: smart_mode_approval(
                call,
                "requestSmartModeApproval",
                "smartModeBlockReason",
            )?,
        }),
        "switchmode" => Query::SwitchModeRequestQuery(pb::SwitchModeRequestQuery {
            args: Some(pb::SwitchModeArgs {
                target_mode_id: string("target_mode_id")?,
                explanation: optional_string("explanation"),
                tool_call_id: call.call_id.clone(),
            }),
        }),
        "createplan" => Query::CreatePlanRequestQuery(pb::CreatePlanRequestQuery {
            args: Some(pb::CreatePlanArgs {
                plan: string("plan")?,
                todos: crate::cursor::tools::tool_call_result::todo_items(&call.arguments),
                overview: string("overview")?,
                name: optional_string("name").unwrap_or_default(),
                is_project: crate::cursor::tools::tool_call_result::plan_is_project(&call.arguments),
                phases: crate::cursor::tools::tool_call_result::plan_phases(&call.arguments),
            }),
            tool_call_id: call.call_id.clone(),
        }),
        "generateimage" => Query::GenerateImageRequestQuery(pb::GenerateImageRequestQuery {
            args: Some(pb::GenerateImageArgs {
                description: string("description")?,
                file_path: optional_string("filename"),
                reference_image_paths: call
                    .arguments
                    .get("reference_image_paths")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                aspect_ratio: optional_string("aspect_ratio"),
            }),
            tool_call_id: call.call_id.clone(),
        }),
        "callmcptool"
            if optional_string("toolName").is_some_and(|tool| normalized(&tool) == "mcpauth") =>
        {
            Query::McpAuthRequestQuery(pb::McpAuthRequestQuery {
                args: Some(pb::McpAuthArgs {
                    server_identifier: string("server")?,
                    tool_call_id: call.call_id.clone(),
                }),
            })
        }
        other => {
            return Err(Error::Protocol(format!(
                "tool {other} is not an InteractionQuery"
            )))
        }
    };
    Ok(pb::AgentServerMessage {
        ttft_breakdown: None,
        message: Some(pb::agent_server_message::Message::InteractionQuery(
            pb::InteractionQuery {
                id,
                query: Some(query),
            },
        )),
    })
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

/// The dialog and the chat card both use this. DeepSeek sends `question`
/// instead of `prompt`, and options with `description` and no `id`. Those
/// used to fail and the stream showed a cursor-byok-compat error card.
/// A missing label uses `description`. A missing option id is a slug of the label.
pub(crate) fn ask_question_args(call: &ToolCall) -> Result<pb::AskQuestionArgs> {
    let questions = call
        .arguments
        .get("questions")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|question| -> Result<_> {
            let required = |name: &str| {
                question
                    .get(name)
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .ok_or_else(|| Error::Protocol(format!("question is missing {name}")))
            };
            let prompt = question
                .get("prompt")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .or_else(|| {
                    question
                        .get("question")
                        .and_then(Value::as_str)
                        .filter(|value| !value.is_empty())
                })
                .map(str::to_string)
                .ok_or_else(|| Error::Protocol("question is missing prompt".into()))?;
            let mut used_ids = std::collections::HashSet::new();
            let mut options = Vec::new();
            for option in question
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let label = option
                    .get("label")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .or_else(|| {
                        option
                            .get("description")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                    })
                    .map(str::to_string)
                    .ok_or_else(|| Error::Protocol("question option is missing label".into()))?;
                let explicit = option
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|value| !value.trim().is_empty());
                options.push(pb::ask_question_args::Option {
                    id: unique_option_id(explicit, &label, &mut used_ids),
                    label,
                });
            }
            Ok(pb::ask_question_args::Question {
                id: required("id")?,
                prompt,
                options,
                allow_multiple: question
                    .get("allow_multiple")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(pb::AskQuestionArgs {
        title: call
            .arguments
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        questions,
        run_async: false,
        async_original_tool_call_id: String::new(),
    })
}

fn unique_option_id(
    explicit: Option<&str>,
    label: &str,
    used: &mut std::collections::HashSet<String>,
) -> String {
    let base = explicit
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| option_slug(label));
    let mut id = base.clone();
    let mut suffix = 2u32;
    while !used.insert(id.clone()) {
        id = format!("{base}-{suffix}");
        suffix += 1;
    }
    id
}

fn option_slug(label: &str) -> String {
    let mut slug = String::new();
    let mut dash = false;
    for character in label.chars() {
        if character.is_ascii_alphanumeric() {
            slug.push(character.to_ascii_lowercase());
            dash = false;
        } else if !slug.is_empty() && !dash {
            slug.push('-');
            dash = true;
        }
    }
    if slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        "option".to_string()
    } else {
        slug
    }
}

fn normalized(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::tool_query;
    use crate::cursor::protocol::proto::agent::v1 as pb;
    use crate::model::ToolCall;

    #[test]
    fn web_search_accepts_query_as_search_term_alias() {
        // Claude 系模型常按 Claude Code 习惯发送 query 而非 search_term,
        // 交互查询编码必须接受别名,而不是报 `WebSearch is missing search_term`。
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "WebSearch".into(),
            arguments_text: String::new(),
            arguments: json!({ "query": "lmarena leaderboard" }),
            argument_error: None,
        };
        let message = tool_query(1, &call).unwrap();
        let Some(pb::agent_server_message::Message::InteractionQuery(query)) = message.message
        else {
            panic!("expected an InteractionQuery");
        };
        let Some(pb::interaction_query::Query::WebSearchRequestQuery(request)) = query.query else {
            panic!("expected a WebSearchRequestQuery");
        };
        assert_eq!(request.args.unwrap().search_term, "lmarena leaderboard");
    }

    #[test]
    fn create_plan_keeps_status_project_and_phases() {
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "CreatePlan".into(),
            arguments_text: String::new(),
            arguments: json!({
                "plan": "do it",
                "overview": "short",
                "name": "Meter",
                "is_project": true,
                "todos": [{"id": "a", "content": "limit", "status": "in_progress"}],
                "phases": [{"name": "Build", "todos": [{"id": "b", "content": "ship", "status": "pending"}]}]
            }),
            argument_error: None,
        };
        let message = tool_query(1, &call).unwrap();
        let Some(pb::agent_server_message::Message::InteractionQuery(query)) = message.message
        else {
            panic!("expected an InteractionQuery");
        };
        let Some(pb::interaction_query::Query::CreatePlanRequestQuery(request)) = query.query else {
            panic!("expected CreatePlanRequestQuery");
        };
        let args = request.args.unwrap();
        assert!(args.is_project);
        assert_eq!(args.todos[0].status, pb::TodoStatus::InProgress as i32);
        assert!(args.todos[0].created_at > 0);
        assert_eq!(args.phases[0].name, "Build");
        assert_eq!(args.phases[0].todos[0].content, "ship");
    }

    #[test]
    fn ask_question_accepts_question_and_description_without_option_ids() {
        let call = ToolCall {
            index: 0,
            call_id: "call-1".into(),
            model_call_id: "model-1".into(),
            name: "AskQuestion".into(),
            arguments_text: String::new(),
            arguments: json!({
                "questions": [{
                    "id": "q1",
                    "question": "Which page?",
                    "options": [
                        {"description": "Home page"},
                        {"label": "Home page"},
                        {"id": "keep", "label": "Keep this", "description": "ignored"}
                    ]
                }]
            }),
            argument_error: None,
        };
        let message = tool_query(1, &call).unwrap();
        let Some(pb::agent_server_message::Message::InteractionQuery(query)) = message.message
        else {
            panic!("expected an InteractionQuery");
        };
        let Some(pb::interaction_query::Query::AskQuestionInteractionQuery(request)) = query.query
        else {
            panic!("expected AskQuestionInteractionQuery");
        };
        let question = &request.args.unwrap().questions[0];
        assert_eq!(question.prompt, "Which page?");
        assert_eq!(question.options[0].id, "home-page");
        assert_eq!(question.options[0].label, "Home page");
        assert_eq!(question.options[1].id, "home-page-2");
        assert_eq!(question.options[1].label, "Home page");
        assert_eq!(question.options[2].id, "keep");
        assert_eq!(question.options[2].label, "Keep this");
    }
}
