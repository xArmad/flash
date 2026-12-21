//! The native Task tool's model menu.
//!
//! Cursor builds its own Task description with Cursor-hosted model names. The
//! native byok route must replace that section with the configured Flash rows,
//! and add the effort argument Cursor's own Task schema does not have. The
//! parent's `ExecContext::prepare_call` resolves the chosen row + effort into a
//! model string; this module only shapes the prompt the parent sees.

use serde_json::{json, Value};

use crate::model::TaskModel;

use super::Protocol;

const LEGACY_MODEL_MARKERS: &[&str] = &[
    "Subagent model",
    "If the user explicitly asks for the model",
];

/// Paragraphs Cursor places after its model section. The live wording uses
/// the first-person sentence, while the older static Task prompt uses the
/// heading; either one must survive the replacement.
const TRAILING_GUIDANCE_MARKERS: &[&str] = &[
    "\n\nBackground agents",
    "\n\nWhen an agent runs in the background",
];

pub(crate) fn shape_task_tools(
    protocol: Protocol,
    body: &mut Value,
    models: Option<&[TaskModel]>,
) {
    let Some(models) = models else {
        return;
    };
    let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
        return;
    };
    let mut index = 0;
    while index < tools.len() {
        if !is_task(protocol, &tools[index]) {
            index += 1;
            continue;
        }
        if models.is_empty() {
            tools.remove(index);
            continue;
        }
        if let Some(description) = task_description(protocol, &mut tools[index]) {
            shape_description(description, models);
        }
        if let Some(schema) = task_schema(protocol, &mut tools[index]) {
            shape_schema(schema, models);
        }
        index += 1;
    }
}

fn is_task(protocol: Protocol, tool: &Value) -> bool {
    match protocol {
        Protocol::Messages | Protocol::Responses => tool
            .get("name")
            .and_then(Value::as_str)
            .is_some_and(|name| name.eq_ignore_ascii_case("Task")),
        Protocol::Chat => tool
            .get("function")
            .and_then(|function| function.get("name"))
            .and_then(Value::as_str)
            .is_some_and(|name| name.eq_ignore_ascii_case("Task")),
    }
}

fn task_description(protocol: Protocol, tool: &mut Value) -> Option<&mut Value> {
    match protocol {
        Protocol::Messages | Protocol::Responses => {
            tool.as_object_mut()?.get_mut("description")
        }
        Protocol::Chat => tool
            .get_mut("function")
            .and_then(Value::as_object_mut)?
            .get_mut("description"),
    }
}

fn task_schema(protocol: Protocol, tool: &mut Value) -> Option<&mut Value> {
    match protocol {
        Protocol::Messages => tool
            .as_object_mut()?
            .get_mut("input_schema"),
        Protocol::Responses => tool.as_object_mut()?.get_mut("parameters"),
        Protocol::Chat => tool
            .get_mut("function")
            .and_then(Value::as_object_mut)?
            .get_mut("parameters"),
    }
}

fn shape_description(description: &mut Value, models: &[TaskModel]) {
    let original = description.as_str().unwrap_or_default();
    let (prefix, trailing) = split_legacy_model_section(original);
    let mut clean = prefix.trim_end().to_string();
    // A description without the marker is still safe: append the only menu the
    // parent may use. This is the path for a future Cursor wording change.
    if !clean.is_empty() {
        clean.push_str("\n\n");
    }
    clean.push_str(&crate::model::menu(models));
    if let Some(trailing) = trailing {
        let trailing = trailing.trim_start();
        if !trailing.is_empty() {
            clean.push_str("\n\n");
            clean.push_str(trailing);
        }
    }
    *description = Value::String(clean);
}

fn shape_schema(schema: &mut Value, models: &[TaskModel]) {
    let Some(object) = schema.as_object_mut() else {
        return;
    };
    let Some(properties) = object
        .entry("properties")
        .or_insert_with(|| json!({}))
        .as_object_mut()
    else {
        return;
    };

    // One enum value per row *and effort*, because the Task `model` string is
    // the only channel that reaches the child. `inherit` keeps the parent's
    // model and level.
    let mut model_slugs: Vec<String> = models
        .iter()
        .flat_map(|model| model.slugs())
        .collect();
    model_slugs.push("inherit".into());
    let labels: Vec<String> = models
        .iter()
        .map(|model| {
            format!(
                "{} ({})",
                model.display_name,
                model
                    .slugs()
                    .iter()
                    .map(|slug| format!("`{slug}`"))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })
        .collect();
    properties.insert(
        "model".into(),
        json!({
            "type": "string",
            "enum": model_slugs,
            "description": format!(
                "Optional configured Flash subagent slug. The slug carries the reasoning level. Choose one of: {}. Use `inherit` or omit `model` to inherit the parent model and its level. Do not use Cursor's native model names.",
                labels.join("; ")
            ),
        }),
    );

    // A separate `effort` argument is not something Cursor forwards: the Task
    // args schema has no such field, so a value here would be dropped before
    // the child's RunInference request. Its slugs carry the level instead.
    properties.remove("effort");
}

/// Split the old model section from any paragraph that follows it. Keep the
/// trailing guidance separate so the configured menu can be inserted between
/// the two instead of replacing the guidance. A future Cursor wording may
/// omit the legacy model marker entirely; the trailing guidance still has to
/// stay behind the menu.
fn split_legacy_model_section(description: &str) -> (&str, Option<&str>) {
    let legacy = LEGACY_MODEL_MARKERS
        .iter()
        .filter_map(|marker| description.find(marker))
        .min();
    let search_from = legacy.unwrap_or(0);
    let trailing = TRAILING_GUIDANCE_MARKERS
        .iter()
        .filter_map(|marker| description[search_from..].find(marker))
        .min()
        .map(|offset| search_from + offset);
    match (legacy, trailing) {
        (Some(start), Some(trailing)) => (&description[..start], Some(&description[trailing..])),
        (Some(start), None) => (&description[..start], None),
        (None, Some(trailing)) => (&description[..trailing], Some(&description[trailing..])),
        (None, None) => (description, None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ModelConfig, ModelType};

    fn task_model(hash: &str, display: &str, model_id: &str, kind: ModelType) -> TaskModel {
        TaskModel::from_config(&ModelConfig {
            model_hash: hash.into(),
            sort_order: 1,
            display_name: display.into(),
            group_name: None,
            hidden: false,
            model_type: kind,
            base_url: "http://127.0.0.1:8771".into(),
            use_full_url: false,
            api_key: "key".into(),
            tooltip_data: String::new(),
            model_id: model_id.into(),
            reasoning_effort: None,
            openai_endpoint: String::new(),
            openai_extra_params_enabled: false,
            openai_extra_params: json!({}),
            custom_headers_enabled: false,
            custom_headers: json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: json!({}),
            context_window_tokens: Some(1_000_000),
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: Some("xhigh".into()),
            thinking_budget_tokens: None,
            reasoning_levels_json: if matches!(kind, ModelType::Anthropic) {
                crate::model::published::claude()
            } else {
                crate::model::published::opencode_flash()
            },
            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        })
        .unwrap()
    }

    fn models() -> Vec<TaskModel> {
        vec![
            task_model(
                "cf52766f70c2efd6",
                "Fable 5.2",
                "claude-fable-5-2",
                ModelType::Anthropic,
            ),
            task_model(
                "fba68fed6b7e9ef8",
                "Opus 5.5",
                "claude-opus-5-5",
                ModelType::Anthropic,
            ),
            task_model(
                "2d8a5bfb585a2eb4",
                "DeepSeek V4.1 Flash",
                "deepseek-v4.1-flash",
                ModelType::OpenAi,
            ),
        ]
    }

    fn native_task_body() -> Value {
        json!({
            "tools": [{
                "name": "Task",
                "description": "Launch an agent.\n\nSubagent model\n\n- inherit\n- claude-opus-5-thinking-high\n- composer-2.5-fast\n- cursor-grok-4.5-low\n\nBackground agents\n\nDone.",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "description": {"type": "string"},
                        "model": {"type": "string"}
                    }
                }
            }]
        })
    }

    #[test]
    fn native_task_menu_replaces_cursor_models_with_effort_slugs() {
        let mut body = native_task_body();
        shape_task_tools(Protocol::Messages, &mut body, Some(&models()));
        let task = &body["tools"][0];
        let description = task["description"].as_str().unwrap();
        assert!(description.contains("Fable 5.2"));
        assert!(description.contains("Opus 5.5"));
        assert!(description.contains("DeepSeek V4.1 Flash"));
        assert!(!description.contains("claude-opus-5-thinking-high"));
        assert!(!description.contains("composer-2.5-fast"));
        assert!(!description.contains("cursor-grok"));
        assert!(!description.contains("gpt-5.6"));
        assert!(description.ends_with("Background agents\n\nDone."));
        assert!(
            description.find("Fable 5.2").unwrap()
                < description.find("Background agents").unwrap()
        );

        let properties = &task["input_schema"]["properties"];
        let model = properties["model"]["enum"].as_array().unwrap();
        // Every level is an exact, resolvable Task model slug.
        for expected in [
            "cf52766f70c2efd6-1m-low",
            "cf52766f70c2efd6-1m-medium",
            "cf52766f70c2efd6-1m-high",
            "cf52766f70c2efd6-1m-xhigh",
            "cf52766f70c2efd6-1m-max",
            "2d8a5bfb585a2eb4-1m-off",
            "2d8a5bfb585a2eb4-1m-low",
            "2d8a5bfb585a2eb4-1m-high",
            "2d8a5bfb585a2eb4-1m-max",
            "inherit",
        ] {
            assert!(
                model.iter().any(|slug| slug == expected),
                "{expected} missing from {model:?}"
            );
        }
        // A Claude row never offers off: Anthropic refuses that value.
        assert!(!model.iter().any(|slug| slug == "cf52766f70c2efd6-1m-off"));
        assert_eq!(properties["model"]["type"], "string");
        // A separate effort argument is dropped by Cursor before the child's
        // request, so it is not offered.
        assert!(properties.get("effort").is_none(), "{properties}");
    }

    #[test]
    fn markerless_trailing_guidance_stays_after_the_menu() {
        let mut body = native_task_body();
        body["tools"][0]["description"] =
            json!("Launch an agent.\n\nBackground agents\n\nDone.");
        shape_task_tools(Protocol::Messages, &mut body, Some(&models()));
        let description = body["tools"][0]["description"].as_str().unwrap();
        assert!(description.ends_with("Background agents\n\nDone."));
        assert!(
            description.find("Fable 5.2").unwrap()
                < description.find("Background agents").unwrap()
        );
    }

    #[test]
    fn empty_flash_catalog_removes_task_instead_of_leaving_cursor_models() {
        let mut body = native_task_body();
        shape_task_tools(Protocol::Messages, &mut body, Some(&[]));
        assert!(body["tools"].as_array().unwrap().is_empty());
    }

    #[test]
    fn cursor_generated_single_model_menu_is_replaced_by_the_full_catalog() {
        let mut body = json!({
            "tools": [{
                "name": "Task",
                "description": "Launch a new agent.\n\nIf the user explicitly asks for the model of a subagent/task, you may ONLY use model slugs from this list:\n- fba68fed6b7e9ef8\n\nIf the user isn't asking for a specific version, prefer the latest version of the model family.\n\nIMPORTANT: If the user requests a model that is NOT in the list above, do NOT substitute a different model or guess.\n\nWhen speaking to the USER about which model you selected, do not use the kebab-case model names.\n\nWhen an agent runs in the background, you will be automatically notified when it completes after you end your own turn. Continue with other work or end your turn instead.",
                "input_schema": {
                    "type": "object",
                    "properties": {
                        "description": {"type": "string"},
                        "model": {
                            "description": "Optional model slug for this agent.",
                            "type": "string"
                        }
                    }
                }
            }]
        });
        shape_task_tools(Protocol::Messages, &mut body, Some(&models()));
        let task = &body["tools"][0];
        let description = task["description"].as_str().unwrap();
        assert!(description.contains("Fable 5.2"));
        assert!(description.contains("Opus 5.5"));
        assert!(description.contains("DeepSeek V4.1 Flash"));
        assert!(!description.contains("ONLY use model slugs"));
        assert!(description.ends_with(
            "When an agent runs in the background, you will be automatically notified when it completes after you end your own turn. Continue with other work or end your turn instead."
        ));
        assert!(
            description.find("Fable 5.2").unwrap()
                < description.find("When an agent runs in the background").unwrap()
        );
        let properties = &task["input_schema"]["properties"];
        let model = properties["model"]["enum"].as_array().unwrap();
        assert!(model.iter().any(|slug| slug == "cf52766f70c2efd6-1m-medium"));
        assert!(model.iter().any(|slug| slug == "2d8a5bfb585a2eb4-1m-max"));
        assert!(model.iter().any(|slug| slug == "inherit"));
        assert!(properties.get("effort").is_none());
    }

    #[test]
    fn chat_wrapper_is_shaped_too() {
        let mut body = json!({
            "tools": [{
                "type": "function",
                "function": {
                    "name": "Task",
                    "description": "Subagent model\n- composer-2.5-fast",
                    "parameters": {"type": "object", "properties": {}}
                }
            }]
        });
        shape_task_tools(Protocol::Chat, &mut body, Some(&models()));
        let function = &body["tools"][0]["function"];
        assert!(!function["description"]
            .as_str()
            .unwrap()
            .contains("composer"));
        assert!(function["parameters"]["properties"]["model"]["enum"].is_array());
        assert!(function["parameters"]["properties"].get("effort").is_none());
    }
}
