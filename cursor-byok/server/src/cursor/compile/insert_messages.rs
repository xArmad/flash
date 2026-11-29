//! Compiles non-interrupting runtime information into append-only Messages.
use std::collections::BTreeMap;

use crate::{cursor::protocol::proto::agent::v1 as pb, Error, Result};

pub(super) const FOLLOW_UP: &str = concat!(
    "Perform any necessary follow-up actions in response to the subagent completion above. ",
    "If no follow-up work is needed, no further action is required. ",
    "If you mention an agent or subagent in your response, link it with the `[Name](id)` ",
    "Don't use generic label such as `[agent]`, `[worker]`, or `[subagent]`. ",
    "For cloud subagents, when the agent has edited code, link to `[Review](bc-id#changes)`, ",
    "or, if you know the exact added and deleted line counts, `[Review +A −D](bc-id#changes)`, ",
    "replacing A and D with those counts. Never write A or D literally. ",
    "Use `[Try Live](bc-id#desktop)` only when the agent used computer use. ",
    "Don't repeat the same confirmation every time."
);

pub(super) const SHELL_FOLLOW_UP: &str = concat!(
    "Briefly inform the user about the task result and perform any follow-up actions (if needed). ",
    "If there's no follow-ups needed, don't explicitly say that."
);

#[derive(Debug)]
pub(super) struct Projection {
    pub context: String,
    pub turn_user: pb::UserMessage,
}

pub(super) fn project(
    action: &pb::BackgroundTaskCompletionAction,
    mode: i32,
) -> Result<Projection> {
    if action.completions.is_empty() {
        return Err(Error::Protocol(
            "background task completion action contains no completion".into(),
        ));
    }

    let mut completions = BTreeMap::new();
    let mut has_shell = false;
    let mut has_subagent = false;
    for completion in &action.completions {
        let kind = pb::BackgroundTaskKind::try_from(completion.kind).map_err(|_| {
            Error::Protocol(format!("unknown background task kind: {}", completion.kind))
        })?;
        if kind == pb::BackgroundTaskKind::Unspecified {
            return Err(Error::Protocol(format!(
                "background task completion has invalid kind: {}",
                kind.as_str_name()
            )));
        }
        let reason =
            pb::BackgroundTaskCompletionReason::try_from(completion.reason).map_err(|_| {
                Error::Protocol(format!(
                    "unknown background task completion reason: {}",
                    completion.reason
                ))
            })?;
        if reason != pb::BackgroundTaskCompletionReason::TaskFinished {
            // Progress and reparenting notifications are informational; the
            // client batches them together with the real finish notification.
            continue;
        }
        if completion.task_id.is_empty() || completion.title.is_empty() {
            return Err(Error::Protocol(
                "background task completion requires task_id and title".into(),
            ));
        }
        let agent_id = match kind {
            pb::BackgroundTaskKind::Shell => {
                has_shell = true;
                None
            }
            pb::BackgroundTaskKind::Subagent => {
                has_subagent = true;
                Some(
                    completion
                        .subagent_id
                        .as_deref()
                        .filter(|id| !id.is_empty())
                        .ok_or_else(|| {
                            Error::Protocol(
                                "background subagent completion has no subagent_id".into(),
                            )
                        })?,
                )
            }
            pb::BackgroundTaskKind::Unspecified => unreachable!(),
        };
        let tool_call_id = completion
            .tool_call_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                Error::Protocol("background task completion has no tool_call_id".into())
            })?;
        let task_identity = agent_id.unwrap_or(&completion.task_id);
        let identity = format!("{}:{task_identity}:{tool_call_id}", kind.as_str_name());
        let context = completion_context(completion, kind, agent_id)?;
        if completions
            .insert(identity.clone(), (completion, context))
            .is_some()
        {
            return Err(Error::Protocol(format!(
                "duplicate background task completion: {identity}"
            )));
        }
    }

    let (first, _) = completions.values().next().ok_or_else(|| {
        Error::Protocol("background task notification contains no finished task".into())
    })?;
    let follow = match (has_shell, has_subagent) {
        (true, false) => SHELL_FOLLOW_UP.to_string(),
        (false, true) => FOLLOW_UP.to_string(),
        (true, true) => format!("{SHELL_FOLLOW_UP}\n\n{FOLLOW_UP}"),
        (false, false) => unreachable!(),
    };
    // The sentence inside <user_query> is the only text a later collapse keeps.
    // A shared follow-up sentence made two finished shells the same order, so
    // the second command was dropped. The title and task id are what finished.
    // Do not add a mode sentence here: a made-up one would stick this request's
    // mode over a newer mode already saved for the chat.
    let text = format!("{}\n\n{follow}", finished_lines(&completions));
    Ok(Projection {
        context: completions
            .values()
            .map(|(_, context)| context.as_str())
            .collect::<Vec<_>>()
            .join("\n\n"),
        turn_user: pb::UserMessage {
            text,
            message_id: format!(
                "background-completed:{}",
                completions.keys().cloned().collect::<Vec<_>>().join(":")
            ),
            mode,
            is_simulated_msg: Some(true),
            simulated_msg_reason: Some(pb::SimulatedMsgReason::BackgroundTaskCompletion as i32),
            simulated_message_metadata: Some(pb::user_message::SimulatedMessageMetadata {
                title: Some(first.title.clone()),
                task_id: Some(first.task_id.clone()),
                ..Default::default()
            }),
            ..Default::default()
        },
    })
}

fn finished_lines(
    completions: &BTreeMap<String, (&pb::BackgroundTaskCompletion, String)>,
) -> String {
    completions
        .values()
        .map(|(completion, _)| format!("finished: {} [{}]", completion.title, completion.task_id))
        .collect::<Vec<_>>()
        .join("\n")
}

fn status(completion: &pb::BackgroundTaskCompletion) -> Result<pb::BackgroundTaskStatus> {
    let status = pb::BackgroundTaskStatus::try_from(completion.status).map_err(|_| {
        Error::Protocol(format!(
            "unknown background task status: {}",
            completion.status
        ))
    })?;
    if status == pb::BackgroundTaskStatus::Unspecified {
        return Err(Error::Protocol(
            "background task completion has unspecified status".into(),
        ));
    }
    Ok(status)
}

fn completion_context(
    completion: &pb::BackgroundTaskCompletion,
    kind: pb::BackgroundTaskKind,
    agent_id: Option<&str>,
) -> Result<String> {
    let status = status(completion)?;
    let mut fields = vec![
        format!(
            "kind: {}",
            match kind {
                pb::BackgroundTaskKind::Shell => "shell",
                pb::BackgroundTaskKind::Subagent => "subagent",
                pb::BackgroundTaskKind::Unspecified => unreachable!(),
            }
        ),
        format!("status: {}", status_name(status)),
        format!("task_id: {}", completion.task_id),
        format!("title: {}", completion.title),
    ];
    optional_field(
        &mut fields,
        "tool_call_id",
        completion.tool_call_id.as_deref(),
    );
    optional_field(&mut fields, "agent_id", agent_id);
    optional_field(&mut fields, "detail", completion.detail.as_deref());
    optional_field(
        &mut fields,
        "output_path",
        completion.output_path.as_deref(),
    );
    optional_field(&mut fields, "thread_id", completion.thread_id.as_deref());
    Ok(format!(
        "<system_notification>\nThe following task has finished. If you were already aware, ignore this notification and do not restate prior responses.\n\n<task>\n{}\n</task>\n</system_notification>",
        fields.join("\n")
    ))
}

pub(crate) fn background_notice(kind: &str, tool_call_id: &str) -> (String, &'static str) {
    let follow = if kind == "shell" {
        SHELL_FOLLOW_UP
    } else {
        FOLLOW_UP
    };
    (
        format!(
            "<system_notification>\nThe following {kind} task has finished. If you were already aware, ignore this notification and do not restate prior responses.\n\n<task>\nkind: {kind}\ntool_call_id: {tool_call_id}\n</task>\n</system_notification>"
        ),
        follow,
    )
}

pub(crate) fn shell_command_notice(command: &str, exec_id: &str) -> String {
    format!(
        "<system_notification>\nThe user ran a shell command from the chat.\n\n<task>\ncommand: {command}\nexec_id: {exec_id}\n</task>\n</system_notification>"
    )
}

/// Text that must survive inside `<user_query>`. The notice above the query
/// also carries the command. A collapse that keeps only the query used to
/// drop it, and every shell then shared one sentence.
pub(crate) fn shell_command_order(command: &str) -> String {
    let command = command.trim();
    if command.is_empty() {
        "The user ran a shell command. Acknowledge it only if it changes what you should do."
            .into()
    } else {
        format!(
            "The user ran this shell command:\n{}\n\nAcknowledge it only if it changes what you should do.",
            inside_query(command)
        )
    }
}

pub(crate) fn ask_completion_notice(action: &pb::AsyncAskQuestionCompletionAction) -> String {
    let mut lines = vec![format!("tool_call_id: {}", action.original_tool_call_id)];
    if let Some(args) = action.original_args.as_ref() {
        if !args.title.is_empty() {
            lines.push(format!("title: {}", args.title));
        }
    }
    match action.result.as_ref().and_then(|result| result.result.as_ref()) {
        Some(pb::ask_question_result::Result::Success(success)) => {
            let questions = action
                .original_args
                .as_ref()
                .map(|args| args.questions.as_slice())
                .unwrap_or(&[]);
            let mut used = vec![false; questions.len()];
            for (index, answer) in success.answers.iter().enumerate() {
                let question = question_for_answer(questions, &mut used, answer, index);
                lines.extend(answer_lines(question, answer));
            }
        }
        Some(pb::ask_question_result::Result::Error(error)) => {
            lines.push(format!("error: {}", error.error_message));
        }
        Some(pb::ask_question_result::Result::Rejected(rejected)) => {
            lines.push(format!("rejected: {}", rejected.reason));
        }
        _ => lines.push("result: empty".into()),
    }
    format!(
        "<system_notification>\nThe user answered a question.\n\n<task>\n{}\n</task>\n</system_notification>",
        lines.join("\n")
    )
}

/// Same facts as the notice, inside the query, so two answers do not share
/// one sentence and get joined onto the first question.
pub(crate) fn ask_completion_order(action: &pb::AsyncAskQuestionCompletionAction) -> String {
    format!(
        "{}\n\nThe user answered. Continue from that answer.",
        ask_completion_notice(action)
    )
}

fn question_for_answer<'a>(
    questions: &'a [pb::ask_question_args::Question],
    used: &mut [bool],
    answer: &pb::ask_question_success::Answer,
    index: usize,
) -> Option<&'a pb::ask_question_args::Question> {
    let id = answer.question_id.trim();
    if !id.is_empty() {
        let found = questions
            .iter()
            .enumerate()
            .find(|(slot, question)| !used[*slot] && question.id == id);
        if let Some((slot, question)) = found {
            used[slot] = true;
            return Some(question);
        }
        // An id that matches nothing must not borrow another question.
        return None;
    }
    if index < questions.len() && !used[index] && questions[index].id.trim().is_empty() {
        used[index] = true;
        return Some(&questions[index]);
    }
    None
}

fn answer_lines(
    question: Option<&pb::ask_question_args::Question>,
    answer: &pb::ask_question_success::Answer,
) -> Vec<String> {
    let picked = picked_answer(question, answer);
    match question.map(|question| question.prompt.trim()).filter(|prompt| !prompt.is_empty()) {
        Some(prompt) => vec![format!("question: {prompt}"), format!("answer: {picked}")],
        None => vec![format!("answer {}: {picked}", answer.question_id)],
    }
}

fn picked_answer(
    question: Option<&pb::ask_question_args::Question>,
    answer: &pb::ask_question_success::Answer,
) -> String {
    let mut parts = Vec::new();
    for id in &answer.selected_option_ids {
        if id == "__freeform_other__" {
            continue;
        }
        let label = question.and_then(|question| {
            question
                .options
                .iter()
                .find(|option| option.id == *id)
                .map(|option| option.label.clone())
        });
        parts.push(label.unwrap_or_else(|| id.clone()));
    }
    if !answer.freeform_text.is_empty() {
        parts.push(answer.freeform_text.clone());
    }
    if parts.is_empty() {
        "unanswered".into()
    } else {
        parts.join(", ")
    }
}

fn inside_query(text: &str) -> String {
    text.replace("</user_query>", "</ user_query>")
}

fn optional_field(fields: &mut Vec<String>, name: &str, value: Option<&str>) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        fields.push(format!("{name}: {value}"));
    }
}

fn status_name(status: pb::BackgroundTaskStatus) -> &'static str {
    match status {
        pb::BackgroundTaskStatus::Success => "success",
        pb::BackgroundTaskStatus::Error => "error",
        pb::BackgroundTaskStatus::Aborted => "aborted",
        pb::BackgroundTaskStatus::Unspecified => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn option(id: &str, label: &str) -> pb::ask_question_args::Option {
        pb::ask_question_args::Option {
            id: id.into(),
            label: label.into(),
        }
    }

    fn question(
        id: &str,
        prompt: &str,
        options: Vec<pb::ask_question_args::Option>,
    ) -> pb::ask_question_args::Question {
        pb::ask_question_args::Question {
            id: id.into(),
            prompt: prompt.into(),
            options,
            allow_multiple: false,
        }
    }

    fn shell_finish(task_id: &str, title: &str) -> pb::BackgroundTaskCompletion {
        pb::BackgroundTaskCompletion {
            task_id: task_id.into(),
            kind: pb::BackgroundTaskKind::Shell as i32,
            status: pb::BackgroundTaskStatus::Success as i32,
            title: title.into(),
            reason: pb::BackgroundTaskCompletionReason::TaskFinished as i32,
            tool_call_id: Some(format!("call-{task_id}")),
            ..Default::default()
        }
    }

    #[test]
    fn two_finished_shells_do_not_share_one_order_sentence() {
        let mode = pb::AgentMode::Agent as i32;
        let first = project(
            &pb::BackgroundTaskCompletionAction {
                completions: vec![shell_finish("task-a", "npm test")],
            },
            mode,
        )
        .unwrap();
        let second = project(
            &pb::BackgroundTaskCompletionAction {
                completions: vec![shell_finish("task-b", "npm run build")],
            },
            mode,
        )
        .unwrap();
        assert!(first.turn_user.text.contains("npm test"));
        assert!(first.turn_user.text.contains("task-a"));
        assert!(first.turn_user.text.contains(SHELL_FOLLOW_UP));
        assert!(!first.turn_user.text.contains("npm run build"));
        assert!(second.turn_user.text.contains("npm run build"));
        assert_ne!(first.turn_user.text, second.turn_user.text);
        assert!(!first.turn_user.text.contains("You are now in"));
    }

    #[test]
    fn shell_order_keeps_the_command_the_customer_ran() {
        let command = "npm test -- --runInBand";
        let order = shell_command_order(command);
        assert!(order.contains(command));
        assert!(shell_command_notice(command, "exec-9").contains(command));
        assert_ne!(
            shell_command_order("npm test"),
            shell_command_order("npm run build")
        );
        let closing = shell_command_order("echo </user_query>\necho still-here");
        assert!(closing.contains("still-here"));
        assert!(!closing.contains("</user_query>"));
    }

    #[test]
    fn ask_answer_stays_on_the_question_the_customer_answered() {
        let action = pb::AsyncAskQuestionCompletionAction {
            original_tool_call_id: "ask-1".into(),
            original_args: Some(pb::AskQuestionArgs {
                title: "Release".into(),
                questions: vec![
                    question(
                        "deploy",
                        "Deploy now?",
                        vec![option("yes", "Ship it"), option("no", "Hold")],
                    ),
                    question(
                        "notify",
                        "Notify the team?",
                        vec![option("yes", "Send email"), option("no", "Stay quiet")],
                    ),
                ],
                ..Default::default()
            }),
            result: Some(pb::AskQuestionResult {
                result: Some(pb::ask_question_result::Result::Success(
                    pb::AskQuestionSuccess {
                        answers: vec![pb::ask_question_success::Answer {
                            question_id: "notify".into(),
                            selected_option_ids: vec!["yes".into()],
                            freeform_text: "also update the readme".into(),
                        }],
                    },
                )),
            }),
        };
        let notice = ask_completion_notice(&action);
        let order = ask_completion_order(&action);
        assert!(notice.contains("question: Notify the team?"));
        assert!(notice.contains("answer: Send email, also update the readme"));
        assert!(!notice.contains("Ship it"));
        assert!(!notice.contains("Deploy now?"));
        assert!(order.contains("Notify the team?"));
        assert!(order.contains("Send email"));
        assert_ne!(
            ask_completion_order(&action),
            ask_completion_order(&pb::AsyncAskQuestionCompletionAction {
                result: Some(pb::AskQuestionResult {
                    result: Some(pb::ask_question_result::Result::Success(
                        pb::AskQuestionSuccess {
                            answers: vec![pb::ask_question_success::Answer {
                                question_id: "deploy".into(),
                                selected_option_ids: vec!["yes".into()],
                                freeform_text: String::new(),
                            }],
                        },
                    )),
                }),
                ..action.clone()
            })
        );
    }
}
