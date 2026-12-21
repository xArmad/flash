//! The models and efforts the native Task tool may expose.
//!
//! Cursor's own Task description names Cursor-hosted models. Flash routes a
//! Task child through the same byok rows as the parent, so the description must
//! be built from `model_configs` instead. A Task model value is the row hash;
//! the effort is carried in the model string Cursor hands to the child:
//! `<hash>[context=1m,reasoning=<effort>]` for Claude rows and the comma-free
//! `<hash>-<context>-<effort>` slug for OpenCode rows (the form the Task card
//! matches). The context segment is the row's own default context, so a row
//! whose real window is 4,194,304 says 4194304, not a context it cannot offer.
//!
//! The parent prepares the call in `tools::runtime::ExecContext::prepare_call`;
//! the child parser in `cursor::compile::run` reads the same string back. Keep
//! both directions in this module so the syntax cannot drift.

use super::{for_model, ModelConfig, ModelType};

/// One configured model the native Task tool can launch. `hash` is the value
/// Cursor's Task card and byok router already use as the row key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskModel {
    pub hash: String,
    pub model_id: String,
    pub display_name: String,
    pub efforts: Vec<&'static str>,
    pub default_effort: String,
    /// The row's own default context value, the one its picker variant uses.
    pub context: String,
    anthropic: bool,
}

impl TaskModel {
    pub fn from_config(model: &ModelConfig) -> Option<Self> {
        if model.hidden {
            return None;
        }
        let anthropic = matches!(model.model_type, ModelType::Anthropic);
        // The picker and the Task tool read the same capability source, so a
        // model that reasons at none|high cannot be launched at low/max here.
        let tuning = for_model(model);
        let efforts = tuning
            .efforts
            .iter()
            .map(|(effort, _)| *effort)
            .collect::<Vec<_>>();
        let default_effort = tuning.default_effort;
        let context = tuning.default_context;
        Some(Self {
            hash: model.model_hash.clone(),
            model_id: model.model_id.clone(),
            display_name: model.display_name.clone(),
            efforts,
            default_effort,
            context,
            anthropic,
        })
    }

    pub fn accepts(&self, effort: &str) -> bool {
        self.efforts.contains(&effort)
    }

    /// The string the Task call carries for a chosen effort.
    ///
    /// Cursor's Task args have no effort field: `agent.v1.TaskArgs` in
    /// `workbench.desktop.main.js` (offset 10,746,721) carries only
    /// `description, prompt, subagent_type, model, resume, agent_id,
    /// attachments, mode, responding_to_message_ids, environment, machine`.
    /// Cursor resolves `model` against its subagent catalogue
    /// (`modelsBySlug`, built from this engine's
    /// `RunInferenceSubagentModelPolicy` list) and forwards the resolved id
    /// verbatim as the child's `requested_model.model_id`. The effort can
    /// therefore only travel inside the model string, and the string has to be
    /// comma-free: Cursor's alias resolver treats `[`, `]`, `,` and `=` as
    /// separators, and the catalogue's own legacy slug is
    /// `<hash>-<context>-<effort>`. Both row types use that form; the engine
    /// parses it back in `split_task_variant`.
    pub fn variant(&self, effort: &str) -> String {
        self.slug(effort)
    }

    /// Every effort slug this row may be launched with, in picker order.
    pub fn slugs(&self) -> Vec<String> {
        self.efforts
            .iter()
            .map(|effort| self.slug(effort))
            .collect()
    }

    /// The value a native Task call's `model` parameter must hold.
    ///
    /// The context segment is the row's real default context, because the
    /// picker catalogue lists this exact string as the variant's legacy slug.
    /// Cursor resolves the child's model through those slugs to show the row's
    /// display name; a hardcoded `1m` matched no 4M-window variant, so the Task
    /// card printed the raw `<hash>-1m-high` instead.
    pub fn slug(&self, effort: &str) -> String {
        format!("{}-{}-{effort}", self.hash, self.context)
    }
}

/// The visible byok rows, in picker order. Native Cursor models are not in
/// `model_configs`, so they cannot leak into this menu.
pub fn configured_task_models(models: &[ModelConfig]) -> Vec<TaskModel> {
    models
        .iter()
        .filter_map(TaskModel::from_config)
        .collect()
}

pub fn find<'a>(models: &'a [TaskModel], value: &str) -> Option<&'a TaskModel> {
    let bare = split_task_variant(value).0;
    models.iter().find(|model| {
        model.hash == bare
            || model.model_id == bare
            || model.display_name.eq_ignore_ascii_case(&bare)
    })
}

/// A Task call's `model` value, optionally with an effort suffix.
pub fn task_variant(model: &str, effort: &str, configured: Option<&TaskModel>) -> String {
    if let Some(model) = configured {
        return model.variant(effort);
    }
    let bare = split_task_variant(model).0;
    format!("{bare}[reasoning={effort}]")
}

/// Split the model string the Task card shows into the row key and effort.
///
/// Both forms are accepted:
/// - `<16-hex>[context=1m,reasoning=medium]`
/// - `<16-hex>-1m-medium`
///
/// A plain model id, including a model id with hyphens, is returned unchanged
/// with no effort. This is used before the byok lookup so the child actually
/// runs at the requested level instead of the row's configured default.
pub fn split_task_variant(value: &str) -> (String, Option<String>) {
    let value = value.trim();
    if let Some(at) = value.find('[') {
        if value.ends_with(']') {
            let bare = value[..at].trim().to_string();
            let mut effort = None;
            for pair in value[at + 1..value.len() - 1].split(',') {
                let Some((key, value)) = pair.split_once('=') else {
                    continue;
                };
                if matches!(key.trim(), "reasoning" | "effort") {
                    let value = value.trim().to_ascii_lowercase();
                    if !value.is_empty() {
                        effort = Some(value);
                    }
                }
            }
            return (bare, effort);
        }
    }

    let mut parts = value.split('-');
    let Some(hash) = parts.next() else {
        return (value.to_string(), None);
    };
    if hash.len() != 16 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return (value.to_string(), None);
    }
    let Some(context) = parts.next() else {
        return (value.to_string(), None);
    };
    let Some(effort) = parts.next() else {
        return (value.to_string(), None);
    };
    if parts.next().is_some() || context.is_empty() || !is_effort(effort) {
        return (value.to_string(), None);
    }
    (hash.to_string(), Some(effort.to_ascii_lowercase()))
}

fn is_effort(value: &str) -> bool {
    matches!(value, "off" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")
}

/// The text inserted into the Task description. It deliberately names only
/// configured Flash rows; Cursor's `composer`, `grok`, and `gpt` Task entries
/// are not valid children here.
///
/// Each row's efforts are listed as the exact slugs the Task `model` argument
/// must carry. Cursor's Task args have no effort field, so the level can only
/// travel inside the model string; naming the slugs here is what makes
/// "run this subagent at max" expressible at all.
pub fn menu(models: &[TaskModel]) -> String {
    if models.is_empty() {
        return "No configured Flash models are available. Do not launch a subagent.".into();
    }
    let mut lines = vec![
        "Subagent model".to_string(),
        String::new(),
        "Set `model` to one of the exact slugs below. Each slug already carries its reasoning level; there is no separate effort argument. Omit `model` to inherit the parent session (and its reasoning level). Cursor's native models are not available here; do not substitute one.".to_string(),
        String::new(),
    ];
    for model in models {
        let slugs = model
            .efforts
            .iter()
            .map(|effort| {
                if *effort == model.default_effort {
                    format!("`{}` (default)", model.slug(effort))
                } else {
                    format!("`{}`", model.slug(effort))
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("- {}: {}", model.display_name, slugs));
    }
    lines.push(String::new());
    lines.push("If the user names an effort, pick that model's slug for exactly that level. If the user names a model that is not listed, skip that subagent call and tell the user which model was unavailable.".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(hash: &str, model_id: &str, display_name: &str, model_type: ModelType) -> ModelConfig {
        ModelConfig {
            model_hash: hash.into(),
            sort_order: 1,
            display_name: display_name.into(),
            group_name: None,
            hidden: false,
            model_type,
            base_url: "http://127.0.0.1:8771".into(),
            use_full_url: false,
            api_key: "key".into(),
            tooltip_data: String::new(),
            model_id: model_id.into(),
            reasoning_effort: None,
            openai_endpoint: String::new(),
            openai_extra_params_enabled: false,
            openai_extra_params: serde_json::json!({}),
            custom_headers_enabled: false,
            custom_headers: serde_json::json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: serde_json::json!({}),
            context_window_tokens: Some(1_000_000),
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: Some("xhigh".into()),
            thinking_budget_tokens: None,
            reasoning_levels_json: if matches!(model_type, ModelType::Anthropic) {
                crate::model::published::claude()
            } else {
                crate::model::published::opencode_flash()
            },
            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        }
    }

    #[test]
    fn every_row_uses_the_comma_free_slug_the_child_can_parse() {
        // Cursor resolves a Task `model` against comma-free slugs (its alias
        // resolver treats `[`, `]`, `,`, `=` as separators), and its Task args
        // have no effort field, so a Claude row uses the same slug form as a Go
        // row instead of the picker's bracketed variant.
        let claude = TaskModel::from_config(&model(
            "cf52766f70c2efd6",
            "claude-fable-5-2",
            "Fable 5.2",
            ModelType::Anthropic,
        ))
        .unwrap();
        assert_eq!(claude.variant("medium"), "cf52766f70c2efd6-1m-medium");
        assert_eq!(
            split_task_variant(&claude.variant("medium")),
            ("cf52766f70c2efd6".into(), Some("medium".into()))
        );

        let go = TaskModel::from_config(&model(
            "2d8a5bfb585a2eb4",
            "deepseek-v4.1-flash",
            "DeepSeek V4.1 Flash",
            ModelType::OpenAi,
        ))
        .unwrap();
        assert_eq!(
            go.variant("max"),
            "2d8a5bfb585a2eb4-1m-max"
        );
        assert_eq!(
            split_task_variant(&go.variant("max")),
            ("2d8a5bfb585a2eb4".into(), Some("max".into()))
        );
    }

    #[test]
    fn plain_model_ids_are_not_mistaken_for_legacy_slugs() {
        assert_eq!(
            split_task_variant("deepseek-v4.1-flash"),
            ("deepseek-v4.1-flash".into(), None)
        );
        assert_eq!(
            split_task_variant("claude-opus-5-5"),
            ("claude-opus-5-5".into(), None)
        );
    }

    #[test]
    fn subq_task_slug_names_the_context_its_catalogue_variant_has() {
        // The Task card resolves a child's model string against the picker
        // catalogue's variant legacy slugs. SubQ's one context is its real
        // 4,194,304-token window, so a -1m- slug matches no variant and Cursor
        // falls back to printing the raw hash.
        let subq = TaskModel::from_config(&subq_row()).unwrap();
        assert_eq!(subq.variant("high"), "50c3a7ec6f19bdaa-4194304-high");
        assert_eq!(subq.variant("max"), "50c3a7ec6f19bdaa-4194304-max");
    }

    /// SubQ exactly as OpenCode's card publishes it: a 4,194,304-token window
    /// and low|high|max with high as its default.
    fn subq_row() -> ModelConfig {
        let mut row = model(
            "50c3a7ec6f19bdaa",
            "subq-savant-1.4-free",
            "SubQ Savant 1.4 Free",
            ModelType::OpenAi,
        );
        row.context_window_tokens = Some(4_194_304);
        row.reasoning_levels_json = Some(r#"{"levels":["low","high","max"],"default":"high"}"#.into());
        row
    }

    #[test]
    fn subq_task_slugs_offer_only_its_real_efforts() {
        // The same capability source as the picker: SubQ Savant 1.4 reasons at
        // low|high|max only. It cannot turn thinking off, so the menu must not
        // publish an -off- slug and must start at its card default, high.
        let subq = TaskModel::from_config(&subq_row()).unwrap();
        assert_eq!(subq.efforts, ["low", "high", "max"]);
        assert_eq!(subq.default_effort, "high");
        let text = menu(&[subq]);
        assert!(text.contains("50c3a7ec6f19bdaa-4194304-high` (default)"));
        assert!(text.contains("50c3a7ec6f19bdaa-4194304-low"));
        assert!(text.contains("50c3a7ec6f19bdaa-4194304-max"));
        assert!(!text.contains("-off"));
    }

    #[test]
    fn menu_contains_configured_models_only() {
        let models = vec![
            TaskModel::from_config(&model(
                "cf52766f70c2efd6",
                "claude-fable-5-2",
                "Fable 5.2",
                ModelType::Anthropic,
            ))
            .unwrap(),
            TaskModel::from_config(&model(
                "2d8a5bfb585a2eb4",
                "deepseek-v4.1-flash",
                "DeepSeek V4.1 Flash",
                ModelType::OpenAi,
            ))
            .unwrap(),
        ];
        let text = menu(&models);
        assert!(text.contains("Fable 5.2"));
        assert!(text.contains("DeepSeek V4.1 Flash"));
        assert!(!text.contains("composer-2.5"));
        assert!(!text.contains("cursor-grok"));
    }
}
