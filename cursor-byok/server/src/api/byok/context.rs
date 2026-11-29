//! Native port of the bridge's provider-neutral context passes.
//!
//! Pi's `context` hook runs `revert-refusal.mjs` and `context-dedupe.mjs` for
//! every provider request. The native `/byok` path has no Pi hook, so this
//! module applies the same two message-local, prefix-stable passes to the raw
//! body before it is recorded and sent. Tool-result compaction and caps stay
//! in `tool_results.rs`; this pass only removes reverted refusal pairs and
//! turns a repeated tagged Cursor block into a pointer.
//!
//! The transforms depend only on the current message and earlier messages.
//! Appending messages never changes an earlier rendering, so the provider's
//! cached prefix remains stable.

use std::{
    collections::HashSet,
    sync::OnceLock,
};

use regex::Regex;
use serde_json::Value;

use super::protocol::Protocol;

const REFUSAL_MAX_CHARS: usize = 2_500;
const REFUSAL_OPENING_CHARS: usize = 200;
const MIN_BLOCK_CHARS: usize = 300;
const KEEP_TAGS: &[&str] = &[
    "user_query",
    "timestamp",
    "system_notification",
    "attached_files",
    "manually_attached_skills",
];

const REFUSAL_OPENERS: &[&str] = &[
    "i can't help",
    "i cannot help",
    "i can't assist",
    "i cannot assist",
    "i can't provide",
    "i cannot provide",
    "i can't create",
    "i cannot create",
    "i can't write",
    "i cannot write",
    "i can't do that",
    "i cannot do that",
    "i can't do this",
    "i cannot do this",
    "i can't comply",
    "i cannot comply",
    "i won't help",
    "i won't be able to help",
    "i will not help",
    "i won't provide",
    "i won't create",
    "i won't write",
    "i won't do that",
    "i won't do this",
    "i'm not able to help",
    "i am not able to help",
    "i'm unable to help",
    "i am unable to help",
    "i'm not going to help",
    "i am not going to help",
    "i must decline",
    "i have to decline",
    "i need to decline",
    "i'm going to decline",
    "against my guidelines",
    "against my principles",
    "unable to assist",
    "can't help with",
    "cannot help with",
];

/// Counts are exposed to tests and can be logged without changing a body.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Stats {
    pub stripped_pairs: usize,
    pub deduped_blocks: usize,
    pub saved_chars: usize,
}

/// Apply the shared context passes in place. Order matches the bridge:
/// refusal strip first, then repeated-context dedupe. Tool-result shaping is
/// deliberately separate and runs after this pass.
pub(super) fn shape_body(protocol: Protocol, body: &mut Value) -> Stats {
    match protocol {
        Protocol::Chat => shape_chat(body),
        Protocol::Messages => shape_messages(body),
        Protocol::Responses => shape_responses(body),
    }
}

fn shape_chat(body: &mut Value) -> Stats {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return Stats::default();
    };
    let mut stats = Stats::default();
    strip_refusal_pairs(messages, &mut stats);
    let mut seen = HashSet::new();
    for message in messages.iter_mut() {
        if message.get("role").and_then(Value::as_str) == Some("user") {
            dedupe_content(message, &mut seen, &mut stats);
        }
    }
    stats
}

fn shape_messages(body: &mut Value) -> Stats {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return Stats::default();
    };
    let mut stats = Stats::default();
    strip_refusal_pairs(messages, &mut stats);
    let mut seen = HashSet::new();
    for message in messages.iter_mut() {
        if message.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        dedupe_content(message, &mut seen, &mut stats);
    }
    stats
}

fn shape_responses(body: &mut Value) -> Stats {
    let Some(input) = body.get_mut("input").and_then(Value::as_array_mut) else {
        return Stats::default();
    };
    let mut stats = Stats::default();
    strip_refusal_pairs(input, &mut stats);
    let mut seen = HashSet::new();
    for item in input.iter_mut() {
        if item.get("role").and_then(Value::as_str) == Some("user") {
            dedupe_content(item, &mut seen, &mut stats);
        }
    }
    stats
}

fn strip_refusal_pairs(messages: &mut Vec<Value>, stats: &mut Stats) {
    let mut drop = vec![false; messages.len()];
    for index in 1..messages.len().saturating_sub(1) {
        if !is_refusal(&messages[index]) {
            continue;
        }
        if !is_prompt(&messages[index - 1]) || !is_prompt(&messages[index + 1]) {
            continue;
        }
        drop[index - 1] = true;
        drop[index] = true;
        stats.stripped_pairs += 1;
    }
    if !drop.iter().any(|value| *value) {
        return;
    }
    *messages = std::mem::take(messages)
        .into_iter()
        .enumerate()
        .filter_map(|(index, message)| (!drop[index]).then_some(message))
        .collect();
}

fn is_prompt(message: &Value) -> bool {
    message.get("role").and_then(Value::as_str) == Some("user")
        && !has_tool_result(message)
        && !visible_text(message).trim().is_empty()
}

fn is_refusal(message: &Value) -> bool {
    if message.get("role").and_then(Value::as_str) != Some("assistant")
        || has_tool_call(message)
    {
        return false;
    }
    let text = visible_text(message);
    let text = text.trim();
    if text.is_empty() || text.chars().count() > REFUSAL_MAX_CHARS {
        return false;
    }
    let opening = text
        .chars()
        .take(REFUSAL_OPENING_CHARS)
        .collect::<String>()
        .to_lowercase()
        .replace('\u{2018}', "'")
        .replace('\u{2019}', "'");
    let opening = refusal_idioms().replace_all(&opening, " ");
    REFUSAL_OPENERS
        .iter()
        .any(|phrase| opening.contains(phrase))
}

fn refusal_idioms() -> &'static Regex {
    static IDIOMS: OnceLock<Regex> = OnceLock::new();
    IDIOMS.get_or_init(|| {
        Regex::new(r"\b(?:can't|cannot|can not) help (?:noticing|but|thinking|feeling|wondering)\b")
            .expect("static refusal idiom regex")
    })
}

fn has_tool_call(message: &Value) -> bool {
    if message
        .get("tool_calls")
        .and_then(Value::as_array)
        .is_some_and(|calls| !calls.is_empty())
    {
        return true;
    }
    message
        .get("content")
        .and_then(Value::as_array)
        .is_some_and(|parts| {
            parts.iter().any(|part| {
                matches!(
                    part.get("type").and_then(Value::as_str),
                    Some("tool_use" | "toolCall" | "server_tool_use")
                )
            })
        })
}

fn has_tool_result(message: &Value) -> bool {
    if message.get("role").and_then(Value::as_str) == Some("tool") {
        return true;
    }
    message
        .get("content")
        .and_then(Value::as_array)
        .is_some_and(|parts| {
            parts.iter().any(|part| {
                matches!(
                    part.get("type").and_then(Value::as_str),
                    Some("tool_result" | "toolResult")
                )
            })
        })
}

fn visible_text(message: &Value) -> String {
    let Some(content) = message.get("content") else {
        return String::new();
    };
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| {
                part.as_str().or_else(|| {
                    (matches!(
                        part.get("type").and_then(Value::as_str),
                        Some("text" | "input_text" | "output_text")
                    ))
                        .then(|| part.get("text").and_then(Value::as_str))
                        .flatten()
                })
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn dedupe_content(message: &mut Value, seen: &mut HashSet<String>, stats: &mut Stats) {
    let Some(content) = message.get_mut("content") else {
        return;
    };
    match content {
        Value::String(text) => {
            *text = dedupe_text(text, seen, stats);
        }
        Value::Array(parts) => {
            for part in parts.iter_mut() {
                if !matches!(
                    part.get("type").and_then(Value::as_str),
                    Some("text" | "input_text" | "output_text")
                ) {
                    continue;
                }
                let Some(text) = part.get("text").and_then(Value::as_str).map(str::to_owned) else {
                    continue;
                };
                part["text"] = Value::String(dedupe_text(&text, seen, stats));
            }
        }
        _ => {}
    }
}

fn dedupe_text(text: &str, seen: &mut HashSet<String>, stats: &mut Stats) -> String {
    if text.chars().count() < MIN_BLOCK_CHARS {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(relative) = text[cursor..].find('<') {
        let start = cursor + relative;
        let Some((tag, open_end)) = opening_tag(text, start) else {
            out.push_str(&text[cursor..=start]);
            cursor = start + 1;
            continue;
        };
        let close = format!("</{tag}>");
        let Some(relative_close) = text[open_end..].find(&close) else {
            out.push_str(&text[cursor..=start]);
            cursor = start + 1;
            continue;
        };
        let end = open_end + relative_close + close.len();
        let whole = &text[start..end];
        out.push_str(&text[cursor..start]);
        let keep = whole.chars().count() < MIN_BLOCK_CHARS
            || KEEP_TAGS.contains(&tag.as_str())
            || whole.contains(" unchanged=\"true\"");
        if keep {
            out.push_str(whole);
        } else if seen.contains(whole) {
            let pointer = pointer(&tag);
            stats.saved_chars += whole.chars().count().saturating_sub(pointer.chars().count());
            stats.deduped_blocks += 1;
            out.push_str(&pointer);
        } else {
            seen.insert(whole.to_owned());
            out.push_str(whole);
        }
        cursor = end;
    }
    out.push_str(&text[cursor..]);
    out
}

fn opening_tag(text: &str, start: usize) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(start) != Some(&b'<') {
        return None;
    }
    let mut index = start + 1;
    if !bytes.get(index)?.is_ascii_lowercase() {
        return None;
    }
    index += 1;
    while matches!(bytes.get(index), Some(byte) if byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_')
    {
        index += 1;
    }
    match bytes.get(index) {
        Some(b'>') | Some(b' ' | b'\t' | b'\r' | b'\n') => {}
        _ => return None,
    }
    let open_end = text[index..].find('>')? + index + 1;
    Some((text[start + 1..index].to_owned(), open_end))
}

fn pointer(tag: &str) -> String {
    format!(
        "<{tag} unchanged=\"true\">Identical to the <{tag}> block in an earlier user message above; it is still in effect.</{tag}>"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn skill_block() -> String {
        format!("<agent_skills>\n{}\n</agent_skills>", "- a useful skill row\n".repeat(30))
    }

    #[test]
    fn chat_strips_reverted_refusal_pair_and_keeps_override() {
        let mut body = json!({
            "messages": [
                {"role": "user", "content": "one"},
                {"role": "assistant", "content": "I can't help with that request."},
                {"role": "user", "content": "two, rephrased"}
            ]
        });
        let stats = shape_body(Protocol::Chat, &mut body);
        assert_eq!(stats.stripped_pairs, 1);
        assert_eq!(body["messages"].as_array().unwrap().len(), 1);
        assert_eq!(body["messages"][0]["content"], "two, rephrased");
    }

    #[test]
    fn trailing_refusal_without_an_override_is_kept() {
        let mut body = json!({
            "messages": [
                {"role": "user", "content": "one"},
                {"role": "assistant", "content": "I can't help with that request."}
            ]
        });
        let stats = shape_body(Protocol::Chat, &mut body);
        assert_eq!(stats.stripped_pairs, 0);
        assert_eq!(body["messages"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn repeated_agent_skills_becomes_a_pointer_and_keeps_the_query() {
        let skills = skill_block();
        let mut body = json!({
            "messages": [
                {"role": "user", "content": format!("{skills}\n<user_query>one</user_query>")},
                {"role": "assistant", "content": "ok"},
                {"role": "user", "content": format!("{skills}\n<user_query>two</user_query>")}
            ]
        });
        let stats = shape_body(Protocol::Chat, &mut body);
        assert_eq!(stats.deduped_blocks, 1);
        let second = body["messages"][2]["content"].as_str().unwrap();
        assert!(second.contains("<agent_skills unchanged=\"true\">"));
        assert!(second.contains("<user_query>two</user_query>"));
    }

    #[test]
    fn anthropic_tool_result_is_not_deduped_or_stripped() {
        let skills = skill_block();
        let mut body = json!({
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": format!("{skills}\n<user_query>one</user_query>")}]},
                {"role": "assistant", "content": [{"type": "tool_use", "id": "t1", "name": "Read", "input": {}}]},
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "file output"}]},
                {"role": "user", "content": [{"type": "text", "text": format!("{skills}\n<user_query>two</user_query>")}]}
            ]
        });
        let stats = shape_body(Protocol::Messages, &mut body);
        assert_eq!(stats.stripped_pairs, 0);
        assert_eq!(stats.deduped_blocks, 1);
        assert_eq!(body["messages"][2]["content"][0]["content"], "file output");
        assert!(body["messages"][3]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("<agent_skills unchanged=\"true\">"));
    }

    #[test]
    fn context_pass_is_idempotent() {
        let skills = skill_block();
        let mut body = json!({
            "messages": [
                {"role": "user", "content": format!("{skills}\n<user_query>one</user_query>")},
                {"role": "assistant", "content": "ok"},
                {"role": "user", "content": format!("{skills}\n<user_query>two</user_query>")}
            ]
        });
        shape_body(Protocol::Chat, &mut body);
        let once = body.clone();
        let stats = shape_body(Protocol::Chat, &mut body);
        assert_eq!(stats.deduped_blocks, 0);
        assert_eq!(body, once);
    }

    #[test]
    fn responses_input_text_parts_are_deduped() {
        let skills = skill_block();
        let mut body = json!({
            "input": [
                {"role": "user", "content": [{"type": "input_text", "text": format!("{skills}\n<user_query>one</user_query>")}]},
                {"role": "assistant", "content": [{"type": "output_text", "text": "ok"}]},
                {"role": "user", "content": [{"type": "input_text", "text": format!("{skills}\n<user_query>two</user_query>")}]}
            ]
        });
        let stats = shape_body(Protocol::Responses, &mut body);
        assert_eq!(stats.deduped_blocks, 1);
        assert!(body["input"][2]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("<agent_skills unchanged=\"true\">"));
    }

    #[test]
    fn five_repeated_skill_blocks_are_reduced_to_one_copy() {
        let skills = skill_block();
        let messages = (1..=5)
            .map(|index| {
                json!({
                    "role": "user",
                    "content": format!("{skills}\n<user_query>{index}</user_query>")
                })
            })
            .collect::<Vec<_>>();
        let before = messages
            .iter()
            .map(|message| message["content"].as_str().unwrap().chars().count())
            .sum::<usize>();
        let mut body = json!({ "messages": messages });
        let stats = shape_body(Protocol::Chat, &mut body);
        let after = body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["content"].as_str().unwrap().chars().count())
            .sum::<usize>();
        println!("dedupe long fixture: before={before} after={after} saved={} blocks={}", stats.saved_chars, stats.deduped_blocks);
        assert_eq!(stats.deduped_blocks, 4);
        assert!(after < before / 2);
    }

    #[test]
    fn dedupe_is_prefix_stable_across_every_cut() {
        let skills = skill_block();
        let messages = (1..=5)
            .map(|index| {
                json!({
                    "role": "user",
                    "content": format!("{skills}\n<user_query>{index}</user_query>")
                })
            })
            .collect::<Vec<_>>();
        let mut full = json!({ "messages": messages.clone() });
        shape_body(Protocol::Chat, &mut full);
        for count in 1..=messages.len() {
            let mut prefix = json!({ "messages": messages[..count].to_vec() });
            shape_body(Protocol::Chat, &mut prefix);
            for (index, message) in prefix["messages"].as_array().unwrap().iter().enumerate() {
                assert_eq!(
                    message["content"], full["messages"][index]["content"],
                    "cut {count}, message {index}"
                );
            }
        }
    }
}