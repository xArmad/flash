//! Deterministic context-ledger compaction planner (D5).
//!
//! This module is unwired in cycle 01: it changes no live request path. Cycle 02
//! wiring by the owner of `api/cursor/inference.rs` replaces
//! `trim_history_to_context` with [`plan_context`].

#![allow(dead_code)]

use sha2::{Digest, Sha256};

use crate::model::{
    estimate_context_tokens, estimate_projected_messages_tokens, ContentPart, ProjectedContent,
    ProjectedMessage, PromptSpec, Role, ToolResultContent,
};

/// Anything at or under this size stays verbatim; only larger tool output is
/// replaced by a retrievable stub (contract v1, layer EVIDENCE).
const EVIDENCE_MIN_CHARS: usize = 2_048;

/// ACTIVE keeps the newest messages up to 25% of the budget (contract v1).
const ACTIVE_BUDGET_DIVISOR: u64 = 4;

/// The versioned set of owner-rule markers (contract v1, layer OWNER).
const OWNER_MARKERS: [&str; 2] = ["<user_query>", "<system_reminder>"];

/// Id of the accepted summary block placed after the OWNER anchor.
const SUMMARY_MESSAGE_ID: &str = "summary";

/// Fixed output of the compaction planner.
#[derive(Clone, Debug, PartialEq)]
pub struct LedgerPlan {
    pub messages: Vec<ProjectedMessage>,
    pub stats: LedgerStats,
}

/// All counters are emitted; `anchor_hash` is bytes in Rust and hex in logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LedgerStats {
    pub messages_before: usize,
    pub messages_after: usize,
    pub owner_kept: usize,
    pub active_kept: usize,
    pub evidence_stubbed: usize,
    pub summaries_reused: usize,
    pub estimated_tokens_before: u64,
    pub estimated_tokens_after: u64,
    pub budget: u64,
    pub anchor_hash: [u8; 32],
    pub dropped_owner_messages: usize,
}

/// Plans a compaction of `history` without editing `prompt` or any live path.
pub(crate) fn plan_context(
    history: &[ProjectedMessage],
    prompt: &PromptSpec,
    budget: u64,
) -> LedgerPlan {
    plan_context_with_details(history, prompt, budget, "unwired-cycle01", None)
}

/// Cycle-02 entry point: the caller supplies the opaque conversation id used in
/// evidence keys and an already-generated summary. No summary is synthesized.
pub(crate) fn plan_context_with_details(
    history: &[ProjectedMessage],
    prompt: &PromptSpec,
    budget: u64,
    conversation_id: &str,
    summary: Option<String>,
) -> LedgerPlan {
    let budget = budget.max(1);
    let messages_before = history.len();
    let estimated_tokens_before = estimate_context_tokens(prompt, history);
    let anchor_hash = anchor_hash(prompt, history);

    if history.is_empty() {
        return LedgerPlan {
            messages: Vec::new(),
            stats: LedgerStats {
                messages_before: 0,
                messages_after: 0,
                owner_kept: 0,
                active_kept: 0,
                evidence_stubbed: 0,
                summaries_reused: 0,
                estimated_tokens_before,
                estimated_tokens_after: estimated_tokens_before,
                budget,
                anchor_hash,
                dropped_owner_messages: 0,
            },
        };
    }

    let owner_flags: Vec<bool> = history.iter().map(is_owner).collect();
    let owner_kept = owner_flags.iter().filter(|owner| **owner).count();
    let active_start = active_start(history, budget);

    // Layers are disjoint: the OWNER anchor holds owner messages older than the
    // ACTIVE suffix, the middle layer holds retrievable evidence, and the newest
    // turn is copied verbatim as the ACTIVE suffix. Owner messages that fall in
    // the ACTIVE suffix are already verbatim there and must not be duplicated.
    let mut anchor = Vec::new();
    let mut evidence = Vec::new();
    let mut evidence_stubbed = 0_usize;
    for index in 0..active_start {
        let message = &history[index];
        if owner_flags[index] {
            anchor.push(message.clone());
            continue;
        }
        match &message.content {
            ProjectedContent::ToolResult(result) => {
                if result.content.chars().count() > EVIDENCE_MIN_CHARS {
                    evidence.push(stubbed_message(message, conversation_id));
                    evidence_stubbed += 1;
                } else {
                    evidence.push(message.clone());
                }
            }
            // Assistant text and tool calls stay verbatim: a call must remain
            // beside its (stubbed) result, and plain assistant text costs little
            // next to the evidence it explains.
            _ => evidence.push(message.clone()),
        }
    }

    let summaries_reused = usize::from(summary.is_some());
    let mut messages =
        Vec::with_capacity(anchor.len() + evidence.len() + history.len() - active_start + 1);
    messages.extend(anchor);
    if let Some(summary) = summary {
        messages.push(summary_message(summary));
    }
    messages.extend(evidence);
    messages.extend_from_slice(&history[active_start..]);

    // An owner anchor never begins with a tool result; only a history with no
    // owner/anchor content can. Strip those, exactly as the old trim does, so a
    // provider is never handed a tool result without its assistant call.
    while messages
        .first()
        .is_some_and(|message| message.role == Role::Tool)
    {
        messages.remove(0);
    }

    // Evidence older than the threshold is stubbed, but a long history can still
    // overflow the budget on messages that each stayed under it. The contract
    // allows any compaction that never drops an OWNER message or the newest
    // turn, so stub the oldest remaining tool output one message at a time
    // until the plan fits. Only the EVIDENCE layer is touched: the ACTIVE suffix
    // and every OWNER message stay byte-identical.
    let mut estimated_tokens_after = estimate_context_tokens(prompt, &messages);
    let evidence_end = messages.len() - (history.len() - active_start);
    let mut index = 0;
    while estimated_tokens_after > budget && index < evidence_end {
        let message = &messages[index];
        if let ProjectedContent::ToolResult(result) = &message.content {
            if !result.content.starts_with("[evidence compressed;") {
                let stub = stubbed_message(message, conversation_id);
                estimated_tokens_after = estimated_tokens_after
                    .saturating_sub(estimate_projected_messages_tokens(std::slice::from_ref(
                        message,
                    )))
                    .saturating_add(estimate_projected_messages_tokens(std::slice::from_ref(
                        &stub,
                    )));
                messages[index] = stub;
                evidence_stubbed += 1;
            }
        }
        index += 1;
    }

    let messages_after = messages.len();
    LedgerPlan {
        messages,
        stats: LedgerStats {
            messages_before,
            messages_after,
            owner_kept,
            active_kept: history.len() - active_start,
            evidence_stubbed,
            summaries_reused,
            estimated_tokens_before,
            estimated_tokens_after,
            budget,
            anchor_hash,
            dropped_owner_messages: 0,
        },
    }
}
/// Index where the verbatim ACTIVE suffix begins.
///
/// The newest turn must always be seen whole, so the suffix begins at the last
/// user message. When the tool round that immediately precedes that turn does
/// not directly follow a user message, the round is the freshest evidence and
/// is kept verbatim with it, so a recent call and its result are never split by
/// stubbing; the extension is taken only while it fits the
/// `ACTIVE_TOKEN_TARGET` (25% of the budget). A round that directly answers a
/// user message is left to the EVIDENCE layer, where its result becomes a stub
/// beside its verbatim call (contract layer order). A history with no user turn
/// keeps the newest suffix that fits the target, with leading tool results
/// stripped because they have no assistant call.
fn active_start(history: &[ProjectedMessage], budget: u64) -> usize {
    let target = (budget / ACTIVE_BUDGET_DIVISOR).max(1);
    let Some(last_user) = history
        .iter()
        .rposition(|message| message.role == Role::User)
    else {
        return no_user_start(history, target);
    };
    let newest_round = history[..last_user]
        .iter()
        .rposition(|message| {
            matches!(&message.content, ProjectedContent::Assistant { calls, .. } if !calls.is_empty())
        })
        .filter(|call_index| {
            call_index
                .checked_sub(1)
                .is_none_or(|before| history[before].role != Role::User)
        });
    if let Some(call_index) = newest_round {
        let tokens = estimate_projected_messages_tokens(&history[call_index..]);
        if tokens <= target {
            return call_index;
        }
    }
    last_user
}

/// A history with no user turn keeps the newest contiguous suffix that fits the
/// target, stripped of leading tool results (they have no assistant call).
fn no_user_start(history: &[ProjectedMessage], target: u64) -> usize {
    let mut kept_tokens = 0_u64;
    let mut start = history.len();
    for index in (0..history.len()).rev() {
        let message_tokens =
            estimate_projected_messages_tokens(std::slice::from_ref(&history[index]));
        if kept_tokens.saturating_add(message_tokens) > target {
            break;
        }
        kept_tokens = kept_tokens.saturating_add(message_tokens);
        start = index;
    }
    while start < history.len() && history[start].role == Role::Tool {
        start += 1;
    }
    start
}

fn is_owner(message: &ProjectedMessage) -> bool {
    if message.role == Role::User {
        return true;
    }
    let text = message_text(message);
    OWNER_MARKERS.iter().any(|marker| text.contains(marker))
}

fn message_text(message: &ProjectedMessage) -> String {
    match &message.content {
        ProjectedContent::Parts(parts) => parts
            .iter()
            .filter_map(|part| match part {
                ContentPart::Text { text } => Some(text.as_str()),
                ContentPart::Image { .. } => None,
            })
            .collect::<Vec<_>>()
            .join(""),
        ProjectedContent::Assistant { text, .. } => text.clone(),
        ProjectedContent::ToolResult(result) => result.content.clone(),
    }
}

fn anchor_hash(prompt: &PromptSpec, history: &[ProjectedMessage]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    if let Ok(canonical) = serde_json::to_vec(&(&prompt.instructions, &prompt.tools)) {
        hasher.update(canonical);
    }
    if let Some(owner) = history.iter().find(|message| is_owner(message)) {
        let text = message_text(owner);
        let mut end = text.len().min(4_096);
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        hasher.update(&text.as_bytes()[..end]);
    }
    hasher.finalize().into()
}

fn stubbed_message(message: &ProjectedMessage, conversation_id: &str) -> ProjectedMessage {
    let ProjectedContent::ToolResult(result) = &message.content else {
        return message.clone();
    };
    ProjectedMessage {
        message_id: message.message_id.clone(),
        role: message.role.clone(),
        content: ProjectedContent::ToolResult(ToolResultContent {
            call_id: result.call_id.clone(),
            name: result.name.clone(),
            content: stub_text(conversation_id, &message.message_id, result),
            is_error: result.is_error,
            image: result.image.clone(),
            provider_parts: Vec::new(),
        }),
    }
}

fn stub_text(conversation_id: &str, message_id: &str, result: &ToolResultContent) -> String {
    let digest = hex::encode(Sha256::digest(result.content.as_bytes()));
    let original_chars = result.content.chars().count();
    let gist = result
        .content
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.chars().take(200).collect::<String>())
        .unwrap_or_default();
    format!(
        "[evidence compressed; retrieve with evidence://{conversation_id}/{message_id}]\n\
         tool={} call_id={} sha256={digest} chars={original_chars}\n{gist}",
        result.name, result.call_id
    )
}

fn summary_message(summary: String) -> ProjectedMessage {
    ProjectedMessage {
        message_id: SUMMARY_MESSAGE_ID.into(),
        role: Role::System,
        content: ProjectedContent::Parts(vec![ContentPart::Text { text: summary }]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ToolCallContent, ToolDefinition};
    use sha2::{Digest, Sha256};

    const BUDGET: u64 = 883_616;
    const OLD_TOOL_COUNT: usize = 1_800;
    const OWNER_NEEDLE: &str = "OWNER_NEEDLE_7 keep this owner sentence verbatim";

    fn prompt() -> PromptSpec {
        PromptSpec {
            instructions: "stable instructions for the model".into(),
            tools: vec![ToolDefinition {
                name: "Read".into(),
                description: "Read a file".into(),
                parameters: serde_json::json!({"type": "object", "properties": {"path": {"type": "string"}}}),
            }],
        }
    }

    fn text_message(
        id: impl Into<String>,
        role: Role,
        text: impl Into<String>,
    ) -> ProjectedMessage {
        ProjectedMessage {
            message_id: id.into(),
            role,
            content: ProjectedContent::Parts(vec![ContentPart::Text { text: text.into() }]),
        }
    }

    fn tool_result(
        id: impl Into<String>,
        call_id: impl Into<String>,
        name: impl Into<String>,
        content: String,
    ) -> ProjectedMessage {
        ProjectedMessage {
            message_id: id.into(),
            role: Role::Tool,
            content: ProjectedContent::ToolResult(ToolResultContent {
                call_id: call_id.into(),
                name: name.into(),
                content,
                is_error: false,
                image: None,
                provider_parts: Vec::new(),
            }),
        }
    }

    fn assistant_call(
        id: impl Into<String>,
        call_id: impl Into<String>,
        name: impl Into<String>,
    ) -> ProjectedMessage {
        ProjectedMessage {
            message_id: id.into(),
            role: Role::Assistant,
            content: ProjectedContent::Assistant {
                text: String::new(),
                thinking: String::new(),
                replay_state: None,
                calls: vec![ToolCallContent {
                    index: 0,
                    call_id: call_id.into(),
                    name: name.into(),
                    arguments: serde_json::json!({}),
                }],
            },
        }
    }

    fn all_text(messages: &[ProjectedMessage]) -> String {
        let mut text = String::new();
        for message in messages {
            match &message.content {
                ProjectedContent::Parts(parts) => {
                    for part in parts {
                        if let ContentPart::Text { text: value } = part {
                            text.push_str(value);
                        }
                    }
                }
                ProjectedContent::Assistant {
                    text: value,
                    thinking,
                    ..
                } => {
                    text.push_str(value);
                    text.push_str(thinking);
                }
                ProjectedContent::ToolResult(result) => text.push_str(&result.content),
            }
        }
        text
    }

    fn count_occurrences(haystack: &str, needle: &str) -> usize {
        if needle.is_empty() {
            return 0;
        }
        haystack
            .as_bytes()
            .windows(needle.len())
            .filter(|window| *window == needle.as_bytes())
            .count()
    }

    fn expected_anchor_hash(prompt: &PromptSpec, history: &[ProjectedMessage]) -> [u8; 32] {
        let mut hasher = Sha256::new();
        let canonical = serde_json::to_vec(&(&prompt.instructions, &prompt.tools)).unwrap();
        hasher.update(canonical);
        if let Some(owner) = history.iter().find(|message| {
            message.role == Role::User
                || all_text(std::slice::from_ref(message)).contains("<user_query>")
        }) {
            let bytes = all_text(std::slice::from_ref(owner));
            let end = bytes.len().min(4096);
            hasher.update(&bytes.as_bytes()[..end]);
        }
        hasher.finalize().into()
    }

    fn driven_history() -> Vec<ProjectedMessage> {
        let mut history = Vec::with_capacity(1_900);
        history.push(text_message("m0", Role::User, "session start"));
        for index in 1..7 {
            history.push(text_message(
                format!("pre-{index}"),
                Role::Assistant,
                format!("interleaved assistant text {index}"),
            ));
        }
        history.push(text_message("m7", Role::User, OWNER_NEEDLE));
        assert_eq!(history.len(), 8, "owner needle must sit at index 7");

        for index in 0..OLD_TOOL_COUNT {
            let needle = format!("OLD_TOOL_NEEDLE_{index}");
            history.push(tool_result(
                format!("old-tool-{index}"),
                format!("old-call-{index}"),
                "Read",
                format!("old evidence line {index}\n{}", needle.repeat(120)),
            ));
        }

        for index in 0..88 {
            history.push(text_message(
                format!("recent-text-{index}"),
                Role::Assistant,
                format!("recent assistant text {index}"),
            ));
        }
        history.push(assistant_call("recent-call-msg", "call-recent", "Read"));
        history.push(tool_result(
            "recent-result",
            "call-recent",
            "Read",
            format!("recent evidence line\n{}", "RECENT_NEEDLE".repeat(200)),
        ));
        history.push(text_message(
            "recent-final-text",
            Role::Assistant,
            "final assistant note",
        ));
        history.push(text_message("m-final", Role::User, "FINAL_TURN please continue"));
        assert_eq!(history.len(), 1_900);
        history
    }

    #[test]
    fn ledger_preserves_owner_text_and_compacts_old_evidence_within_budget() {
        let prompt = prompt();
        let history = driven_history();
        let expected_hash = expected_anchor_hash(&prompt, &history);
        assert!(
            estimate_context_tokens(&prompt, &history) > BUDGET,
            "fixture must actually exceed the 1M-window budget"
        );

        let plan = plan_context(&history, &prompt, BUDGET);
        let text = all_text(&plan.messages);

        assert_eq!(count_occurrences(&text, OWNER_NEEDLE), 1);
        assert_eq!(plan.stats.dropped_owner_messages, 0);

        for index in 0..OLD_TOOL_COUNT {
            assert!(
                !text.contains(&format!("OLD_TOOL_NEEDLE_{index}")),
                "old tool needle {index} survived compaction"
            );
            let id = format!("old-tool-{index}");
            let message = plan
                .messages
                .iter()
                .find(|message| message.message_id == id)
                .unwrap_or_else(|| panic!("missing stub for {id}"));
            let ProjectedContent::ToolResult(result) = &message.content else {
                panic!("{id} is no longer a tool result");
            };
            assert!(result.content.contains("evidence://"), "{id} has no retrieval key");
            assert!(result.content.contains(&id), "{id} key omits the message id");
            assert!(result.content.contains("tool=Read"), "{id} stub omits the tool name");
            assert!(
                result.content.contains(&format!("call_id=old-call-{index}")),
                "{id} stub omits the call id"
            );
        }
        assert_eq!(plan.stats.evidence_stubbed, OLD_TOOL_COUNT);
        assert_eq!(plan.stats.anchor_hash, expected_hash);
        assert_eq!(plan.stats.messages_before, history.len());
        assert_eq!(plan.stats.messages_after, plan.messages.len());
        assert!(plan.stats.estimated_tokens_after <= BUDGET);
        assert_eq!(plan.stats.budget, BUDGET);
        assert!(
            plan.messages
                .first()
                .is_some_and(|message| matches!(message.role, Role::User | Role::System)),
            "output must begin at a user or system message"
        );
        assert!(plan.messages.first().is_some_and(|message| message.role != Role::Tool));
    }

    #[test]
    fn empty_history_has_zero_counters_and_a_prompt_only_anchor() {
        let plan = plan_context(&[], &prompt(), 0);
        assert!(plan.messages.is_empty());
        assert_eq!(plan.stats.budget, 1);
        assert_eq!(plan.stats.messages_before, 0);
        assert_eq!(plan.stats.messages_after, 0);
        assert_eq!(plan.stats.owner_kept, 0);
        assert_eq!(plan.stats.active_kept, 0);
        assert_eq!(plan.stats.evidence_stubbed, 0);
        assert_eq!(plan.stats.summaries_reused, 0);
        assert_eq!(plan.stats.dropped_owner_messages, 0);
        assert_eq!(plan.stats.anchor_hash, expected_anchor_hash(&prompt(), &[]));
    }

    #[test]
    fn owner_messages_survive_even_when_they_alone_exceed_budget() {
        let prompt = prompt();
        let history = vec![
            text_message("owner-a", Role::User, "first owner ".repeat(400)),
            text_message("owner-b", Role::User, "second owner ".repeat(400)),
        ];
        let plan = plan_context(&history, &prompt, 1);
        assert_eq!(plan.messages.len(), 2);
        assert_eq!(plan.messages[0].message_id, "owner-a");
        assert_eq!(plan.messages[1].message_id, "owner-b");
        assert_eq!(plan.stats.owner_kept, 2);
        assert_eq!(plan.stats.dropped_owner_messages, 0);
        assert!(plan.stats.estimated_tokens_after > plan.stats.budget);
    }

    #[test]
    fn no_user_history_drops_leading_tool_results() {
        let prompt = prompt();
        let history = vec![
            tool_result("orphan", "call-0", "Read", "orphan output".into()),
            text_message("assistant-1", Role::Assistant, "final assistant text"),
        ];
        let plan = plan_context(&history, &prompt, BUDGET);
        assert!(plan.messages.first().is_some_and(|message| message.role != Role::Tool));
        assert_eq!(plan.stats.dropped_owner_messages, 0);
    }

    #[test]
    fn owner_rule_marker_in_assistant_text_is_kept_verbatim() {
        let prompt = prompt();
        let history = vec![
            text_message("system-owner", Role::System, "rules <user_query> marked </user_query>"),
            text_message("assistant-owner", Role::Assistant, "note <system_reminder> marked"),
            text_message("user-1", Role::User, "real user turn"),
        ];
        let plan = plan_context(&history, &prompt, BUDGET);
        assert_eq!(plan.stats.owner_kept, 3);
        assert_eq!(
            plan.messages.iter().map(|message| message.message_id.as_str()).collect::<Vec<_>>(),
            vec!["system-owner", "assistant-owner", "user-1"]
        );
    }

    #[test]
    fn stub_shape_is_exact_and_summary_is_reused_after_the_owner_anchor() {
        let prompt = prompt();
        // The contract only stubs tool output above EVIDENCE_MIN_CHARS, so the
        // fixture carries a real-sized payload; the expected text is derived
        // from the same contract inputs (digest, char count, first line).
        let result_content = format!("first line of evidence\n{}", "secret old needle ".repeat(200));
        assert!(result_content.chars().count() > EVIDENCE_MIN_CHARS);
        let history = vec![
            text_message("user-1", Role::User, "owner request"),
            assistant_call("call-msg", "call-9", "Read"),
            tool_result("result-9", "call-9", "Read", result_content.clone()),
            text_message("user-2", Role::User, "latest owner request"),
        ];
        let summary = "[context-ledger summary v1; from_message=user-1; to_message=user-2; generated_at_ms=42]\n- owner request".to_string();

        let plan = plan_context_with_details(
            &history,
            &prompt,
            BUDGET,
            "conversation-42",
            Some(summary.clone()),
        );
        let stub = plan
            .messages
            .iter()
            .find(|message| message.message_id == "result-9")
            .unwrap();
        let ProjectedContent::ToolResult(result) = &stub.content else {
            panic!("result-9 must remain a tool result");
        };
        let mut hasher = Sha256::new();
        hasher.update(result_content.as_bytes());
        let digest = hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        assert_eq!(
            result.content,
            format!(
                "[evidence compressed; retrieve with evidence://conversation-42/result-9]\ntool=Read call_id=call-9 sha256={digest} chars={}\nfirst line of evidence",
                result_content.chars().count()
            )
        );
        assert_eq!(plan.stats.summaries_reused, 1);
        assert_eq!(plan.messages[1].message_id, "summary");
        assert_eq!(plan.messages[1].role, Role::System);
        assert_eq!(all_text(std::slice::from_ref(&plan.messages[1])), summary);
        let ids = plan
            .messages
            .iter()
            .map(|message| message.message_id.as_str())
            .collect::<Vec<_>>();
        assert_eq!(ids, vec!["user-1", "summary", "call-msg", "result-9", "user-2"]);
    }
}
