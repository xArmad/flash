//! One source for what a configured model can really do: the effort levels it
//! reasons at and the context window it accepts. The picker catalog and the
//! native Task tool both read this, so a level cannot be offered in one place
//! and missing in the other.
use super::{format_token_count, parse_token_count, ModelConfig, ModelType};

pub const OPENCODE_EFFORTS: &[(&str, &str)] = &[
    ("off", "Off"),
    ("low", "Low"),
    ("high", "High"),
    ("max", "Max"),
];

pub const CLAUDE_EFFORTS: &[(&str, &str)] = &[
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "xHigh"),
    ("max", "Max"),
];

/// The levels a Google (Antigravity) model really reasons at. Measured against
/// the gateway on 2026-11-25: Neon and Hydrogen accept Low/Medium/High/XHigh;
/// Carbon, Argon and 3.8 Flash accept Low/Medium/High and refuse XHigh with
/// 400 "Thinking level XHIGH is not supported for this model". There is no
/// "off" anywhere in the family, so none is offered: a level the model cannot
/// run is not shown, and the transport refuses it rather than substituting
/// another one.
pub const GOOGLE_EFFORTS: &[(&str, &str)] = &[
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
];
pub const GOOGLE_XHIGH_EFFORTS: &[(&str, &str)] = &[
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "xHigh"),
];
pub const GOOGLE_EFFORT_TOOLTIP: &str =
    "Gemini's own thinking levels. Neon and Hydrogen also take xHigh; Carbon, Argon and 3.8 Flash stop at High. There is no Off: Gemini always reasons, and the transport will not substitute a level you did not pick.";
/// Bare ids Gemini answers for; their family has an xHigh level.
pub const GOOGLE_XHIGH_MODELS: &[&str] = &["gemini-4-neon", "gemini-4-hydrogen"];
/// Families whose every id is effort-named (a bare id answers 404), and their
/// levels. 3.8 Flash only exists as `gemini-3.8-flash-<effort>`.
pub const GOOGLE_FAMILIES: &[(&str, &[&str])] = &[
    ("gemini-4-neon", &["low", "medium", "high", "xhigh"]),
    ("gemini-4-carbon", &["low", "medium", "high"]),
    ("gemini-4-argon", &["low", "medium", "high"]),
    ("gemini-4-hydrogen", &["low", "medium", "high", "xhigh"]),
    ("gemini-3.8-flash", &["low", "medium", "high"]),
];

pub const STANDARD_CONTEXTS: &[(&str, &str)] = &[
    ("200k", "200K"),
    ("356k", "356K"),
    ("500k", "500K"),
    ("800k", "800K"),
    ("1m", "1M"),
];

pub const DEFAULT_CONTEXT: &str = "1m";
pub const DEFAULT_EFFORT: &str = "off";

pub const OPENCODE_EFFORT_TOOLTIP: &str =
    "Same labels as Pi on OpenCode Go Flash: Off / Low / High / Max. Off = thinking off (Go-safe default).";
pub const CLAUDE_EFFORT_TOOLTIP: &str =
    "Sent as the website effort field: low, medium, high, xhigh, or max. The site rejects off. max thought on a one-word reply; high did not.";
pub const CONTEXT_TOOLTIP: &str =
    "When byok starts compacting this chat. Flash is a real 1M window; keep 1M for same-job cache. New unrelated work → new chat.";

/// `hy4-flash-free` as OpenCode publishes it (2026-11-19): reasoning
/// none|high; context 1,048,576 total = 983,040 input + 65,536 output. The
/// picker's context parameter budgets the prompt, so this row offers the real
/// input window rather than a 200k..1M menu the model cannot honour.
pub const HY4_MODEL_ID: &str = "hy4-flash-free";
const HY4_EFFORTS: &[(&str, &str)] = &[("off", "Off"), ("high", "High")];
pub const HY4_CONTEXT_TOKENS: u64 = 983_040;
const HY4_EFFORT_TOOLTIP: &str =
    "Hy4 flash reasons at none or high only. Off sends none; High is its only reasoning level.";
const HY4_CONTEXT_TOOLTIP: &str =
    "Hy4 flash's published window: 1,048,576 tokens total (983,040 input + 65,536 output). Only its real input budget is offered.";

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
/// the paid Go meter is not evidence about it. The provider still serves
/// `hy4-flash-free` on a key whose monthly window reads 100% (verified
/// 2026-11-19: direct 200 while the same key's meter said rate-limited), so a
/// meter cooldown on a free row would refuse turns the provider would answer.
/// A paid variant must not use the `-free` suffix; free-ness is identity.
pub fn is_free_model(model_id: &str) -> bool {
    model_id.trim().to_ascii_lowercase().ends_with("-free")
}

pub fn context_options(context_window_tokens: Option<u64>) -> Vec<(String, String)> {
    let mut contexts = STANDARD_CONTEXTS
        .iter()
        .map(|(value, display_name)| ((*value).to_owned(), (*display_name).to_owned()))
        .collect::<Vec<_>>();
    if let Some(tokens) = context_window_tokens {
        let value = tokens.to_string();
        let duplicate = contexts
            .iter()
            .any(|(existing, _)| parse_token_count(existing) == Some(tokens));
        if !duplicate {
            contexts.push((value, format!("{} (Custom)", format_token_count(tokens))));
        }
    }
    contexts
}

pub fn for_model(model: &ModelConfig) -> ModelTuning {
    if model.model_id.eq_ignore_ascii_case(HY4_MODEL_ID) {
        return ModelTuning {
            efforts: HY4_EFFORTS.to_vec(),
            default_effort: "off".into(),
            contexts: vec![(HY4_CONTEXT_TOKENS.to_string(), "983K".into())],
            default_context: HY4_CONTEXT_TOKENS.to_string(),
            effort_tooltip: HY4_EFFORT_TOOLTIP.into(),
            context_tooltip: HY4_CONTEXT_TOOLTIP.into(),
        };
    }
    // The picker has always chosen Claude's effort ids by the id prefix, even
    // when a row's provider type says otherwise; keep that rule in one place.
    let claude = model.model_id.starts_with("claude-")
        || matches!(model.model_type, ModelType::Anthropic);
    // A Google row offers only the levels its model really has: no Off, and
    // xHigh only where the gateway accepts it.
    let google = model.base_url.contains("127.0.0.1:8772")
        || GOOGLE_FAMILIES.iter().any(|(family, _)| family == &model.model_id)
        || model.model_id.starts_with("gemini-");
    let efforts: &[(&str, &str)] = if claude {
        CLAUDE_EFFORTS
    } else if google {
        if GOOGLE_XHIGH_MODELS.contains(&model.model_id.as_str()) {
            GOOGLE_XHIGH_EFFORTS
        } else {
            GOOGLE_EFFORTS
        }
    } else {
        OPENCODE_EFFORTS
    };
    ModelTuning {
        efforts: efforts.to_vec(),
        default_effort: if claude {
            "medium".into()
        } else if google {
            "high".into()
        } else {
            DEFAULT_EFFORT.into()
        },
        contexts: context_options(model.context_window_tokens),
        default_context: DEFAULT_CONTEXT.into(),
        effort_tooltip: if claude {
            CLAUDE_EFFORT_TOOLTIP.into()
        } else if google {
            GOOGLE_EFFORT_TOOLTIP.into()
        } else {
            OPENCODE_EFFORT_TOOLTIP.into()
        },
        context_tooltip: CONTEXT_TOOLTIP.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::{for_model, is_free_model};
    use crate::model::{ModelConfig, ModelType};
    use serde_json::json;

    fn google_row(model_id: &str) -> ModelConfig {
        ModelConfig {
            model_hash: format!("hash-{model_id}"),
            sort_order: 1,
            display_name: model_id.into(),
            group_name: Some("Google AI Pro".into()),
            hidden: false,
            model_type: ModelType::OpenAi,
            base_url: "http://127.0.0.1:8772".into(),
            use_full_url: false,
            api_key: "local-google-transport".into(),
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
            context_window_tokens: Some(1_048_576),
            max_completion_tokens: None,
            anthropic_max_tokens: None,
            anthropic_thinking_effort: None,
            thinking_budget_tokens: None,
            created_at_ms: 0,
            updated_at_ms: 0,
        }
    }

    /// The live Google rows (2026-11-29) and the levels the gateway accepted for
    /// each, measured 2026-11-25: Neon and Hydrogen take xHigh; Carbon, Argon,
    /// Hydrogen Sonar and every Flash model answered 400 for it. None has Off.
    #[test]
    fn google_rows_offer_only_their_measured_levels() {
        let with_xhigh = ["gemini-4-neon", "gemini-4-hydrogen"];
        let without_xhigh = [
            "gemini-4-carbon",
            "gemini-4-argon",
            "gemini-4-hydrogen-sonar",
            "gemini-3.8-flash",
            "gemini-3.5-flash-lite",
            "gemini-3-flash",
            "gemini-3.1-flash-lite",
            "gemini-2.5-flash",
        ];
        let ids = |model_id: &str| -> Vec<String> {
            for_model(&google_row(model_id))
                .efforts
                .iter()
                .map(|(id, _)| id.to_string())
                .collect()
        };
        for model_id in with_xhigh {
            assert_eq!(ids(model_id), ["low", "medium", "high", "xhigh"], "{model_id}");
        }
        for model_id in without_xhigh {
            assert_eq!(ids(model_id), ["low", "medium", "high"], "{model_id}");
        }
        for model_id in with_xhigh.iter().chain(without_xhigh.iter()) {
            let tuning = for_model(&google_row(model_id));
            assert!(!tuning.efforts.iter().any(|(id, _)| *id == "off"), "{model_id} offers Off");
            assert_eq!(tuning.default_effort, "high", "{model_id}");
        }
    }

    #[test]
    fn free_is_the_model_identity_the_paid_meter_must_skip() {
        assert!(is_free_model("hy4-flash-free"));
        assert!(is_free_model("  HY4-FLASH-FREE  "));
        assert!(!is_free_model("hy4"));
        assert!(!is_free_model("deepseek-v4.1-flash"));
        assert!(!is_free_model("free-tier"));
    }
}
