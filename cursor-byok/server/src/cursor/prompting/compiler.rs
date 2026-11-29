//! Compiles stable Prompt specifications for Cursor modes.
use std::collections::BTreeMap;

use crate::{
    model::{ModelSpec, PromptSpec, ToolDefinition},
    Error, Result,
};

use super::{assets::runtime_expression, Mode, PromptAssets};

/// The operating contract the native route ships as its system prompt.
/// Embedding the source keeps one copy in the repository while giving the
/// native route the quality contract the earlier direct path omitted.
const OPERATING_CONTRACT: &str = include_str!("../../../../../bridge/native-operating-contract.md");

/// Debug-only A/B seam. The proof starts two isolated servers from this same
/// binary: one normal, one with `CURSOR_BYOK_DISABLE_QUALITY_PASSES=1`. The
/// baseline must skip every native quality pass, not just the prompt.
pub(crate) fn quality_passes_disabled() -> bool {
    cfg!(debug_assertions) && std::env::var_os("CURSOR_BYOK_DISABLE_QUALITY_PASSES").is_some()
}

#[derive(Clone)]
pub struct PromptCompiler {
    assets: PromptAssets,
}

impl PromptCompiler {
    pub fn new(assets: PromptAssets) -> Self {
        Self { assets }
    }

    pub fn runtime_message(&self, mode: Mode, values: &BTreeMap<&str, String>) -> Result<String> {
        // The native route puts this text in the user turn, after its own mode note.
        // Ask's template tells the model to run Shell in a sandbox this worker
        // does not have: the Ask gate blocks Shell. Debug's template names
        // delete_file; the registered tool is Delete. The stable prefix is a
        // different string and is not trimmed here.
        Ok(align_worker_tools(
            mode,
            render(&self.assets.mode(mode).runtime, values)?,
        ))
    }

    pub fn prompt_spec(
        &self,
        mode: Mode,
        model: &ModelSpec,
        dynamic_tools: &[ToolDefinition],
        suppress_subagent_progress: bool,
    ) -> Result<PromptSpec> {
        let mut tools = self.tools(mode, suppress_subagent_progress);
        let mut dynamic_tools = dynamic_tools.to_vec();
        dynamic_tools.sort_by(|left, right| left.name.cmp(&right.name));
        append_dynamic_tools(&mut tools, dynamic_tools)?;
        if !model.supports_image_generation {
            tools.retain(|tool| tool.name != "GenerateImage");
        }
        let fake_model_name = model
            .display_name
            .as_deref()
            .unwrap_or(model.model_id.as_str());
        let base = self
            .assets
            .mode(mode)
            .prompt
            .replace("{{FAKE_MODEL_NAME}}", fake_model_name);
        let instructions = if quality_passes_disabled() {
            base
        } else {
            format!("{base}\n\n{OPERATING_CONTRACT}")
        };
        Ok(PromptSpec {
            instructions,
            tools,
        })
    }

    fn tools(&self, mode: Mode, suppress_subagent_progress: bool) -> Vec<ToolDefinition> {
        let mut tools = self.assets.mode(mode).tools.clone();
        if mode == Mode::Subagent && suppress_subagent_progress {
            tools.retain(|tool| tool.name != "UpdateCurrentStep");
        }
        tools
    }
}

fn render(template: &str, values: &BTreeMap<&str, String>) -> Result<String> {
    let expression = runtime_expression();
    let mut output = String::with_capacity(template.len());
    let mut cursor = 0;
    for capture in expression.captures_iter(template) {
        let token = capture.get(0).expect("runtime template token");
        let name = &capture[1];
        let value = values
            .get(name)
            .ok_or_else(|| Error::Protocol(format!("runtime template value is missing: {name}")))?;
        output.push_str(&template[cursor..token.start()]);
        output.push_str(value);
        cursor = token.end();
    }
    output.push_str(&template[cursor..]);
    Ok(output.trim().to_string())
}

// Wrong turns left in place on purpose. The compiled tool list and the
// prompt.md system role are not what the worker sees: the slot drops both
// and keeps this runtime text plus its own stable prefix. Do not flip
// supports_image_generation to put GenerateImage back into that dropped
// list. Do not add a "You are now in" sentence to a background completion:
// a non-empty detection overrides a newer saved mode and would stick the
// request's mode. "exited Multitask Mode" in the Plan runtime is not a
// detection needle. The stable prefix is a different string and is not
// trimmed here.
fn align_worker_tools(mode: Mode, text: String) -> String {
    match mode {
        Mode::Ask => replace_ask_shell_bullet(text),
        Mode::Debug => text
            .replace("delete_file tool", "Delete tool")
            .replace("If delete_file unavailable", "If Delete is unavailable")
            .replace("delete_file", "Delete"),
        _ => text,
    }
}

fn replace_ask_shell_bullet(text: String) -> String {
    const START: &str = "Run shell commands for readonly operations";
    const END: &str = "if network access is needed)";
    let Some(start) = text.find(START) else {
        return text;
    };
    let Some(end_rel) = text[start..].find(END) else {
        return text;
    };
    let end = start + end_rel + END.len();
    let line_start = text[..start]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let mut out = String::with_capacity(text.len());
    out.push_str(&text[..line_start]);
    out.push_str("   - Do not run Shell. Read, grep, glob, and ReadLints are available.");
    out.push_str(&text[end..]);
    out
}

fn append_dynamic_tools(
    tools: &mut Vec<ToolDefinition>,
    additions: Vec<ToolDefinition>,
) -> Result<()> {
    for tool in additions {
        if tools.iter().any(|existing| existing.name == tool.name) {
            return Err(Error::Protocol(format!(
                "dynamic MCP tool conflicts with a mode tool: {}",
                tool.name
            )));
        }
        tools.push(tool);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::cursor::prompting::{Mode, PromptAssets};

    fn runtime(mode: Mode) -> String {
        let values = BTreeMap::from([
            ("OPEN_FILES", String::new()),
            ("SELECTED_CONTEXT", String::new()),
            ("ACTION_CONTEXT", String::new()),
            ("TIMESTAMP", "t".into()),
            ("USER_QUERY", "question".into()),
            ("DEBUG_SERVER_ENDPOINT", String::new()),
            ("DEBUG_LOG_PATH", String::new()),
            ("DEBUG_SESSION_ID", String::new()),
        ]);
        PromptCompiler::new(PromptAssets::embedded().expect("embedded prompts"))
            .runtime_message(mode, &values)
            .expect("runtime")
    }

    #[test]
    fn ask_runtime_does_not_offer_a_shell_the_gate_blocks() {
        let text = runtime(Mode::Ask);
        assert!(text.contains("You are now in Ask mode"));
        assert!(text.contains("Ask mode is active."));
        assert!(text.contains("Do not run Shell."));
        assert!(!text.contains("required_permissions"));
        assert!(!text.contains("Run shell commands"));
        assert!(text.contains("3. Provide code examples"));
        assert_query_intact(&text);
    }

    #[test]
    fn debug_runtime_names_the_delete_tool_the_worker_has() {
        let text = runtime(Mode::Debug);
        assert!(text.contains("You are now in Debug mode"));
        assert!(text.contains("Delete tool"));
        assert!(!text.contains("delete_file"));
        assert_query_intact(&text);
    }

    fn assert_query_intact(text: &str) {
        let start = text.find("<user_query>").expect("user query open");
        let end = text.find("</user_query>").expect("user query close");
        let body = text[start + "<user_query>".len()..end].replace('\r', "");
        assert_eq!(body.trim(), "question");
    }

    #[test]
    fn a_fresh_mode_sentence_matches_the_mode_that_was_requested() {
        let needles = [
            (Mode::Agent, "You are now in Agent mode"),
            (Mode::Ask, "You are now in Ask mode"),
            (Mode::Plan, "You are now in Plan mode"),
            (Mode::Debug, "You are now in Debug mode"),
            (Mode::Multitask, "You are now in Multitask mode"),
        ];
        for (mode, needle) in needles {
            let text = runtime(mode);
            let detected = [
                "You are now in Plan mode",
                "You are now in Ask mode",
                "You are now in Debug mode",
                "You are now in Multitask mode",
                "You are now in Agent mode",
            ]
            .into_iter()
            .max_by_key(|candidate| {
                text.rfind(candidate)
                    .map(|index| index as isize)
                    .unwrap_or(-1)
            })
            .filter(|candidate| text.contains(candidate));
            assert_eq!(detected, Some(needle), "{mode:?}");
        }
    }

    #[test]
    fn native_prompt_includes_the_shared_operating_contract() {
        let model = ModelSpec::new("deepseek-v4.1-flash");
        let spec = PromptCompiler::new(PromptAssets::embedded().expect("embedded prompts"))
            .prompt_spec(Mode::Agent, &model, &[], false)
            .expect("prompt spec");
        assert!(spec.instructions.contains("# Operating contract"));
        assert!(spec.instructions.contains("## Definition of done"));
        assert!(spec.instructions.len() > 13_000);
    }
}
