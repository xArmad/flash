//! One source for what a configured model can really do: the effort levels it
//! reasons at and the context window it accepts. The picker catalog and the
//! native Task tool both read this, so a level cannot be offered in one place
//! and missing in the other.
//!
//! THE RULE (owner, 2026-12-15, after saying it many times): "EVERY AI GETS ITS
//! REAL CONTEXT AND EFFORTS." This module therefore invents nothing:
//!
//! - The Context menu has exactly one entry: the row's own
//!   `context_window_tokens`, which the bridge sync wrote from the provider's
//!   published window. There is no list of standard sizes and no "Custom".
//!   A row whose provider offers a choice (the local Qwen4 server: no cap, or a
//!   fixed cap) carries that choice list in `context_options_json`, written by
//!   the same bridge sync; the menu is exactly that list and the first entry is
//!   the default.
//! - The Effort menu is exactly the row's `reasoning_levels_json`, which the
//!   bridge sync wrote from what the provider publishes for that model
//!   (Anthropic `/v1/models` capabilities, OpenCode's catalogue, Oathbreaker's
//!   own validator, the Gemini gateway's measured families). A row with no
//!   published levels shows no Effort menu at all.
//!
//! There is deliberately no fallback list keyed on a model id, host or
//! provider. Adding one is the bug this module exists to prevent; the tests
//! below fail if any id or host changes what a row offers.
use super::{format_token_count, ModelConfig};

/// Every effort id a provider can publish, with the label the picker shows.
/// This is a vocabulary, not an offer: a row offers only the ids it stores.
const EFFORT_VOCABULARY: &[(&str, &str)] = &[
    ("off", "Off"),
    ("none", "None"),
    ("minimal", "Minimal"),
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "xHigh"),
    ("max", "Max"),
];

/// The context value a row with no stored window answers with. It parses to
/// nothing, so the picker claims no size; the engine still trims history to
/// its own conservative budget (`DEFAULT_CONTEXT_WINDOW_TOKENS` in
/// inference.rs) and recovers from a provider's overflow refusal by compacting.
pub const UNKNOWN_CONTEXT: &str = "provider";

/// What one row may offer in the picker and the Task menu.
pub struct ModelTuning {
    pub efforts: Vec<(&'static str, &'static str)>,
    pub default_effort: String,
    pub contexts: Vec<(String, String)>,
    pub default_context: String,
    pub effort_tooltip: String,
    pub context_tooltip: String,
}

/// A free model is served without spending the account's paid allowance, so
/// the paid Go meter is not evidence about it. A provider still serves a
/// `-free` model on a key whose monthly window reads 100% (measured on this
/// gateway for a `-free` row: direct 200 while the same key's meter said
/// rate-limited), so a meter cooldown on a free row would refuse turns the
/// provider would answer. Free-ness is identity: a paid model must not use the
/// `-free` suffix, and the suffix alone turns every such row free of the meter.
pub fn is_free_model(model_id: &str) -> bool {
    model_id.trim().to_ascii_lowercase().ends_with("-free")
}

/// The stored levels and default, in the provider's order. Unknown ids and
/// malformed JSON yield nothing: an unreadable record offers no level rather
/// than a guessed one.
pub fn published_levels(model: &ModelConfig) -> (Vec<(&'static str, &'static str)>, Option<String>) {
    let Some(raw) = model.reasoning_levels_json.as_deref() else {
        return (Vec::new(), None);
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return (Vec::new(), None);
    };
    let mut levels = Vec::new();
    for id in value
        .get("levels")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
    {
        let id = id.trim().to_ascii_lowercase();
        if let Some(entry) = EFFORT_VOCABULARY.iter().find(|(known, _)| *known == id) {
            if !levels.contains(entry) {
                levels.push(*entry);
            }
        }
    }
    let default = value
        .get("default")
        .and_then(serde_json::Value::as_str)
        .map(|value| value.trim().to_ascii_lowercase());
    (levels, default)
}

/// The value and label of a window. The value keeps the compact form the
/// picker and Task slugs have always used (`1m`, `200k`), so an exact window is
/// written the same way everywhere; a window that is not a round number is
/// written in full (`524288`).
pub fn context_choice(tokens: u64) -> (String, String) {
    let value = format_token_count(tokens).to_ascii_lowercase();
    let label = if tokens >= 1_000_000 {
        let millions = tokens as f64 / 1_000_000.0;
        let text = format!("{millions:.1}");
        format!("{}M", text.trim_end_matches(".0"))
    } else if tokens >= 1_000 {
        format!("{}K", (tokens as f64 / 1_000.0).round() as u64)
    } else {
        tokens.to_string()
    };
    (value, label)
}

/// Test fixtures state what their model's provider published, in the stored
/// form, from these two records (read 2026-12-15) instead of copying lists.
#[cfg(test)]
pub(crate) mod published {
    /// Anthropic `/v1/models` for every current 1M-window Claude model.
    pub(crate) fn claude() -> Option<String> {
        Some(r#"{"levels":["low","medium","high","xhigh","max"],"default":"medium"}"#.into())
    }
    /// OpenCode's catalogue for `deepseek-v4.1-flash`: low|high|max, toggleable.
    pub(crate) fn opencode_flash() -> Option<String> {
        Some(r#"{"levels":["off","low","high","max"]}"#.into())
    }
}

/// A row's own Context menu options, from `context_options_json`, and the
/// default the row names when it names one.
///
/// Two shapes are accepted:
/// - the list `[{"value":"dynamic","label":"Dynamic"},{"value":"131072","label":"128K"}]`
///   (the Qwen4 row): the first entry is the default;
/// - the object `{"default":"131072","options":[{"value":"16384","label":"16K"}, ...]}`
///   (the Muse-Glimmer row): the menu lists `options` in the order given and
///   `default` names which one is the default, so a menu can read ascending
///   and still open on its largest window.
///
/// Unknown shapes, malformed JSON or an empty list yield nothing (the row
/// falls back to the single window from `context_window_tokens`). Values and
/// labels are trimmed; an entry without a value is dropped, one without a
/// label uses its value. `default` is lower-cased like the values; a default
/// that names no listed option is ignored (the first option is the default).
pub fn context_options(model: &ModelConfig) -> Option<(Vec<(String, String)>, Option<String>)> {
    let raw = model.context_options_json.as_deref()?;
    let value = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let (entries, named_default) = match &value {
        serde_json::Value::Array(list) => (Some(list), None),
        serde_json::Value::Object(map) => (
            map.get("options").and_then(serde_json::Value::as_array),
            map.get("default")
                .and_then(serde_json::Value::as_str)
                .map(|default| default.trim().to_ascii_lowercase()),
        ),
        _ => (None, None),
    };
    let mut options: Vec<(String, String)> = Vec::new();
    for entry in entries.into_iter().flatten() {
        let Some(id) = entry
            .get("value")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let label = entry
            .get("label")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .unwrap_or(id);
        if options.iter().any(|(known, _)| known == id) {
            continue;
        }
        options.push((id.to_ascii_lowercase(), label.to_owned()));
    }
    if options.is_empty() {
        return None;
    }
    let named_default = named_default.filter(|default| options.iter().any(|(id, _)| id == default));
    Some((options, named_default))
}

pub fn for_model(model: &ModelConfig) -> ModelTuning {
    let source = model
        .group_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("the provider");
    let (efforts, published_default) = published_levels(model);
    // The provider's own default when it publishes one; otherwise the level
    // the row is configured to send; otherwise the first published level.
    // Whichever it is, it is always one of the published levels.
    let configured = model
        .reasoning_effort
        .as_deref()
        .or(model.anthropic_thinking_effort.as_deref())
        .map(str::to_ascii_lowercase);
    let default_effort = [published_default, configured]
        .into_iter()
        .flatten()
        .find(|level| efforts.iter().any(|(id, _)| id == level))
        .or_else(|| efforts.first().map(|(id, _)| (*id).to_owned()))
        .unwrap_or_default();
    let (contexts, context_default, context_tooltip) = match context_options(model) {
        Some((options, named_default)) => {
            let names = options
                .iter()
                .map(|(_, label)| label.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            let default = named_default.unwrap_or_else(|| options[0].0.clone());
            let default_label = options
                .iter()
                .find(|(id, _)| *id == default)
                .map(|(_, label)| label.clone())
                .unwrap_or_else(|| default.clone());
            (
                options,
                default,
                format!(
                    "The context choices {source} offers for this model: {names}. The default is {default_label}; the row's other context values are fixed caps."
                ),
            )
        }
        None => match model.context_window_tokens {
            Some(tokens) => (
                vec![context_choice(tokens)],
                context_choice(tokens).0,
                format!("The window {source} publishes for this model: {tokens} tokens. No other size is offered."),
            ),
            None => (
                vec![(UNKNOWN_CONTEXT.to_owned(), "Provider limit".to_owned())],
                UNKNOWN_CONTEXT.to_owned(),
                format!("{source} has not published a window for this model, so none is claimed. History is kept to the engine's conservative budget until it does."),
            ),
        },
    };
    let effort_tooltip = if efforts.is_empty() {
        String::new()
    } else {
        format!(
            "The reasoning levels {source} publishes for this model: {}.",
            efforts.iter().map(|(_, label)| *label).collect::<Vec<_>>().join(", ")
        )
    };
    ModelTuning {
        efforts,
        default_effort,
        default_context: context_default,
        contexts,
        effort_tooltip,
        context_tooltip,
    }
}

#[cfg(test)]
mod tests {
    use super::{context_choice, for_model, is_free_model, UNKNOWN_CONTEXT};
    use crate::model::{ModelConfig, ModelType};
    use serde_json::json;

    fn row(model_id: &str, base_url: &str) -> ModelConfig {
        ModelConfig {
            model_hash: format!("hash-{model_id}"),
            sort_order: 1,
            display_name: model_id.into(),
            group_name: Some("Provider".into()),
            hidden: false,
            model_type: if model_id.starts_with("claude-") { ModelType::Anthropic } else { ModelType::OpenAi },
            base_url: base_url.into(),
            use_full_url: false,
            api_key: "key".into(),
            tooltip_data: String::new(),
            model_id: model_id.into(),
            reasoning_effort: None,
            openai_endpoint: "/v1/chat/completions".into(),
            openai_extra_params_enabled: false,
            openai_extra_params: json!({}),
            custom_headers_enabled: false,
            custom_headers: json!({}),
            anthropic_extra_params_enabled: false,
            anthropic_extra_params: json!({}),
            context_window_tokens: None,
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: None,
            thinking_budget_tokens: None,
            reasoning_levels_json: None,

            context_options_json: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        }
    }

    fn ids(model: &ModelConfig) -> Vec<&'static str> {
        for_model(model).efforts.iter().map(|(id, _)| *id).collect()
    }

    /// The rows this engine serves today, each with exactly what its provider
    /// published (read 2026-12-15): what is stored is what is offered, and
    /// nothing else.
    #[test]
    fn every_row_offers_exactly_its_published_levels_and_window() {
        let cases: [(&str, &str, u64, serde_json::Value, &[&str], &str); 6] = [
            // Anthropic /v1/models: Sonnet 4.6 has no xhigh.
            ("claude-sonnet-4-6", "http://127.0.0.1:8771", 1_000_000,
             json!({"levels": ["low", "medium", "high", "max"], "default": "medium"}), &["low", "medium", "high", "max"], "medium"),
            // Opus 4.5: no xhigh, no max; 200K window.
            ("claude-opus-4-5-20251101", "http://127.0.0.1:8771", 200_000,
             json!({"levels": ["low", "medium", "high"], "default": "medium"}), &["low", "medium", "high"], "medium"),
            // OpenCode: low|high|max, thinking toggleable.
            ("deepseek-v4.1-flash", "https://opencode.ai/inference/go/openai/v1", 1_000_000,
             json!({"levels": ["off", "low", "high", "max"]}), &["off", "low", "high", "max"], "off"),
            // OpenCode: SubQ publishes its own default.
            ("subq-savant-1.4-free", "https://opencode.ai/inference/go/openai/v1", 4_194_304,
             json!({"levels": ["low", "high", "max"], "default": "high"}), &["low", "high", "max"], "high"),
            // Oathbreaker's validator list, verbatim.
            ("oathbreaker-deepseek-v4.1-flash-1214", "https://oathbreaker.ai/v1", 524_288,
             json!({"levels": ["none", "minimal", "low", "medium", "high", "xhigh", "max"]}),
             &["none", "minimal", "low", "medium", "high", "xhigh", "max"], "none"),
            // Gemini gateway, measured family.
            ("gemini-4-carbon", "http://127.0.0.1:8772", 1_048_576,
             json!({"levels": ["low", "medium", "high"], "default": "high"}), &["low", "medium", "high"], "high"),
        ];
        for (model_id, base, window, levels, want, default) in cases {
            let mut model = row(model_id, base);
            model.context_window_tokens = Some(window);
            model.reasoning_levels_json = Some(levels.to_string());
            let tuning = for_model(&model);
            assert_eq!(ids(&model), want, "{model_id}");
            assert_eq!(tuning.default_effort, default, "{model_id}");
            assert_eq!(tuning.contexts, vec![context_choice(window)], "{model_id}: one context, the real one");
            assert_eq!(tuning.default_context, context_choice(window).0, "{model_id}");
        }
    }

    /// The fallback that kept coming back: a menu chosen by the model id or the
    /// host. With nothing published, no id and no host may produce a level or a
    /// size, so a Claude row does not get xHigh, a Gemini row does not get
    /// Medium, and nothing gets a 1M window it never had.
    #[test]
    fn no_model_id_or_host_invents_a_level_or_a_window() {
        for (model_id, base) in [
            ("claude-haiku-4-5-20251001", "http://127.0.0.1:8771"),
            ("claude-fable-5-2", "https://api.anthropic.com"),
            ("gemini-4-neon", "http://127.0.0.1:8772"),
            ("deepseek-v4.1-flash", "https://opencode.ai/inference/go/openai/v1"),
            ("subq-savant-1.4-free", "https://opencode.ai/inference/go/openai/v1"),
            ("oathbreaker-deepseek-v4.1-flash-1214", "https://oathbreaker.ai/v1"),
            ("anything", "https://example.com/v1"),
        ] {
            let tuning = for_model(&row(model_id, base));
            assert!(tuning.efforts.is_empty(), "{model_id} invented {:?}", tuning.efforts);
            assert_eq!(tuning.default_effort, "", "{model_id}");
            assert_eq!(tuning.contexts.len(), 1, "{model_id}: {:?}", tuning.contexts);
            assert_eq!(tuning.contexts[0].0, UNKNOWN_CONTEXT, "{model_id} claimed a window");
        }
    }

    /// A stored level the vocabulary does not know, or a default outside the
    /// published levels, is dropped rather than shown.
    #[test]
    fn an_unknown_level_or_a_stray_default_is_never_offered() {
        let mut model = row("x", "https://example.com/v1");
        model.reasoning_levels_json = Some(json!({"levels": ["low", "turbo", "high"], "default": "turbo"}).to_string());
        model.reasoning_effort = Some("max".into());
        let tuning = for_model(&model);
        assert_eq!(ids(&model), ["low", "high"]);
        assert_eq!(tuning.default_effort, "low");
        model.reasoning_levels_json = Some("not json".into());
        assert!(for_model(&model).efforts.is_empty());
    }

    #[test]
    fn window_labels_are_the_number_not_a_bucket() {
        assert_eq!(context_choice(1_000_000), ("1m".into(), "1M".into()));
        assert_eq!(context_choice(200_000), ("200k".into(), "200K".into()));
        assert_eq!(context_choice(524_288), ("524288".into(), "524K".into()));
        assert_eq!(context_choice(1_048_576), ("1048576".into(), "1M".into()));
        assert_eq!(context_choice(4_194_304), ("4194304".into(), "4.2M".into()));
    }

    /// Two rows may share a model family and still be told apart: the free row
    /// is free because of this suffix, and a paid id must not carry it.
    #[test]
    fn free_is_the_identity_the_paid_meter_skips() {
        assert!(is_free_model("subq-savant-1.4-free"));
        assert!(is_free_model("  SUBQ-SAVANT-1.4-FREE  "));
        assert!(!is_free_model("subq-savant-1.4"));
        assert!(!is_free_model("deepseek-v4.1-flash"));
        assert!(!is_free_model("free-tier"));
    }

    /// A row whose provider offers a choice of context (the local Qwen4 server:
    /// Dynamic or a fixed cap) shows exactly the stored options, in order, with
    /// the first as its default; a malformed or empty list keeps the single
    /// window from `context_window_tokens`.
    #[test]
    fn a_rows_own_context_options_are_offered_in_order_and_the_first_is_the_default() {
        let mut model = row("qwen4-35b-a3b-uncensored", "http://127.0.0.1:8081/v1");
        model.context_window_tokens = Some(1_048_576);
        model.context_options_json = Some(
            json!([
                {"value": "dynamic", "label": "Dynamic"},
                {"value": "131072", "label": "128K"},
                {"value": "524288", "label": "512K"}
            ])
            .to_string(),
        );
        let tuning = for_model(&model);
        assert_eq!(
            tuning.contexts,
            vec![
                ("dynamic".to_string(), "Dynamic".to_string()),
                ("131072".to_string(), "128K".to_string()),
                ("524288".to_string(), "512K".to_string()),
            ]
        );
        assert_eq!(tuning.default_context, "dynamic");
        assert!(tuning.context_tooltip.contains("Dynamic"), "{}", tuning.context_tooltip);

        // A label left out is the value; an entry without a value is dropped.
        model.context_options_json = Some(json!([{"value": "dynamic"}, {"label": "No value"}]).to_string());
        let tuning = for_model(&model);
        assert_eq!(tuning.contexts, vec![("dynamic".to_string(), "dynamic".to_string())]);

        // Malformed or empty: back to the one real window.
        model.context_options_json = Some("not json".into());
        assert_eq!(for_model(&model).contexts, vec![context_choice(1_048_576)]);
        model.context_options_json = Some("[]".into());
        assert_eq!(for_model(&model).contexts, vec![context_choice(1_048_576)]);
        assert_eq!(for_model(&model).default_context, context_choice(1_048_576).0);
    }

    /// A row may name its default context itself so its menu can read ascending
    /// and still open on the largest window (the Muse-Glimmer row: 16K, 32K,
    /// 64K, 128K with 128K the default). The list is shown in its stored order,
    /// the named default wins, and a default that names no listed option falls
    /// back to the first entry.
    #[test]
    fn a_rows_named_context_default_sits_anywhere_in_the_menu() {
        let mut model = row("museglimmer-30b-uncensored", "http://127.0.0.1:8082/v1");
        model.context_window_tokens = Some(131_072);
        model.context_options_json = Some(
            json!({
                "default": "131072",
                "options": [
                    {"value": "16384", "label": "16K"},
                    {"value": "32768", "label": "32K"},
                    {"value": "65536", "label": "64K"},
                    {"value": "131072", "label": "128K"}
                ]
            })
            .to_string(),
        );
        let tuning = for_model(&model);
        assert_eq!(
            tuning.contexts.iter().map(|(value, _)| value.as_str()).collect::<Vec<_>>(),
            ["16384", "32768", "65536", "131072"]
        );
        assert_eq!(tuning.default_context, "131072");
        assert!(tuning.context_tooltip.contains("128K"), "{}", tuning.context_tooltip);
        assert!(!tuning.context_tooltip.contains("first is the default"), "{}", tuning.context_tooltip);

        // A default that names no listed option is ignored: the first is the default.
        model.context_options_json = Some(
            json!({"default": "999", "options": [{"value": "16384", "label": "16K"}, {"value": "131072", "label": "128K"}]})
                .to_string(),
        );
        let tuning = for_model(&model);
        assert_eq!(tuning.default_context, "16384");

        // Object without options yields nothing: back to the single window.
        model.context_options_json = Some(json!({"default": "131072"}).to_string());
        assert_eq!(for_model(&model).contexts, vec![context_choice(131_072)]);
    }
}
