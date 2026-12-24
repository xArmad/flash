//! Reminds a model that keeps looking things up without writing or changing anything.
//!
//! Chat b17d11be (2026-12-22) made 374 tool calls over 98 replies with no edit
//! and no visible text, and planned the same feature again on most of them.
//!
//! A reminder's place depends only on the messages before it, so it stays put
//! while the chat grows and the provider's cached prefix survives.

use crate::model::{ContentPart, ProjectedContent, ProjectedMessage, Role, ToolCallContent};

const FIRST_AFTER_ROUNDS: usize = 20;
const REPEAT_EVERY_ROUNDS: usize = 5;

const REMINDER: &str = "<system_reminder>You have made many tool calls in a row without writing anything the user can see or changing a file. Write down now, in a few lines, what you have found and what you have decided. If the task needs a change, make the first edit next. If it is a question or a review, answer it. Look something up again only if you cannot continue without it.</system_reminder>";

const LOOKUPS: &[&str] = &[
    "Read",
    "Grep",
    "Glob",
    "SembleSearch",
    "SembleFindRelated",
    "SearchConversations",
    "WebSearch",
    "WebFetch",
    "ReadLints",
    "GetMcpTools",
    "FetchMcpResource",
];

/// Tools that move the task forward. Anything in neither list (MCP calls, a
/// command that does not only read) can be either, so it does not count and does
/// not reset the count.
const PROGRESS: &[&str] = &[
    "StrReplace",
    "Write",
    "EditNotebook",
    "Delete",
    "TodoWrite",
    "Task",
    "CreatePlan",
    "AskQuestion",
    "GenerateImage",
    "SwitchMode",
];

const READING_COMMANDS: &[&str] = &[
    "get-content",
    "gc",
    "cat",
    "type",
    "head",
    "tail",
    "sed",
    "wc",
    "rg",
    "grep",
    "findstr",
    "select-string",
    "get-childitem",
    "gci",
    "ls",
    "dir",
    "find",
    "test-path",
    "get-item",
];

const READING_GIT: &[&str] = &[
    "log", "show", "diff", "status", "blame", "grep", "ls-files", "branch",
];

/// Whether a command's first step only reads; a `cd` before it does not count.
/// The first step is enough: over 1,443 DeepSeek chats this made a reminder due
/// after 0.5% of replies, and a wrong guess costs one reminder.
fn only_reads(command: &str) -> bool {
    for step in command.replace("&&", ";").split([';', '\n']) {
        let step = match step.trim().split_once('=') {
            Some((name, value)) if is_variable(name) => value,
            _ => step,
        };
        let mut words = step
            .trim_start_matches(|c: char| c.is_whitespace() || "(@&".contains(c))
            .split_whitespace();
        let first = words.next().unwrap_or_default().to_ascii_lowercase();
        match first.as_str() {
            "" | "cd" | "set-location" | "push-location" => {}
            "git" => {
                let verb = match words.next() {
                    Some("-C") => words.nth(1),
                    verb => verb,
                };
                return verb.is_some_and(|verb| READING_GIT.contains(&verb));
            }
            _ => return READING_COMMANDS.contains(&first.as_str()),
        }
    }
    false
}

fn is_variable(name: &str) -> bool {
    name.trim_end().strip_prefix('$').is_some_and(|name| {
        name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == ':')
    })
}

fn is_lookup(call: &ToolCallContent) -> bool {
    LOOKUPS.contains(&call.name.as_str())
        || call.name == "Shell"
            && call.arguments["command"].as_str().is_some_and(only_reads)
}

/// Ids of the messages a reminder follows. Taken from the whole history, before
/// any trim, so a moved cut does not move the reminders.
pub(super) fn due_after(history: &[ProjectedMessage]) -> Vec<String> {
    let mut due = Vec::new();
    let mut rounds = 0_usize;
    let mut looked_up = false;
    for (index, message) in history.iter().enumerate() {
        match &message.content {
            ProjectedContent::Parts(_) => rounds = 0,
            ProjectedContent::Assistant { text, calls, .. } => {
                let progressed = calls.iter().any(|call| PROGRESS.contains(&call.name.as_str()));
                looked_up = false;
                if !text.trim().is_empty() || progressed {
                    rounds = 0;
                } else if calls.iter().any(is_lookup) {
                    looked_up = true;
                    rounds += 1;
                }
            }
            ProjectedContent::ToolResult(_) => {
                let ends_round = history
                    .get(index + 1)
                    .is_none_or(|next| next.role != Role::Tool);
                let is_due = rounds >= FIRST_AFTER_ROUNDS
                    && (rounds - FIRST_AFTER_ROUNDS) % REPEAT_EVERY_ROUNDS == 0;
                if ends_round && looked_up && is_due {
                    due.push(message.message_id.clone());
                }
            }
        }
    }
    due
}

pub(super) fn insert(history: &mut Vec<ProjectedMessage>, due: &[String]) {
    *history = std::mem::take(history)
        .into_iter()
        .flat_map(|message| {
            let reminder = due
                .contains(&message.message_id)
                .then(|| ProjectedMessage {
                    message_id: format!("{}:reminder", message.message_id),
                    role: Role::User,
                    content: ProjectedContent::Parts(vec![ContentPart::Text {
                        text: REMINDER.into(),
                    }]),
                });
            std::iter::once(message).chain(reminder)
        })
        .collect();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ToolResultContent;

    fn request() -> ProjectedMessage {
        ProjectedMessage {
            message_id: "request".into(),
            role: Role::User,
            content: ProjectedContent::Parts(vec![ContentPart::Text {
                text: "build it".into(),
            }]),
        }
    }

    /// One reply that says `text` and calls `tools`, with their results.
    fn round(id: usize, text: &str, tools: &[&str]) -> Vec<ProjectedMessage> {
        let calls = tools
            .iter()
            .enumerate()
            .map(|(index, name)| ToolCallContent {
                index,
                call_id: format!("{id}-{index}"),
                name: (*name).into(),
                arguments: serde_json::json!({}),
            })
            .collect::<Vec<_>>();
        let results = calls
            .iter()
            .map(|call| ProjectedMessage {
                message_id: format!("result-{}", call.call_id),
                role: Role::Tool,
                content: ProjectedContent::ToolResult(ToolResultContent {
                    call_id: call.call_id.clone(),
                    name: call.name.clone(),
                    content: "output".into(),
                    is_error: false,
                    image: None,
                    provider_parts: Vec::new(),
                }),
            })
            .collect::<Vec<_>>();
        let mut messages = vec![ProjectedMessage {
            message_id: format!("reply-{id}"),
            role: Role::Assistant,
            content: ProjectedContent::Assistant {
                text: text.into(),
                thinking: String::new(),
                replay_state: None,
                calls,
            },
        }];
        messages.extend(results);
        messages
    }

    fn lookups(count: usize) -> Vec<ProjectedMessage> {
        let mut history = vec![request()];
        history.extend((1..=count).flat_map(|id| round(id, "", &["Read", "Grep"])));
        history
    }

    #[test]
    fn a_long_run_of_lookups_is_reminded_after_its_last_result() {
        assert!(due_after(&lookups(19)).is_empty());
        assert_eq!(due_after(&lookups(24)), ["result-20-1"]);
        assert_eq!(due_after(&lookups(25)), ["result-20-1", "result-25-1"]);
    }

    #[test]
    fn text_an_edit_or_a_new_request_starts_the_count_again() {
        for reset in [
            round(100, "Here is what I found.", &["Read"]),
            round(100, "", &["Read", "StrReplace"]),
            vec![request()],
        ] {
            let mut history = lookups(19);
            history.extend(reset);
            history.extend((201..=219).flat_map(|id| round(id, "", &["Read"])));
            assert!(due_after(&history).is_empty());
        }
    }

    fn shell(id: usize, command: &str) -> Vec<ProjectedMessage> {
        let mut messages = round(id, "", &["Shell"]);
        if let ProjectedContent::Assistant { calls, .. } = &mut messages[0].content {
            calls[0].arguments = serde_json::json!({ "command": command });
        }
        messages
    }

    /// The runs of 2026-12-23 read files through the shell: their first edits came
    /// at replies 50 and 52, and no reminder was ever due.
    #[test]
    fn a_command_that_only_reads_is_a_lookup() {
        for command in [
            "Get-Content bridge\\goal.mjs -TotalCount 260",
            "$lines = Get-Content docs\\CHANGES.md; $lines[180..485] -join \"\\n\"",
            "(Get-Content src/a.ts).Count",
            "cd C:\\repo; rg -n \"goal|judge\" src",
            "cd /repo && git -C . log --oneline -5",
            "git diff HEAD~1",
        ] {
            let mut history = lookups(19);
            history.extend(shell(100, command));
            assert_eq!(due_after(&history), ["result-100-0"], "{command}");
        }
    }

    #[test]
    fn a_command_that_does_something_is_not() {
        for command in [
            "cargo test",
            "node bridge/_run_proofs.mjs --offline",
            "cd C:\\repo; npm run build | Select-Object -Last 5",
            "git commit -F message.txt",
            "$t = [IO.File]::ReadAllText('a'); [IO.File]::WriteAllText('a', $t)",
            "",
        ] {
            let mut history = lookups(19);
            history.extend(shell(100, command));
            assert!(due_after(&history).is_empty(), "{command}");
        }
    }

    #[test]
    fn other_commands_neither_count_nor_reset() {
        let mut history = lookups(19);
        history.extend((100..130).flat_map(|id| round(id, "", &["Shell"])));
        assert!(due_after(&history).is_empty());
        history.extend(round(200, "", &["Read"]));
        assert_eq!(due_after(&history), ["result-200-0"]);
    }

    #[test]
    fn reminders_stay_where_they_are_while_the_chat_grows() {
        let sent = |count: usize| {
            let mut history = lookups(count);
            let due = due_after(&history);
            insert(&mut history, &due);
            history
        };
        let longest = sent(40);
        for count in 1..40 {
            let shorter = sent(count);
            assert_eq!(shorter[..], longest[..shorter.len()], "{count} rounds");
        }
        assert_eq!(
            longest.iter().filter(|message| message.message_id.ends_with(":reminder")).count(),
            5
        );
    }
}
