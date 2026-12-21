//! Tracks running Tool executions and coordinates cancellation and cleanup.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
};

use tokio::sync::Mutex;

use crate::{cursor::protocol::proto::agent::v1 as pb, model::ToolCall, Error, Result};

use super::edit::EditWrite;

#[derive(Clone, Default)]
pub struct CursorToolRuntime {
    next_id: Arc<AtomicU32>,
    execs: Arc<Mutex<HashMap<u32, PendingExec>>>,
    interactions: Arc<Mutex<HashMap<u32, PendingInteraction>>>,
    completed: Arc<Mutex<HashMap<u32, String>>>,
    interrupted: Arc<Mutex<HashSet<u32>>>,
}

pub(crate) struct PendingExec {
    pub call: ToolCall,
    pub context: ExecContext,
    pub started_at_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub stage: ExecStage,
}

pub(crate) enum ExecStage {
    Direct,
    DynamicMcp(pb::McpToolDefinition),
    EditRead,
    EditWrite(EditWrite),
}

#[derive(Clone, Debug, Default)]
pub struct ExecContext {
    pub conversation_id: String,
    pub root_conversation_id: String,
    pub default_subagent_model: String,
    /// The configured Flash rows the native Task tool may launch. Empty on
    /// code paths that do not own a Cursor Task prompt.
    pub task_models: Vec<crate::model::TaskModel>,
    /// Cursor's per-type overrides keyed by the normalized `subagent_type`.
    /// `subagent_model` stays the first-entry fallback for a request that
    /// names no type.
    pub subagent_overrides: BTreeMap<String, SubagentModel>,
    pub subagent_model: Option<SubagentModel>,
    pub allow_subagents: bool,
    pub subagents_disabled: bool,
    pub terminals_folder: String,
    /// First workspace path from the Cursor request, when the client sent one.
    /// Local tools resolve relative paths against this instead of the process cwd.
    pub workspace_path: String,
    pub admin_command_denylist: Vec<String>,
    pub mcp_routes: HashMap<(String, String), McpRoute>,
}

#[derive(Clone, Debug)]
pub struct McpRoute {
    pub name: String,
    pub provider_identifier: String,
    pub tool_name: String,
    pub description: String,
}

#[derive(Clone, Debug)]
pub enum SubagentModel {
    Model(String),
    Disabled,
}

impl ExecContext {
    pub fn task_disabled(&self, call: &ToolCall) -> bool {
        if !call.name.eq_ignore_ascii_case("Task") {
            return false;
        }
        if let Some(model) = self.subagent_override(call) {
            return matches!(model, SubagentModel::Disabled);
        }
        self.subagents_disabled || matches!(self.subagent_model, Some(SubagentModel::Disabled))
    }

    pub fn prepare_call(&self, call: &ToolCall) -> Result<ToolCall> {
        if !call.name.eq_ignore_ascii_case("Task") {
            return Ok(call.clone());
        }
        let arguments = call
            .arguments
            .as_object()
            .ok_or_else(|| Error::Protocol("Task arguments must be a JSON object".into()))?;
        let subagent_type = arguments
            .get("subagent_type")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("generalPurpose");
        if self.task_disabled(call) {
            return Ok(call.clone());
        }
        // A model named on the call wins over Cursor's per-type setting. The
        // Flash slot stamps the parent chat's model here when the model left
        // it blank (`taskArguments` in bridge/pi-slot.mjs), so a subagent
        // started from a Claude chat stays on Claude. Owner 2026-10-28: a
        // Claude chat's Task ran on DeepSeek; flash-slot.log shows
        // `task-model ... model=claude-sonnet-5-5` and then every child request
        // as `model=deepseek-v4.1-flash`, because Cursor's explicit
        // generalPurpose setting replaced the stamped model here. A disabled
        // type is still refused above.
        let named = arguments
            .get("model")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|model| !model.is_empty() && !model.eq_ignore_ascii_case("inherit"))
            .map(str::to_string);
        let model = match (named, self.subagent_override(call)) {
            (Some(model), _) => model,
            (None, Some(SubagentModel::Model(model))) => model.clone(),
            (None, Some(SubagentModel::Disabled)) => {
                unreachable!("disabled Task returned above")
            }
            (None, None) => match &self.subagent_model {
                Some(SubagentModel::Model(model)) => model.clone(),
                Some(SubagentModel::Disabled) => unreachable!("disabled Task returned above"),
                None => self.default_subagent_model.clone(),
            },
        };
        if model.is_empty() {
            return Err(Error::Protocol(format!(
                "Task subagent type {subagent_type} has no model"
            )));
        }
        let requested_effort = arguments
            .get("effort")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .filter(|effort| !effort.is_empty());
        let configured = crate::model::find(&self.task_models, &model);
        // A slug from the catalogue already names its level; a separate
        // `effort` argument is what the tool schema used to offer, and keeping
        // it working means an old parent's call still lands on the right level.
        let slug_effort = crate::model::split_task_variant(&model).1;
        let requested_effort = requested_effort.or(slug_effort);
        let model = match requested_effort {
            Some(effort) => {
                if let Some(configured) = configured {
                    if !configured.accepts(&effort) {
                        return Err(Error::Protocol(format!(
                            "Task effort {effort} is not available for {}; use one of: {}",
                            configured.display_name,
                            configured.efforts.join(", ")
                        )));
                    }
                }
                crate::model::task_variant(&model, &effort, configured)
            }
            // Choosing a concrete child model without an effort must use
            // that model's default, not inherit the parent's effort. A bare
            // hash let a parent running at `max` force every child to max
            // even when the child row's catalog default is `off`.
            None => match configured {
                Some(configured) => crate::model::task_variant(
                    &model,
                    &configured.default_effort,
                    Some(configured),
                ),
                None => model,
            },
        };
        let mut prepared = call.clone();
        let arguments = prepared
            .arguments
            .as_object_mut()
            .expect("Task arguments were validated");
        arguments.remove("effort");
        arguments.insert("model".into(), serde_json::Value::String(model));
        Ok(prepared)
    }

    /// The override for this call's own `subagent_type`, not the first entry
    /// in Cursor's list. A list that disables explore while generalPurpose
    /// inherits must not let explore run, and must not put generalPurpose's
    /// model on an explicit explore subagent.
    fn subagent_override(&self, call: &ToolCall) -> Option<&SubagentModel> {
        self.subagent_overrides
            .get(&subagent_key(subagent_type(call)))
    }
}

fn subagent_type(call: &ToolCall) -> &str {
    call.arguments
        .get("subagent_type")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("generalPurpose")
}

/// "generalPurpose", "general_purpose", and "GeneralPurpose" are the same
/// type to Cursor's Task tool.
pub(crate) fn subagent_key(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(crate) struct PendingInteraction {
    pub call: ToolCall,
    pub started_at_ms: u64,
}

impl CursorToolRuntime {
    pub(crate) fn next_run(&self) -> Self {
        Self {
            next_id: self.next_id.clone(),
            execs: Arc::new(Mutex::new(HashMap::new())),
            interactions: Arc::new(Mutex::new(HashMap::new())),
            completed: Arc::new(Mutex::new(HashMap::new())),
            interrupted: self.interrupted.clone(),
        }
    }

    pub async fn reserve_exec(&self, call: &ToolCall, context: &ExecContext) -> Result<u32> {
        self.reserve_exec_stage(call, context, ExecStage::Direct, None)
            .await
    }

    pub(crate) async fn reserve_dynamic_mcp(
        &self,
        call: &ToolCall,
        context: &ExecContext,
        definition: &pb::McpToolDefinition,
    ) -> Result<u32> {
        self.reserve_exec_stage(
            call,
            context,
            ExecStage::DynamicMcp(definition.clone()),
            None,
        )
        .await
    }

    pub(crate) async fn reserve_edit_read(
        &self,
        call: &ToolCall,
        context: &ExecContext,
    ) -> Result<u32> {
        self.reserve_exec_stage(call, context, ExecStage::EditRead, None)
            .await
    }

    pub(crate) async fn reserve_edit_write(
        &self,
        call: &ToolCall,
        context: &ExecContext,
        write: EditWrite,
        started_at_ms: u64,
    ) -> Result<u32> {
        self.reserve_exec_stage(
            call,
            context,
            ExecStage::EditWrite(write),
            Some(started_at_ms),
        )
        .await
    }

    async fn reserve_exec_stage(
        &self,
        call: &ToolCall,
        context: &ExecContext,
        stage: ExecStage,
        started_at_ms: Option<u64>,
    ) -> Result<u32> {
        let id = self.next_id()?;
        self.execs.lock().await.insert(
            id,
            PendingExec {
                call: call.clone(),
                context: context.clone(),
                started_at_ms: started_at_ms.unwrap_or_else(now_ms),
                stdout: String::new(),
                stderr: String::new(),
                stage,
            },
        );
        Ok(id)
    }

    pub async fn reserve_interaction(&self, call: &ToolCall) -> Result<u32> {
        let id = self.next_id()?;
        self.interactions.lock().await.insert(
            id,
            PendingInteraction {
                call: call.clone(),
                started_at_ms: now_ms(),
            },
        );
        Ok(id)
    }

    pub async fn exec_call(&self, id: u32) -> Option<ToolCall> {
        self.execs
            .lock()
            .await
            .get(&id)
            .map(|entry| entry.call.clone())
    }

    pub async fn append_stdout(&self, id: u32, data: &str) -> bool {
        let mut entries = self.execs.lock().await;
        let Some(entry) = entries.get_mut(&id) else {
            return false;
        };
        entry.stdout.push_str(data);
        true
    }

    pub async fn append_stderr(&self, id: u32, data: &str) -> bool {
        let mut entries = self.execs.lock().await;
        let Some(entry) = entries.get_mut(&id) else {
            return false;
        };
        entry.stderr.push_str(data);
        true
    }

    pub(crate) async fn take_exec(&self, id: u32) -> Option<PendingExec> {
        let pending = self.execs.lock().await.remove(&id);
        if let Some(pending) = &pending {
            self.completed
                .lock()
                .await
                .insert(id, pending.call.call_id.clone());
        }
        pending
    }

    pub(crate) async fn take_interaction(&self, id: u32) -> Option<PendingInteraction> {
        let pending = self.interactions.lock().await.remove(&id);
        if let Some(pending) = &pending {
            self.completed
                .lock()
                .await
                .insert(id, pending.call.call_id.clone());
        }
        pending
    }

    pub async fn completed_call(&self, id: u32) -> Option<String> {
        self.completed.lock().await.get(&id).cloned()
    }

    pub async fn is_interrupted(&self, id: u32) -> bool {
        self.interrupted.lock().await.contains(&id)
    }

    pub async fn clear_completed(&self) {
        self.completed.lock().await.clear();
    }

    pub async fn discard_exec(&self, id: u32) {
        self.execs.lock().await.remove(&id);
    }

    pub async fn discard_interaction(&self, id: u32) {
        self.interactions.lock().await.remove(&id);
    }

    pub async fn drain_running(&self) -> Vec<u32> {
        let mut entries = self.execs.lock().await;
        let mut ids = entries.drain().map(|(id, _)| id).collect::<Vec<_>>();
        ids.sort_unstable();
        self.interactions.lock().await.clear();
        self.completed.lock().await.clear();
        self.interrupted.lock().await.clear();
        ids
    }

    pub async fn interrupt_for_run_replacement(&self) -> Vec<u32> {
        let mut execs = self.execs.lock().await;
        let mut abort_ids = execs.keys().copied().collect::<Vec<_>>();
        let mut interrupted_ids = abort_ids.clone();
        execs.clear();
        drop(execs);

        let mut interactions = self.interactions.lock().await;
        interrupted_ids.extend(interactions.keys().copied());
        interactions.clear();
        drop(interactions);

        self.completed.lock().await.clear();
        self.interrupted.lock().await.extend(interrupted_ids);
        abort_ids.sort_unstable();
        abort_ids
    }

    pub async fn interrupt_for_message(&self) -> Vec<u32> {
        let (abort_ids, interrupted_ids) = {
            let mut entries = self.execs.lock().await;
            let mut abort_ids = Vec::new();
            let mut interrupted_ids = Vec::new();
            entries.retain(|id, entry| {
                interrupted_ids.push(*id);
                let keep_running = entry.call.name.eq_ignore_ascii_case("Task");
                if !keep_running {
                    abort_ids.push(*id);
                }
                keep_running
            });
            (abort_ids, interrupted_ids)
        };
        let interaction_ids = {
            let mut interactions = self.interactions.lock().await;
            let ids = interactions.keys().copied().collect::<Vec<_>>();
            interactions.clear();
            ids
        };
        let mut interrupted = self.interrupted.lock().await;
        interrupted.extend(interrupted_ids);
        interrupted.extend(interaction_ids);
        let mut abort_ids = abort_ids;
        abort_ids.sort_unstable();
        abort_ids
    }

    pub async fn running_exec_ids(&self) -> Vec<u32> {
        let mut ids = self.execs.lock().await.keys().copied().collect::<Vec<_>>();
        ids.sort_unstable();
        ids
    }

    pub async fn running_task_exec_id(&self, call_id: &str) -> Option<u32> {
        self.execs
            .lock()
            .await
            .iter()
            .filter_map(|(id, entry)| {
                (entry.call.call_id == call_id && entry.call.name.eq_ignore_ascii_case("Task"))
                    .then_some(*id)
            })
            .min()
    }

    fn next_id(&self) -> Result<u32> {
        self.next_id
            .fetch_add(1, Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| Error::Protocol("Cursor message id space exhausted".into()))
    }
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task_call(subagent_type: &str) -> ToolCall {
        ToolCall {
            index: 0,
            call_id: "task-1".into(),
            model_call_id: "model-1".into(),
            name: "Task".into(),
            arguments_text: String::new(),
            arguments: json!({
                "description": "Inspect",
                "prompt": "Inspect the protocol",
                "subagent_type": subagent_type,
            }),
            argument_error: None,
        }
    }

    fn context(overrides: &[(&str, SubagentModel)]) -> ExecContext {
        let mut context = ExecContext {
            default_subagent_model: "flash".into(),
            ..ExecContext::default()
        };
        context.subagent_overrides = overrides
            .iter()
            .map(|(name, model)| (subagent_key(name), model.clone()))
            .collect();
        context
    }

    #[test]
    fn a_disabled_subagent_type_stays_disabled_when_another_type_is_first() {
        let enabled = context(&[
            ("generalPurpose", SubagentModel::Model("flash".into())),
            ("explore", SubagentModel::Disabled),
        ]);
        assert!(!enabled.task_disabled(&task_call("generalPurpose")));
        assert!(enabled.task_disabled(&task_call("explore")));
        // Cursor's spelling of the same type.
        assert!(!enabled.task_disabled(&task_call("general_purpose")));
        let disabled = context(&[
            ("generalPurpose", SubagentModel::Disabled),
            ("explore", SubagentModel::Model("flash".into())),
        ]);
        assert!(disabled.task_disabled(&task_call("generalPurpose")));
        assert!(disabled.task_disabled(&task_call("GeneralPurpose")));
        assert!(!disabled.task_disabled(&task_call("explore")));
    }

    #[test]
    fn a_subagent_type_uses_its_own_model_not_the_first_override() {
        let context = context(&[
            ("generalPurpose", SubagentModel::Model("flash".into())),
            ("explore", SubagentModel::Model("claude-sonnet-5-5".into())),
        ]);
        let prepared = context.prepare_call(&task_call("explore")).unwrap();
        assert_eq!(
            prepared.arguments["model"],
            json!("claude-sonnet-5-5")
        );
        // A type with no entry keeps the old default.
        let prepared = context.prepare_call(&task_call("bugbot")).unwrap();
        assert_eq!(prepared.arguments["model"], json!("flash"));
    }

    fn task_call_with_model(subagent_type: &str, model: &str) -> ToolCall {
        let mut call = task_call(subagent_type);
        call.arguments
            .as_object_mut()
            .unwrap()
            .insert("model".into(), json!(model));
        call
    }

    fn configured_flash() -> crate::model::TaskModel {
        crate::model::TaskModel::from_config(&crate::model::ModelConfig {
            model_hash: "2d8a5bfb585a2eb4".into(),
            sort_order: 1,
            display_name: "DeepSeek V4.1 Flash".into(),
            group_name: None,
            hidden: false,
            model_type: crate::model::ModelType::OpenAi,
            base_url: "https://example.invalid/v1".into(),
            use_full_url: false,
            api_key: String::new(),
            tooltip_data: String::new(),
            model_id: "deepseek-v4.1-flash".into(),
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
            anthropic_thinking_effort: None,
            thinking_budget_tokens: None,
            reasoning_levels_json: crate::model::published::opencode_flash(),

            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        })
        .unwrap()
    }

    #[test]
    fn omitted_task_effort_uses_the_models_default() {
        let mut context = context(&[]);
        context.task_models = vec![configured_flash()];
        let prepared = context
            .prepare_call(&task_call_with_model(
                "generalPurpose",
                "2d8a5bfb585a2eb4",
            ))
            .unwrap();
        assert_eq!(
            prepared.arguments["model"],
            "2d8a5bfb585a2eb4-1m-off"
        );
    }

    #[test]
    fn explicit_task_effort_is_encoded_and_removed_from_arguments() {
        let context = context(&[]);
        let mut call = task_call_with_model("generalPurpose", "fba68fed6b7e9ef8");
        call.arguments["effort"] = json!("medium");
        let prepared = context.prepare_call(&call).unwrap();
        // No configured row: nothing is known about this model's window, so
        // the variant claims none (it used to say context=1m for any model).
        assert_eq!(
            prepared.arguments["model"],
            "fba68fed6b7e9ef8[reasoning=medium]"
        );
        assert!(prepared.arguments.get("effort").is_none());
    }

    /// Owner 2026-10-28: a Claude chat's Task ran on DeepSeek because Cursor's
    /// explicit generalPurpose setting replaced the parent model the slot
    /// stamped on the call.
    #[test]
    fn a_model_named_on_the_call_wins_over_the_cursor_setting() {
        let context = context(&[(
            "generalPurpose",
            SubagentModel::Model("deepseek-v4.1-flash".into()),
        )]);
        let prepared = context
            .prepare_call(&task_call_with_model("generalPurpose", "claude-sonnet-5-5"))
            .unwrap();
        assert_eq!(prepared.arguments["model"], json!("claude-sonnet-5-5"));
    }

    #[test]
    fn inherit_or_blank_on_the_call_still_uses_the_cursor_setting() {
        let context = context(&[(
            "generalPurpose",
            SubagentModel::Model("deepseek-v4.1-flash".into()),
        )]);
        for named in ["inherit", "INHERIT", "", "   "] {
            let prepared = context
                .prepare_call(&task_call_with_model("generalPurpose", named))
                .unwrap();
            assert_eq!(
                prepared.arguments["model"],
                json!("deepseek-v4.1-flash"),
                "named model {named:?}"
            );
        }
    }

    #[test]
    fn a_disabled_type_stays_disabled_even_with_a_named_model() {
        let context = context(&[("explore", SubagentModel::Disabled)]);
        let call = task_call_with_model("explore", "claude-sonnet-5-5");
        assert!(context.task_disabled(&call));
        // prepare_call returns the call unchanged; the caller refuses it.
        let prepared = context.prepare_call(&call).unwrap();
        assert_eq!(prepared.arguments["model"], json!("claude-sonnet-5-5"));
    }

    #[test]
    fn no_setting_and_no_named_model_uses_the_parent_default() {
        let context = context(&[]);
        let prepared = context.prepare_call(&task_call("generalPurpose")).unwrap();
        assert_eq!(prepared.arguments["model"], json!("flash"));
    }
}
