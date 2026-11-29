//! Owns the current Run and coordinates the Conversation lifecycle.
use std::sync::Arc;

use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::{
    cursor::{
        checkpoint::CheckpointBuilder,
        compile,
        protocol::proto::agent::v1 as pb,
        services::{blob_sync::BlobSynchronizer, context_sync::RequestContextSynchronizer},
        tools::{
            codec, compat,
            runtime::CursorToolRuntime,
            tool_call_result::{tool_result_channel, ToolResultReceiver, ToolResultSender},
            ClientToolEvent, ToolDispatcher,
        },
        transport::{OrderedInbox, TransportHandle},
    },
    run::{CommandResult, RunEngine, RunHandle, RunPhase},
};

use super::{
    CompiledMessages, ConversationDependencies, ConversationOutput, ConversationOutputDependencies,
    ConversationRegistry, MessageDelivery, RunFinish, TransportCommand, TransportFinish,
};

pub struct ConversationRuntime;

const CONTINUATION_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

#[derive(Clone)]
struct RunGeneration {
    id: u64,
    request: pb::AgentRunRequest,
    superseded: CancellationToken,
    finished: CancellationToken,
    run: Arc<parking_lot::Mutex<Option<RunHandle>>>,
    results: ToolResultSender,
    runtime_actions: mpsc::UnboundedSender<compile::RuntimeAction>,
    tool_runtime: CursorToolRuntime,
    tools: ToolDispatcher,
}

struct FinishGeneration(CancellationToken);

struct TransportActorGuard(TransportHandle);

impl Drop for TransportActorGuard {
    fn drop(&mut self) {
        self.0.close_transport();
    }
}

impl Drop for FinishGeneration {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl ConversationRuntime {
    pub(crate) fn spawn(
        registry: ConversationRegistry,
        handle: TransportHandle,
        mut receiver: mpsc::Receiver<TransportCommand>,
    ) {
        tokio::spawn(async move {
            let _actor_guard = TransportActorGuard(handle.clone());
            let dependencies = registry.dependencies().clone();
            let blob_sync = BlobSynchronizer::new(
                handle.request_id().into(),
                dependencies.store.clone(),
                handle.clone(),
            );
            let mut inbox = OrderedInbox::starting_at(0);
            let tool_runtime_factory = CursorToolRuntime::default();
            let context_sync =
                RequestContextSynchronizer::new(handle.clone(), dependencies.store.clone());
            let mut current = None::<RunGeneration>;
            let mut next_generation = 1_u64;
            let mut pending_finish = None::<(u64, TransportFinish)>;
            let mut draining = false;
            let mut waiting_for_action = false;
            // A socket drop can sit in front of a message this channel already
            // accepted. Breaking would discard that message.
            let mut queued = None::<TransportCommand>;
            loop {
                let command = if let Some(command) = queued.take() {
                    command
                } else if draining {
                    if !handle.admissions_drained() {
                        tokio::select! {
                            command = receiver.recv() => match command {
                                Some(command) => command,
                                None => {
                                    finish_pending(&handle, &current, pending_finish.take());
                                    break;
                                }
                            },
                            _ = handle.wait_admissions_drained() => continue,
                        }
                    } else {
                        handle.mark_draining();
                        match receiver.try_recv() {
                            Ok(command) => command,
                            Err(mpsc::error::TryRecvError::Empty)
                            | Err(mpsc::error::TryRecvError::Disconnected) => {
                                finish_pending(&handle, &current, pending_finish.take());
                                break;
                            }
                        }
                    }
                } else if waiting_for_action {
                    tokio::select! {
                        command = receiver.recv() => match command {
                            Some(command) => command,
                            None => {
                                handle.mark_disconnected();
                                super::finish_success(&handle);
                                break;
                            }
                        },
                        _ = tokio::time::sleep(CONTINUATION_IDLE_TIMEOUT) => {
                            let Some(generation) = current.as_ref() else {
                                super::finish_success(&handle);
                                break;
                            };
                            handle.begin_close();
                            pending_finish = Some((generation.id, TransportFinish::Success));
                            draining = true;
                            waiting_for_action = false;
                            continue;
                        }
                    }
                } else {
                    match receiver.recv().await {
                        Some(command) => command,
                        None => {
                            // Every sender is gone (shutdown). This is not the
                            // reply socket. That socket sends Disconnect and
                            // leaves the sender up. See the Disconnect arm.
                            handle.mark_disconnected();
                            if let Some(generation) = current.as_ref() {
                                generation.superseded.cancel();
                                if let Some(run) = generation.run.lock().clone() {
                                    run.cancel();
                                }
                            }
                            super::finish_cancelled(&handle).ok();
                            break;
                        }
                    }
                };
                match command {
                    TransportCommand::Disconnect => {
                        // Owner, 2026-10-25: a closed reply socket is not Stop,
                        // and a pause is not cancellation. RunSSE's body guard
                        // sends Disconnect when that socket drops (a blip, a
                        // reload, a retry, or a pause). Cursor staff describe
                        // that drop as a retry of the same run (forum 165914).
                        // Cancelling on the drop was the rejected alternative:
                        // it spent the reply, wrote "run was cancelled", and
                        // the next subscribe started empty.
                        //
                        // Wrong turn, 2026-10-26: `RunPhase::Ended` was treated
                        // as settled, and any phase other than Running was
                        // reported as success. The engine sets Ended before
                        // this task emits turnEnded, so a drop in that gap
                        // closed the hub and the next subscribe was empty.
                        // The customer sat on a spinner with nothing to replay.
                        // The same close also rewrote a queued Cancelled or
                        // Failed finish as a clean end, which hid Stop.
                        // A drop with no generation yet broke the actor and
                        // discarded a message already accepted behind it.
                        //
                        // Until the run task has left, the worker keeps going
                        // and the same request id replays the buffer.
                        // mark_disconnected stays unset on that path, because
                        // that token fails the checkpoint waits and loses the
                        // reply. The continuation window is the same: closing
                        // it on the drop removes the buffer before a retry
                        // subscribes. An idle drop with nothing queued still
                        // closes, so shutdown is not left waiting. Stop is
                        // CancelAction, below, and still cancels. A finish
                        // already queued is written as itself.
                        if waiting_for_action || generation_is_unsettled(current.as_ref()) {
                            continue;
                        }
                        if current.is_none() {
                            match receiver.try_recv() {
                                Ok(next) => {
                                    queued = Some(next);
                                    continue;
                                }
                                Err(
                                    mpsc::error::TryRecvError::Empty
                                    | mpsc::error::TryRecvError::Disconnected,
                                ) => {}
                            }
                        }
                        handle.mark_disconnected();
                        if let Some(generation) = current.as_ref() {
                            generation.superseded.cancel();
                            if let Some(run) = generation.run.lock().clone() {
                                run.cancel();
                            }
                            for id in generation.tool_runtime.drain_running().await {
                                let _ = handle.emit(&codec::abort(id));
                            }
                        }
                        let pending = pending_finish.take().and_then(|(id, finish)| {
                            current
                                .as_ref()
                                .is_some_and(|generation| generation.id == id)
                                .then_some(finish)
                        });
                        finish_transport(
                            &handle,
                            finish_for_disconnect(pending, waiting_for_action),
                        );
                        break;
                    }
                    TransportCommand::RunFinished { generation, finish } => {
                        if current
                            .as_ref()
                            .is_none_or(|current| current.id != generation)
                        {
                            continue;
                        }
                        match finish {
                            RunFinish::TurnCompleted => {
                                pending_finish = None;
                                draining = false;
                                waiting_for_action = true;
                            }
                            RunFinish::Transport(finish) => {
                                waiting_for_action = false;
                                handle.begin_close();
                                pending_finish = Some((generation, finish));
                                draining = true;
                            }
                        }
                    }
                    TransportCommand::Append { seqno, message } => {
                        for (_seqno, message) in inbox.push(seqno, *message) {
                            {
                                match message.message {
                                    Some(pb::agent_client_message::Message::RunRequest(
                                        request,
                                    )) => {
                                        waiting_for_action = false;
                                        if draining {
                                            handle.reopen();
                                            draining = false;
                                            pending_finish = None;
                                        }
                                        if let Some(conversation_id) =
                                            request.conversation_id.as_deref()
                                        {
                                            if let Err(error) =
                                                handle.set_conversation_id(conversation_id)
                                            {
                                                tracing::error!(
                                                    request_id = handle.request_id(),
                                                    %error,
                                                    "invalid Cursor conversation id"
                                                );
                                                // A second chat on this socket is refused
                                                // before a generation starts, so its text
                                                // is not written onto the first chat.
                                                let _ = super::finish_failed(&handle, &error);
                                                // Keep the actor alive. Returning here
                                                // dropped the first generation and
                                                // cancelled the provider call that was
                                                // already running, so one chat erased
                                                // the other's reply (test:
                                                // a_second_conversation_is_not_written_onto_the_first_stream).
                                                continue;
                                            }
                                        }
                                        // A retry of the message already on screen
                                        // joins that worker. Starting again would
                                        // be a second reply. A different message
                                        // falls through and replaces the worker.
                                        if current.as_ref().is_some_and(|generation| {
                                            same_unsettled_customer_message(generation, &request)
                                        }) {
                                            continue;
                                        }
                                        start_generation(
                                            &registry,
                                            &handle,
                                            &dependencies,
                                            &blob_sync,
                                            &context_sync,
                                            &tool_runtime_factory,
                                            &mut current,
                                            &mut next_generation,
                                            request,
                                        )
                                        .await;
                                    }
                                    Some(pb::agent_client_message::Message::ExecClientMessage(
                                        message,
                                    )) => {
                                        if context_sync.handle_client(&message).await {
                                            continue;
                                        }
                                        let Some(generation) = current.as_ref() else {
                                            continue;
                                        };
                                        match codec::client_event(
                                            &message,
                                            &generation.tool_runtime,
                                        )
                                        .await
                                        {
                                            Ok(codec::ClientExecEvent::Delta(message)) => {
                                                let _ = handle.emit(&message);
                                            }
                                            Ok(codec::ClientExecEvent::Message(message)) => {
                                                let _ = handle.emit(&message);
                                            }
                                            Ok(codec::ClientExecEvent::Completed(result)) => {
                                                generation.results.send(*result)
                                            }
                                            Ok(codec::ClientExecEvent::Pending) => {}
                                            Err(error) => generation.results.send_error(error),
                                        }
                                    }
                                    Some(
                                        pb::agent_client_message::Message::ExecClientControlMessage(
                                            message,
                                        ),
                                    ) => {
                                        use pb::exec_client_control_message::Message;
                                        match message.message {
                                            Some(Message::StreamClose(close)) => {
                                                if context_sync.handle_stream_close(close.id).await
                                                {
                                                    continue;
                                                }
                                                let Some(generation) = current.as_ref() else {
                                                    continue;
                                                };
                                                match codec::stream_closed(
                                                    close.id,
                                                    &generation.tool_runtime,
                                                )
                                                .await
                                                {
                                                    Ok(Some(completion)) => {
                                                        generation.results.send(completion)
                                                    }
                                                    Ok(None) => {}
                                                    Err(error) => {
                                                        generation.results.send_error(error)
                                                    }
                                                }
                                            }
                                            Some(Message::Throw(throw)) => {
                                                if context_sync
                                                    .handle_throw(
                                                        throw.id,
                                                        format!(
                                                            "Cursor request context failed: {}",
                                                            throw.error
                                                        ),
                                                    )
                                                    .await
                                                {
                                                    continue;
                                                }
                                                let Some(generation) = current.as_ref() else {
                                                    continue;
                                                };
                                                if generation
                                                    .tool_runtime
                                                    .is_interrupted(throw.id)
                                                    .await
                                                {
                                                    generation
                                                        .tool_runtime
                                                        .discard_exec(throw.id)
                                                        .await;
                                                    continue;
                                                }
                                                match generation
                                                    .tool_runtime
                                                    .take_exec(throw.id)
                                                    .await
                                                {
                                                    Some(pending) => generation.results.send(
                                                        compat::failure_with_message(
                                                            &pending.call,
                                                            format!(
                                                                "Exec {} failed: {}",
                                                                pending.call.call_id, throw.error
                                                            ),
                                                        ),
                                                    ),
                                                    None => tracing::warn!(
                                                        id = throw.id,
                                                        "ignoring failure for unknown tool execution"
                                                    ),
                                                }
                                            }
                                            Some(Message::Heartbeat(_)) | None => {}
                                        }
                                    }
                                    Some(
                                        pb::agent_client_message::Message::InteractionResponse(
                                            message,
                                        ),
                                    ) => {
                                        let Some(generation) = current.as_ref() else {
                                            continue;
                                        };
                                        match generation.tools.interaction_response(&message).await
                                        {
                                            Ok(ClientToolEvent::Completed(completion)) => {
                                                generation.results.send(*completion)
                                            }
                                            Ok(ClientToolEvent::Pending) => {}
                                            Err(error) => generation.results.send_error(error),
                                        }
                                    }
                                    Some(pb::agent_client_message::Message::KvClientMessage(
                                        message,
                                    )) => {
                                        let _ = blob_sync.handle_client(message).await;
                                    }
                                    // TODO: ConversationAction has two different delivery paths that
                                    // must not be conflated:
                                    //
                                    // 1. AgentRunRequest.action starts/resumes a Run. compile::prepare
                                    //    currently consumes UserMessageAction,
                                    //    BackgroundTaskCompletionAction, SummarizeAction and
                                    //    ExecutePlanAction. ResumeAction only works indirectly through
                                    //    the absence of a new runtime event and still needs an explicit
                                    //    implementation that consumes ResumeAction.request_context.
                                    // 2. AgentClientMessage::ConversationAction arrives while a Bidi Run
                                    //    is already active and needs a runtime dispatcher here. Supporting
                                    //    an Action in compile::prepare does not mean this path supports it.
                                    //
                                    // Cursor 3.16 sends a queued follow-up as InjectContextAction.
                                    // It targets expected_run_id and asks the active Run to yield to the
                                    // queued message. The session owns this path because interruption must
                                    // abort active execs and publish a recoverable checkpoint before the
                                    // old Run ends. It must not be reduced to handle.cancel() here.
                                    //
                                    // StartPlanAction is the Plan Build button (user message plus
                                    // request context). Background shell and subagent actions only
                                    // carry a tool_call_id; they are completion notices.
                                    // ShellCommandAction is the user running a command from the chat.
                                    // AsyncAskQuestionCompletion is a late answer.
                                    // SubscriptionNotificationAction has UserMessage notifications for
                                    // Slack, GitHub, or Linear. It is left unwired because it is not a
                                    // local chat action. GoalContinuationAction is an empty message.
                                    Some(
                                        pb::agent_client_message::Message::ConversationAction(
                                            conversation_action,
                                        ),
                                    ) => match normalize_runtime_action(conversation_action.action.clone()) {
                                        Some(
                                            pb::conversation_action::Action::UserMessageAction(
                                                action,
                                            ),
                                        ) => {
                                            let delivered_to_active_run =
                                                current.as_ref().is_some_and(|generation| {
                                                    generation.run.lock().as_ref().is_some_and(
                                                        |run| run.phase() == RunPhase::Running,
                                                    ) && generation
                                                        .runtime_actions
                                                        .send(compile::RuntimeAction::UserMessage(
                                                            action.clone(),
                                                        ))
                                                        .is_ok()
                                                });
                                            if delivered_to_active_run {
                                                continue;
                                            }
                                            let Some(previous) = current.as_ref() else {
                                                continue;
                                            };
                                            let mut request = previous.request.clone();
                                            request.action = Some(conversation_action);
                                            request.conversation_state = None;
                                            request.pre_fetched_blobs.clear();
                                            waiting_for_action = false;
                                            start_generation(
                                                &registry,
                                                &handle,
                                                &dependencies,
                                                &blob_sync,
                                                &context_sync,
                                                &tool_runtime_factory,
                                                &mut current,
                                                &mut next_generation,
                                                request,
                                            )
                                            .await;
                                        }
                                        Some(pb::conversation_action::Action::CancelAction(_)) => {
                                            // §148: Stop on the chat also stops the
                                            // subagents it started; their runs are
                                            // separate conversations.
                                            let stopped = registry
                                                .cancel_subagents(handle.request_id())
                                                .await;
                                            if stopped > 0 {
                                                tracing::info!(
                                                    request_id = handle.request_id(),
                                                    stopped,
                                                    "stopped subagent runs with the chat"
                                                );
                                            }
                                            if let Some(generation) = current.as_ref() {
                                                if let Some(run) = generation.run.lock().clone() {
                                                    run.cancel();
                                                }
                                                for id in
                                                    generation.tool_runtime.drain_running().await
                                                {
                                                    let _ = handle.emit(&codec::abort(id));
                                                }
                                            }
                                        }
                                        Some(
                                            pb::conversation_action::Action::InjectContextAction(
                                                action,
                                            ),
                                        ) => {
                                            let Some(generation) = current.as_ref() else {
                                                continue;
                                            };
                                            if generation
                                                .runtime_actions
                                                .send(compile::RuntimeAction::Inject(action))
                                                .is_err()
                                            {
                                                generation.results.send_error(crate::Error::Protocol(
                                                    "InjectContextAction arrived without an active Run"
                                                        .into(),
                                                ));
                                            }
                                        }
                                        Some(
                                            pb::conversation_action::Action::CancelSubagentAction(
                                                action,
                                            ),
                                        ) => {
                                            // §148: the action names the parent's
                                            // Task call. Aborting that exec does not
                                            // stop the subagent's own run, so the
                                            // child kept working after Stop.
                                            let stopped = registry
                                                .cancel_subagent(&action.subagent_id)
                                                .await;
                                            if stopped {
                                                tracing::info!(
                                                    request_id = handle.request_id(),
                                                    subagent = action.subagent_id.as_str(),
                                                    "stopped the subagent's own run"
                                                );
                                            }
                                            if let Some(generation) = current.as_ref() {
                                                if let Some(id) = generation
                                                    .tool_runtime
                                                    .running_task_exec_id(&action.subagent_id)
                                                    .await
                                                {
                                                    let _ = handle.emit(&codec::abort(id));
                                                }
                                            }
                                        }
                                        Some(
                                            pb::conversation_action::Action::BackgroundShellAction(
                                                action,
                                            ),
                                        ) => {
                                            deliver_notice(
                                                current.as_ref(),
                                                "shell",
                                                &action.tool_call_id,
                                            )
                                            .await;
                                        }
                                        Some(
                                            pb::conversation_action::Action::BackgroundSubagentAction(
                                                action,
                                            ),
                                        ) => {
                                            deliver_notice(
                                                current.as_ref(),
                                                "subagent",
                                                &action.tool_call_id,
                                            )
                                            .await;
                                        }
                                        Some(
                                            pb::conversation_action::Action::ShellCommandAction(
                                                action,
                                            ),
                                        ) => {
                                            let command = action
                                                .shell_command
                                                .as_ref()
                                                .map(|command| command.command.clone())
                                                .unwrap_or_default();
                                            deliver_text(
                                                current.as_ref(),
                                                &format!("shell-command:{}", action.exec_id),
                                                compile::shell_command_notice(
                                                    &command,
                                                    &action.exec_id,
                                                ),
                                            )
                                            .await;
                                        }
                                        Some(pb::conversation_action::Action::AsyncAskQuestionCompletionAction(action)) => {
                                            deliver_text(
                                                current.as_ref(),
                                                &format!("ask-question:{}", action.original_tool_call_id),
                                                compile::ask_completion_notice(&action),
                                            )
                                            .await;
                                        }
                                        Some(action) => {
                                            tracing::warn!(
                                                request_id = handle.request_id(),
                                                action = runtime_action_name(&action),
                                                "ignoring unsupported runtime ConversationAction"
                                            );
                                        }
                                        None => {
                                            if let Some(generation) = current.as_ref() {
                                                generation.results.send_error(
                                                    crate::Error::Protocol(
                                                        "runtime ConversationAction has no action"
                                                            .into(),
                                                    ),
                                                );
                                            }
                                        }
                                    },
                                    _ => {}
                                }
                            }
                        }
                    }
                }
            }
        });
    }
}

/// The run task has not left, so the reply is still being produced.
///
/// `RunPhase::Ended` is the model loop finishing. turnEnded and the
/// checkpoint frames are written after that, and `finished` is cancelled
/// only when this task drops. A missing run handle is the prepare gap, or
/// the moment the handle is cleared before the task drops. Both are
/// unsettled. No generation at all is not a running reply. `superseded`
/// means a newer message already replaced this one.
fn generation_is_unsettled(generation: Option<&RunGeneration>) -> bool {
    let Some(generation) = generation else {
        return false;
    };
    !generation.finished.is_cancelled() && !generation.superseded.is_cancelled()
}

/// A socket drop that is actually closing the stream. A finish already
/// chosen (success, failure, or Stop) is written as itself. Guessing
/// success from "the phase is not Running" hid Stop and hid a failed reply.
fn finish_for_disconnect(
    pending: Option<TransportFinish>,
    waiting_for_action: bool,
) -> TransportFinish {
    if let Some(finish) = pending {
        return finish;
    }
    if waiting_for_action {
        TransportFinish::Success
    } else {
        TransportFinish::Cancelled
    }
}

fn customer_message_id(request: &pb::AgentRunRequest) -> Option<String> {
    let action = request.action.as_ref()?.action.as_ref()?;
    let pb::conversation_action::Action::UserMessageAction(action) = action else {
        return None;
    };
    let id = action.user_message.as_ref()?.message_id.clone();
    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

/// Same chat, same customer message, worker still producing. A different
/// message id is a new order and must not join. Tool results are not
/// RunRequests, so they never reach this check.
fn same_unsettled_customer_message(
    generation: &RunGeneration,
    request: &pb::AgentRunRequest,
) -> bool {
    if !generation_is_unsettled(Some(generation)) {
        return false;
    }
    if generation.request.conversation_id != request.conversation_id {
        return false;
    }
    match (
        customer_message_id(&generation.request),
        customer_message_id(request),
    ) {
        (Some(current), Some(next)) => current == next,
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
async fn start_generation(
    registry: &ConversationRegistry,
    handle: &TransportHandle,
    dependencies: &ConversationDependencies,
    blob_sync: &BlobSynchronizer,
    context_sync: &RequestContextSynchronizer,
    tool_runtime_factory: &CursorToolRuntime,
    current: &mut Option<RunGeneration>,
    next_generation: &mut u64,
    request: pb::AgentRunRequest,
) {
    let previous_finished = if let Some(previous) = current.take() {
        previous.superseded.cancel();
        if let Some(run) = previous.run.lock().clone() {
            run.cancel();
        }
        for id in previous.tool_runtime.interrupt_for_run_replacement().await {
            let _ = handle.emit(&codec::abort(id));
        }
        Some(previous.finished.clone())
    } else {
        None
    };
    let (results, result_receiver) = tool_result_channel();
    let (runtime_actions, runtime_action_receiver) =
        mpsc::unbounded_channel::<compile::RuntimeAction>();
    let tool_runtime = tool_runtime_factory.next_run();
    let tools = ToolDispatcher::with_results(
        tool_runtime.clone(),
        results.clone(),
        dependencies.store.clone(),
        dependencies.web_cache.clone(),
    );
    let generation = RunGeneration {
        id: *next_generation,
        request: request.clone(),
        superseded: CancellationToken::new(),
        finished: CancellationToken::new(),
        run: Arc::new(parking_lot::Mutex::new(None)),
        results,
        runtime_actions,
        tool_runtime,
        tools,
    };
    *next_generation = next_generation.saturating_add(1);
    *current = Some(generation.clone());
    spawn_run_request(
        registry.clone(),
        handle.clone(),
        request,
        dependencies.clone(),
        blob_sync.clone(),
        context_sync.clone(),
        generation,
        previous_finished,
        result_receiver,
        runtime_action_receiver,
    );
}

fn finish_pending(
    handle: &TransportHandle,
    current: &Option<RunGeneration>,
    pending: Option<(u64, TransportFinish)>,
) {
    let Some((generation, finish)) = pending else {
        return;
    };
    if current
        .as_ref()
        .is_some_and(|current| current.id == generation)
    {
        finish_transport(handle, finish);
    }
}

fn finish_transport(handle: &TransportHandle, finish: TransportFinish) {
    match finish {
        TransportFinish::Success => super::finish_success(handle),
        TransportFinish::Failed(error) => {
            let _ = super::finish_failed(handle, &error);
        }
        TransportFinish::Cancelled => {
            let _ = super::finish_cancelled(handle);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_run_request(
    registry: ConversationRegistry,
    handle: TransportHandle,
    request: pb::AgentRunRequest,
    dependencies: ConversationDependencies,
    blob_sync: BlobSynchronizer,
    context_sync: RequestContextSynchronizer,
    generation: RunGeneration,
    previous_finished: Option<CancellationToken>,
    results: ToolResultReceiver,
    runtime_actions: mpsc::UnboundedReceiver<compile::RuntimeAction>,
) {
    tokio::spawn(async move {
        let _finished = FinishGeneration(generation.finished.clone());
        if let Some(previous_finished) = previous_finished {
            tokio::select! {
                biased;
                _ = generation.superseded.cancelled() => return,
                _ = previous_finished.cancelled() => {}
            }
        }
        if generation.superseded.is_cancelled() {
            return;
        }

        let mut checkpoint = CheckpointBuilder::new(
            dependencies.store.clone(),
            blob_sync.clone(),
            handle.parent().map(|parent| parent.tool_call_id.clone()),
            request.conversation_state.clone(),
        );
        let prepared = tokio::select! {
            biased;
            _ = generation.superseded.cancelled() => return,
            prepared = compile::prepare(
                handle.request_id(),
                &request,
                compile::PrepareDependencies {
                    compiler: &dependencies.compiler,
                    store: &dependencies.store,
                    checkpoint: &checkpoint,
                    blob_sync: &blob_sync,
                    context_sync: &context_sync,
                    local_rules_dir: dependencies.local_rules_dir.as_deref(),
                },
            ) => prepared,
        };
        let (mut prepared, context) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => {
                if generation.superseded.is_cancelled() {
                    return;
                }
                tracing::error!(
                    request_id = handle.request_id(),
                    %error,
                    "failed to prepare Cursor Run"
                );
                let _ = handle
                    .command(TransportCommand::RunFinished {
                        generation: generation.id,
                        finish: RunFinish::Transport(TransportFinish::Failed(error)),
                    })
                    .await;
                return;
            }
        };
        checkpoint.configure(
            prepared.model.model_id.clone(),
            prepared.model.context_window_tokens,
            context.checkpoint_prompt.instructions.clone(),
            context.checkpoint_prompt.tools.clone(),
            context.dynamic_tools.keys().cloned().collect(),
            context.turn_user.clone(),
        );
        if context.background_completion {
            let event_id = prepared
                .initial_messages
                .first()
                .and_then(|message| message.runtime_event_id.clone())
                .unwrap_or_else(|| format!("background:{}", prepared.run_id));
            match registry
                .deliver(
                    &prepared.conversation_id,
                    CompiledMessages {
                        event_id,
                        target_run_id: None,
                        messages: prepared.initial_messages.clone(),
                        delivery: MessageDelivery::InsertMessages,
                    },
                )
                .await
            {
                CommandResult::Applied | CommandResult::Duplicate => {
                    if !generation.superseded.is_cancelled() {
                        let _ = handle
                            .command(TransportCommand::RunFinished {
                                generation: generation.id,
                                finish: RunFinish::Transport(TransportFinish::Success),
                            })
                            .await;
                    }
                    return;
                }
                CommandResult::RunClosing => {
                    prepared.initial_messages.clear();
                    tokio::select! {
                        biased;
                        _ = generation.superseded.cancelled() => return,
                        _ = registry.wait_until_idle(&prepared.conversation_id) => {}
                    }
                    if let Ok(checkpoint) = dependencies
                        .store
                        .ensure_conversation(&prepared.conversation_id)
                        .await
                    {
                        prepared.base_checkpoint_id = checkpoint;
                    }
                }
                CommandResult::RunEnded => {
                    prepared.initial_messages.clear();
                }
                CommandResult::StaleTarget => {
                    if !generation.superseded.is_cancelled() {
                        let _ = handle
                            .command(TransportCommand::RunFinished {
                                generation: generation.id,
                                finish: RunFinish::Transport(TransportFinish::Success),
                            })
                            .await;
                    }
                    return;
                }
            }
        }
        let pending = registry.take_pending(&prepared.conversation_id).await;
        if !pending.is_empty() {
            let mut messages = pending
                .into_iter()
                .flat_map(|pending| pending.messages)
                .collect::<Vec<_>>();
            messages.extend(prepared.initial_messages);
            prepared.initial_messages = messages;
            if let Ok(checkpoint) = dependencies
                .store
                .ensure_conversation(&prepared.conversation_id)
                .await
            {
                prepared.base_checkpoint_id = checkpoint;
            }
        }
        if generation.superseded.is_cancelled() {
            return;
        }

        let run_id = prepared.run_id.clone();
        let conversation_id = prepared.conversation_id.clone();
        // §148: a subagent's Stop is remembered per Task tool call. Record the
        // child before it can cook, and refuse a turn that arrives after Stop.
        let subagent_stopped = match handle.parent() {
            Some(parent) => {
                registry
                    .note_subagent(parent, handle.request_id(), &conversation_id)
                    .await
            }
            None => false,
        };
        if subagent_stopped {
            let _ = handle
                .command(TransportCommand::RunFinished {
                    generation: generation.id,
                    finish: RunFinish::Transport(TransportFinish::Cancelled),
                })
                .await;
            return;
        }
        let (port, core, run_handle) = crate::run::channel(run_id.clone(), 256);
        *generation.run.lock() = Some(run_handle.clone());
        if generation.superseded.is_cancelled() {
            run_handle.cancel();
            *generation.run.lock() = None;
            return;
        }
        registry
            .activate(conversation_id.clone(), run_id.clone(), run_handle.clone())
            .await;
        let cancellation = run_handle.cancellation();
        let engine = RunEngine::new(dependencies.store.clone(), dependencies.provider.clone());
        let core_run = tokio::spawn(async move { engine.run(prepared, port, cancellation).await });
        let output = ConversationOutput::new(
            handle.clone(),
            dependencies.store.clone(),
            context,
            core,
            run_handle,
            registry.clone(),
            ConversationOutputDependencies {
                superseded: generation.superseded.clone(),
                tools: generation.tools.clone(),
                results,
                runtime_actions,
                compiler: dependencies.compiler.clone(),
                blob_sync,
                checkpoint,
                tool_runtime: generation.tool_runtime.clone(),
            },
        );
        let finish = match output.run().await {
            Ok(finish) => finish,
            Err(error) => {
                if generation.superseded.is_cancelled() {
                    RunFinish::Transport(TransportFinish::Cancelled)
                } else {
                    tracing::error!(
                        request_id = handle.request_id(),
                        %error,
                        "Cursor session failed"
                    );
                    RunFinish::Transport(TransportFinish::Failed(error))
                }
            }
        };
        let _ = core_run.await;
        registry.release(&conversation_id, &run_id).await;
        if generation
            .run
            .lock()
            .as_ref()
            .is_some_and(|run| run.run_id() == &run_id)
        {
            *generation.run.lock() = None;
        }
        if !generation.superseded.is_cancelled() {
            let _ = handle
                .command(TransportCommand::RunFinished {
                    generation: generation.id,
                    finish,
                })
                .await;
        }
    });
}

fn normalize_runtime_action(
    action: Option<pb::conversation_action::Action>,
) -> Option<pb::conversation_action::Action> {
    match action {
        Some(pb::conversation_action::Action::StartPlanAction(plan)) => {
            let mut user = plan.user_message.unwrap_or_default();
            if user.text.trim().is_empty() {
                user.text = if plan.is_spec {
                    "Build this spec.".into()
                } else {
                    "Build the plan.".into()
                };
            }
            if user.message_id.is_empty() {
                user.message_id = format!("start-plan:{}", user.text.len());
            }
            Some(pb::conversation_action::Action::UserMessageAction(
                pb::UserMessageAction {
                    user_message: Some(user),
                    request_context: plan.request_context,
                    ..Default::default()
                },
            ))
        }
        other => other,
    }
}

async fn deliver_notice(generation: Option<&RunGeneration>, kind: &str, tool_call_id: &str) {
    let (context, follow) = compile::background_notice(kind, tool_call_id);
    deliver_text(
        generation,
        &format!("background-{kind}:{tool_call_id}"),
        format!("{context}\n\n{follow}"),
    )
    .await;
}

async fn deliver_text(generation: Option<&RunGeneration>, event_id: &str, text: String) {
    let Some(generation) = generation else {
        return;
    };
    let handle = generation.run.lock().clone();
    let Some(handle) = handle else {
        return;
    };
    let mut message = crate::model::CanonicalMessage::text(
        event_id,
        crate::model::Role::User,
        crate::model::Origin::Runtime,
        text,
    );
    message.runtime_event_id = Some(event_id.to_string());
    let _ = handle.insert_messages(event_id.to_string(), vec![message]).await;
}

fn runtime_action_name(action: &pb::conversation_action::Action) -> &'static str {
    use pb::conversation_action::Action;

    match action {
        Action::UserMessageAction(_) => "UserMessageAction",
        Action::ResumeAction(_) => "ResumeAction",
        Action::CancelAction(_) => "CancelAction",
        Action::SummarizeAction(_) => "SummarizeAction",
        Action::ShellCommandAction(_) => "ShellCommandAction",
        Action::StartPlanAction(_) => "StartPlanAction",
        Action::ExecutePlanAction(_) => "ExecutePlanAction",
        Action::AsyncAskQuestionCompletionAction(_) => "AsyncAskQuestionCompletionAction",
        Action::CancelSubagentAction(_) => "CancelSubagentAction",
        Action::BackgroundTaskCompletionAction(_) => "BackgroundTaskCompletionAction",
        Action::BackgroundShellAction(_) => "BackgroundShellAction",
        Action::BackgroundSubagentAction(_) => "BackgroundSubagentAction",
        Action::SubscriptionNotificationAction(_) => "SubscriptionNotificationAction",
        Action::GoalContinuationAction(_) => "GoalContinuationAction",
        Action::InjectContextAction(_) => "InjectContextAction",
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        sync::{
            atomic::{AtomicI64, AtomicUsize, Ordering},
            Arc, Mutex,
        },
        time::Duration,
    };

    use prost::Message;
    use tokio::sync::Notify;
    use tokio_util::sync::CancellationToken;

    use crate::{
        cursor::{
            prompting::{PromptAssets, PromptCompiler},
            protocol::{connect, proto::agent::v1 as pb},
            transport::TransportRegistry,
            TransportCommand,
        },
        model::{ContentPart, ConversationId, MessageContent, ModelInvocation, ProjectedContent},
        provider::{FinishReason, ModelEvent, Provider, ProviderStream},
        store::Store,
    };

    const PIXELS: &[u8] = b"ORDER-PIXELS";

    struct Script {
        prefix: Vec<ModelEvent>,
        hold: Option<Arc<Notify>>,
        suffix: Vec<ModelEvent>,
    }

    struct HoldProvider {
        scripts: Mutex<VecDeque<Script>>,
        calls: Mutex<Vec<ModelInvocation>>,
        cancelled: Arc<AtomicUsize>,
    }

    impl HoldProvider {
        fn new(scripts: Vec<Script>) -> Self {
            Self {
                scripts: Mutex::new(scripts.into()),
                calls: Mutex::new(Vec::new()),
                cancelled: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    impl Provider for HoldProvider {
        fn stream(
            &self,
            invocation: ModelInvocation,
            cancellation: CancellationToken,
        ) -> ProviderStream {
            let script = self
                .scripts
                .lock()
                .expect("scripts")
                .pop_front()
                .expect("missing script");
            self.calls.lock().expect("calls").push(invocation);
            let cancelled = Arc::clone(&self.cancelled);
            Box::pin(async_stream::stream! {
                let Script { prefix, hold, suffix } = script;
                for event in prefix {
                    yield Ok(event);
                }
                if let Some(hold) = hold {
                    tokio::select! {
                        biased;
                        _ = cancellation.cancelled() => {
                            cancelled.fetch_add(1, Ordering::Relaxed);
                            return;
                        }
                        _ = hold.notified() => {}
                    }
                }
                if cancellation.is_cancelled() {
                    cancelled.fetch_add(1, Ordering::Relaxed);
                    return;
                }
                for event in suffix {
                    yield Ok(event);
                }
            })
        }
    }

    #[derive(Clone, Debug)]
    enum Note {
        Thinking(String),
        Text(String),
        TurnEnded,
        Exec(u32),
        Abort(u32),
        EndOk,
        EndError(String),
    }

    struct Harness {
        provider: Arc<HoldProvider>,
        registry: TransportRegistry,
        request_id: String,
        handle: crate::cursor::TransportHandle,
        notes: Arc<Mutex<Vec<Note>>>,
        seqno: Arc<AtomicI64>,
        _store: Store,
        _directory: tempfile::TempDir,
    }

    impl Harness {
        async fn start(provider: HoldProvider, request_id: &str) -> Self {
            let directory = tempfile::tempdir().unwrap();
            let url = format!(
                "sqlite://{}",
                directory.path().join("test.db").display()
            );
            let store = Store::connect(&url).await.unwrap();
            let assets = PromptAssets::load(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("prompt/cursor")
                    .as_path(),
            )
            .unwrap();
            let provider = Arc::new(provider);
            let registry = TransportRegistry::new(
                store.clone(),
                provider.clone(),
                PromptCompiler::new(assets),
            );
            let handle = registry.get_or_create(request_id).await.unwrap();
            let notes = Arc::new(Mutex::new(Vec::new()));
            let seqno = Arc::new(AtomicI64::new(1));
            let mut output = handle.subscribe();
            let ack_handle = handle.clone();
            let ack_notes = Arc::clone(&notes);
            let ack_seqno = Arc::clone(&seqno);
            tokio::spawn(async move {
                while let Some(frame) = output.recv().await {
                    let mut terminal = false;
                    for (flags, payload) in connect::decode_frames(&frame).unwrap() {
                        if flags & connect::END_STREAM_FLAG != 0 {
                            terminal = true;
                            let value: serde_json::Value =
                                serde_json::from_slice(&payload).unwrap_or_default();
                            let note = match value.get("error") {
                                Some(error) => Note::EndError(error.to_string()),
                                None => Note::EndOk,
                            };
                            ack_notes.lock().expect("notes").push(note);
                            continue;
                        }
                        let server = pb::AgentServerMessage::decode(payload.as_ref()).unwrap();
                        match server.message {
                            Some(pb::agent_server_message::Message::KvServerMessage(kv)) => {
                                let seq = ack_seqno.fetch_add(1, Ordering::Relaxed);
                                let _ = ack_handle
                                    .command(TransportCommand::Append {
                                        seqno: seq,
                                        message: Box::new(kv_ack(kv.id)),
                                    })
                                    .await;
                            }
                            Some(pb::agent_server_message::Message::ExecServerMessage(exec)) => {
                                ack_notes.lock().expect("notes").push(Note::Exec(exec.id));
                            }
                            Some(pb::agent_server_message::Message::ExecServerControlMessage(
                                control,
                            )) => {
                                if let Some(pb::exec_server_control_message::Message::Abort(
                                    abort,
                                )) = control.message
                                {
                                    ack_notes.lock().expect("notes").push(Note::Abort(abort.id));
                                }
                            }
                            Some(pb::agent_server_message::Message::InteractionUpdate(update)) => {
                                match update.message {
                                    Some(pb::interaction_update::Message::ThinkingDelta(delta)) => {
                                        ack_notes
                                            .lock()
                                            .expect("notes")
                                            .push(Note::Thinking(delta.text));
                                    }
                                    Some(pb::interaction_update::Message::TextDelta(delta)) => {
                                        ack_notes
                                            .lock()
                                            .expect("notes")
                                            .push(Note::Text(delta.text));
                                    }
                                    Some(pb::interaction_update::Message::TurnEnded(_)) => {
                                        ack_notes.lock().expect("notes").push(Note::TurnEnded);
                                    }
                                    _ => {}
                                }
                            }
                            _ => {}
                        }
                    }
                    if terminal {
                        break;
                    }
                }
            });
            Self {
                provider,
                registry,
                request_id: request_id.to_string(),
                handle,
                notes,
                seqno,
                _store: store,
                _directory: directory,
            }
        }

        async fn append(&self, message: pb::AgentClientMessage) {
            let seqno = self.seqno.fetch_add(1, Ordering::Relaxed);
            self.handle
                .command(TransportCommand::Append {
                    seqno,
                    message: Box::new(message),
                })
                .await
                .unwrap();
        }

        /// §148: a second Cursor conversation that declares this one and a
        /// Task tool call as its parents (the subagent Cursor started).
        async fn child(
            &self,
            request_id: &str,
            parent_request_id: &str,
            tool_call_id: &str,
        ) -> crate::cursor::TransportHandle {
            let handle = self.registry.get_or_create(request_id).await.unwrap();
            handle
                .set_parent(crate::cursor::TransportParent {
                    request_id: parent_request_id.into(),
                    tool_call_id: tool_call_id.into(),
                })
                .unwrap();
            // A run waits for the window's KV ack before its first model call
            // (the same handshake the parent side answers in `start`).
            let mut frames = handle.subscribe();
            let ack_handle = handle.clone();
            let ack_seqno = Arc::new(AtomicI64::new(1));
            tokio::spawn(async move {
                while let Some(frame) = frames.recv().await {
                    for (flags, payload) in connect::decode_frames(&frame).unwrap() {
                        if flags & connect::END_STREAM_FLAG != 0 {
                            continue;
                        }
                        let server = pb::AgentServerMessage::decode(payload.as_ref()).unwrap();
                        if let Some(pb::agent_server_message::Message::KvServerMessage(kv)) =
                            server.message
                        {
                            let seq = ack_seqno.fetch_add(1, Ordering::Relaxed);
                            let _ = ack_handle
                                .command(TransportCommand::Append {
                                    seqno: seq,
                                    message: Box::new(kv_ack(kv.id)),
                                })
                                .await;
                        }
                    }
                }
            });
            handle
        }

        async fn wait_calls(&self, count: usize) {
            self.wait(|| self.provider.calls.lock().expect("calls").len() >= count)
                .await;
        }

        async fn wait_notes(&self, pred: impl Fn(&[Note]) -> bool) {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
            loop {
                if pred(&self.notes.lock().expect("notes")) {
                    return;
                }
                if tokio::time::Instant::now() > deadline {
                    panic!("timed out, notes={:?}", self.notes.lock().expect("notes"));
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }

        async fn wait(&self, pred: impl Fn() -> bool) {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(25);
            loop {
                if pred() {
                    return;
                }
                if tokio::time::Instant::now() > deadline {
                    panic!(
                        "timed out, calls={}, notes={:?}",
                        self.provider.calls.lock().expect("calls").len(),
                        self.notes.lock().expect("notes")
                    );
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    }

    fn reply(text: &str) -> Vec<ModelEvent> {
        vec![
            ModelEvent::Start {
                model_call_id: "call".into(),
            },
            ModelEvent::ThinkingStart,
            ModelEvent::ThinkingDelta("because the order".into()),
            ModelEvent::ThinkingEnd,
            ModelEvent::TextStart,
            ModelEvent::TextDelta(text.into()),
            ModelEvent::TextEnd,
            ModelEvent::Done(FinishReason::Stop),
        ]
    }

    fn run_request(
        conversation_id: &str,
        message_id: &str,
        text: &str,
        image: bool,
    ) -> pb::AgentClientMessage {
        pb::AgentClientMessage {
            message: Some(pb::agent_client_message::Message::RunRequest(
                pb::AgentRunRequest {
                    action: Some(pb::ConversationAction {
                        action: Some(pb::conversation_action::Action::UserMessageAction(
                            pb::UserMessageAction {
                                user_message: Some(pb::UserMessage {
                                    text: text.into(),
                                    message_id: message_id.into(),
                                    mode: pb::AgentMode::Agent as i32,
                                    selected_context: image.then(|| pb::SelectedContext {
                                        selected_images: vec![pb::SelectedImage {
                                            mime_type: "image/png".into(),
                                            data_or_blob_id: Some(
                                                pb::selected_image::DataOrBlobId::Data(
                                                    PIXELS.to_vec(),
                                                ),
                                            ),
                                            ..Default::default()
                                        }],
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            },
                        )),
                        ..Default::default()
                    }),
                    conversation_id: Some(conversation_id.into()),
                    requested_model: Some(pb::RequestedModel {
                        model_id: "test-model".into(),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
            )),
        }
    }

    fn cancel_action() -> pb::AgentClientMessage {
        pb::AgentClientMessage {
            message: Some(pb::agent_client_message::Message::ConversationAction(
                pb::ConversationAction {
                    action: Some(pb::conversation_action::Action::CancelAction(
                        pb::CancelAction::default(),
                    )),
                    ..Default::default()
                },
            )),
        }
    }

    fn cancel_subagent_action(tool_call_id: &str) -> pb::AgentClientMessage {
        pb::AgentClientMessage {
            message: Some(pb::agent_client_message::Message::ConversationAction(
                pb::ConversationAction {
                    action: Some(pb::conversation_action::Action::CancelSubagentAction(
                        pb::CancelSubagentAction {
                            subagent_id: tool_call_id.into(),
                        },
                    )),
                    ..Default::default()
                },
            )),
        }
    }

    fn kv_ack(id: u32) -> pb::AgentClientMessage {
        pb::AgentClientMessage {
            message: Some(pb::agent_client_message::Message::KvClientMessage(
                pb::KvClientMessage {
                    id,
                    message: Some(pb::kv_client_message::Message::SetBlobResult(
                        pb::SetBlobResult { error: None },
                    )),
                },
            )),
        }
    }

    fn joined(notes: &[Note]) -> String {
        notes
            .iter()
            .filter_map(|note| match note {
                Note::Text(text) | Note::Thinking(text) => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }

    #[tokio::test]
    async fn reply_socket_close_keeps_the_worker_and_the_thoughts_and_the_picture() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(Arc::clone(&gate)),
            suffix: reply("the reply"),
        }]);
        let harness = Harness::start(provider, "socket-request").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request(
                    "picture-chat",
                    "same-message",
                    "draw the red square",
                    true,
                )),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        let call = harness.provider.calls.lock().expect("calls")[0].clone();
        assert_eq!(call.conversation_id, "picture-chat");
        assert!(
            call.request.history.iter().any(|message| {
                let ProjectedContent::Parts(parts) = &message.content else {
                    return false;
                };
                parts.iter().any(|part| {
                    matches!(part, ContentPart::Image { mime_type, data }
                        if mime_type == "image/png" && data == PIXELS)
                })
            }),
            "picture on this message must reach the slot"
        );
        harness
            .handle
            .command(TransportCommand::Disconnect)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        gate.notify_one();
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::EndOk)))
            .await;
        let notes = harness.notes.lock().expect("notes").clone();
        assert!(
            notes
                .iter()
                .any(|note| matches!(note, Note::Thinking(text) if text == "because the order")),
            "thoughts must reach the window: {notes:?}"
        );
        assert!(joined(&notes).contains("the reply"), "{notes:?}");
        assert!(
            notes
                .iter()
                .all(|note| !matches!(note, Note::EndError(text) if text.contains("canceled"))),
            "{notes:?}"
        );
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 1);
        let messages = harness
            ._store
            .load_current_messages(&ConversationId::new("picture-chat"))
            .await
            .unwrap();
        assert!(messages.iter().any(|message| {
            matches!(&message.content, MessageContent::Assistant { thinking, text, .. }
                if thinking.contains("because the order") && text.contains("the reply"))
        }));
    }

    #[tokio::test]
    async fn same_message_retry_does_not_start_a_second_reply() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(Arc::clone(&gate)),
            suffix: reply("once"),
        }]);
        let harness = Harness::start(provider, "join-request").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request("join-chat", "same-message", "first order", false)),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        harness
            .append(run_request("join-chat", "same-message", "first order", false))
            .await;
        tokio::time::sleep(Duration::from_millis(250)).await;
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 1);
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        gate.notify_one();
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::EndOk)))
            .await;
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 1);
        assert_eq!(joined(&harness.notes.lock().expect("notes")), "because the orderonce");
    }

    #[tokio::test]
    async fn different_message_replaces_the_first_without_gluing_the_text() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![
            Script {
                prefix: vec![
                    ModelEvent::Start {
                        model_call_id: "first".into(),
                    },
                    ModelEvent::TextStart,
                    ModelEvent::TextDelta("FIRST-MARK".into()),
                ],
                hold: Some(Arc::clone(&gate)),
                suffix: Vec::new(),
            },
            Script {
                prefix: reply("SECOND-MARK"),
                hold: None,
                suffix: Vec::new(),
            },
        ]);
        let harness = Harness::start(provider, "replace-request").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request("replace-chat", "message-a", "order a", false)),
            })
            .await
            .unwrap();
        harness
            .wait_notes(|notes| joined(notes).contains("FIRST-MARK"))
            .await;
        harness
            .append(run_request(
                "replace-chat",
                "message-b",
                "order b",
                false,
            ))
            .await;
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::EndOk)))
            .await;
        let notes = harness.notes.lock().expect("notes").clone();
        let first = notes
            .iter()
            .position(|note| matches!(note, Note::Text(text) if text.contains("FIRST-MARK")))
            .expect("first text");
        let boundary = notes
            .iter()
            .position(|note| matches!(note, Note::TurnEnded))
            .expect("turn boundary");
        let second = notes
            .iter()
            .position(|note| matches!(note, Note::Text(text) if text.contains("SECOND-MARK")))
            .expect("second text");
        assert!(first < boundary && boundary < second, "{notes:?}");
        assert!(harness.provider.cancelled.load(Ordering::Relaxed) >= 1);
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 2);
    }

    #[tokio::test]
    async fn stop_cancels_the_worker() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(gate),
            suffix: reply("should not appear"),
        }]);
        let harness = Harness::start(provider, "stop-request").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request("stop-chat", "stop-message", "stop me", false)),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        harness.append(cancel_action()).await;
        harness
            .wait_notes(|notes| {
                notes.iter().any(|note| {
                    matches!(note, Note::EndError(text) if text.contains("canceled"))
                })
            })
            .await;
        assert!(harness.provider.cancelled.load(Ordering::Relaxed) >= 1);
        assert!(!joined(&harness.notes.lock().expect("notes")).contains("should not appear"));
    }

    #[tokio::test]
    async fn a_second_conversation_is_not_written_onto_the_first_stream() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(gate),
            suffix: reply("only the first"),
        }]);
        let harness = Harness::start(provider, "split-request").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request("chat-a", "message-a", "order a", false)),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        harness
            .append(run_request("chat-b", "message-b", "OTHER-CHAT", false))
            .await;
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::EndError(_))))
            .await;
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 1);
        assert_eq!(
            harness.provider.calls.lock().expect("calls")[0].conversation_id,
            "chat-a"
        );
        assert!(!joined(&harness.notes.lock().expect("notes")).contains("OTHER-CHAT"));
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
    }

    fn bare_generation(
        run: Option<crate::run::RunHandle>,
        finished: CancellationToken,
        superseded: CancellationToken,
    ) -> super::RunGeneration {
        let (results, _receiver) = crate::cursor::tools::tool_call_result::tool_result_channel();
        let (runtime_actions, _actions) = tokio::sync::mpsc::unbounded_channel();
        let tool_runtime = crate::cursor::tools::runtime::CursorToolRuntime::default();
        super::RunGeneration {
            id: 1,
            request: pb::AgentRunRequest::default(),
            superseded,
            finished,
            run: std::sync::Arc::new(parking_lot::Mutex::new(run)),
            results,
            runtime_actions,
            tool_runtime: tool_runtime.clone(),
            tools: crate::cursor::tools::ToolDispatcher::new(tool_runtime),
        }
    }

    #[test]
    fn an_ended_phase_is_unsettled_until_the_run_task_leaves() {
        let (port, _session, handle) =
            crate::run::channel(crate::model::RunId::new("ended-run"), 1);
        port.phase.finish();
        assert_eq!(handle.phase(), crate::run::RunPhase::Ended);
        let mut generation = bare_generation(
            Some(handle),
            CancellationToken::new(),
            CancellationToken::new(),
        );
        assert!(
            super::generation_is_unsettled(Some(&generation)),
            "the model loop ending is not the reply leaving the window"
        );
        let message = run_request("chat", "same-message", "order", false);
        let pb::agent_client_message::Message::RunRequest(request) = message.message.unwrap()
        else {
            panic!("run request");
        };
        generation.request = request.clone();
        assert!(super::same_unsettled_customer_message(
            &generation,
            &request
        ));
        let other = run_request("chat", "other-message", "next", false);
        let pb::agent_client_message::Message::RunRequest(other) = other.message.unwrap() else {
            panic!("run request");
        };
        assert!(!super::same_unsettled_customer_message(
            &generation, &other
        ));
        generation.finished.cancel();
        assert!(!super::generation_is_unsettled(Some(&generation)));
        assert!(!super::same_unsettled_customer_message(
            &generation,
            &request
        ));
    }

    #[test]
    fn a_queued_cancel_is_not_reported_as_success() {
        use crate::cursor::conversation::TransportFinish;
        assert!(matches!(
            super::finish_for_disconnect(Some(TransportFinish::Cancelled), false),
            TransportFinish::Cancelled
        ));
        assert!(matches!(
            super::finish_for_disconnect(Some(TransportFinish::Failed(crate::Error::Cancelled)), false),
            TransportFinish::Failed(_)
        ));
        assert!(matches!(
            super::finish_for_disconnect(None, false),
            TransportFinish::Cancelled
        ));
        assert!(matches!(
            super::finish_for_disconnect(None, true),
            TransportFinish::Success
        ));
    }

    fn replayed_text(handle: &crate::cursor::TransportHandle) -> String {
        let mut output = handle.subscribe();
        let mut text = String::new();
        while let Ok(frame) = output.try_recv() {
            for (flags, payload) in connect::decode_frames(&frame).unwrap() {
                if flags & connect::END_STREAM_FLAG != 0 {
                    continue;
                }
                let Ok(server) = pb::AgentServerMessage::decode(payload.as_ref()) else {
                    continue;
                };
                let Some(pb::agent_server_message::Message::InteractionUpdate(update)) =
                    server.message
                else {
                    continue;
                };
                match update.message {
                    Some(pb::interaction_update::Message::TextDelta(delta)) => {
                        text.push_str(&delta.text);
                    }
                    Some(pb::interaction_update::Message::ThinkingDelta(delta)) => {
                        text.push_str(&delta.text);
                    }
                    _ => {}
                }
            }
        }
        text
    }

    #[tokio::test]
    async fn socket_drop_before_the_message_still_runs_it() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(Arc::clone(&gate)),
            suffix: reply("kept the order"),
        }]);
        let harness = Harness::start(provider, "queued-drop").await;
        let send_drop = harness.handle.command(TransportCommand::Disconnect);
        let send_message = harness.handle.command(TransportCommand::Append {
            seqno: 0,
            message: Box::new(run_request(
                "queued-chat",
                "queued-message",
                "do not drop me",
                false,
            )),
        });
        let (drop_result, message_result) = tokio::join!(send_drop, send_message);
        drop_result.unwrap();
        message_result.unwrap();
        harness.wait_calls(1).await;
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        gate.notify_one();
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::EndOk)))
            .await;
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 1);
        assert!(joined(&harness.notes.lock().expect("notes")).contains("kept the order"));
        assert!(
            harness
                .notes
                .lock()
                .expect("notes")
                .iter()
                .any(|note| matches!(note, Note::Thinking(text) if text == "because the order"))
        );
    }

    #[tokio::test]
    async fn socket_drop_after_the_reply_still_replays_on_the_same_request() {
        let provider = HoldProvider::new(vec![Script {
            prefix: reply("still on the buffer"),
            hold: None,
            suffix: Vec::new(),
        }]);
        let harness = Harness::start(provider, "replay-request").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request(
                    "replay-chat",
                    "replay-message",
                    "show the reply",
                    true,
                )),
            })
            .await
            .unwrap();
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::TurnEnded)))
            .await;
        harness
            .handle
            .command(TransportCommand::Disconnect)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let again = harness
            .registry
            .get_or_create(&harness.request_id)
            .await
            .unwrap();
        let replay = replayed_text(&again);
        assert!(
            replay.contains("still on the buffer"),
            "the next subscribe must see the reply already produced, replay={replay:?}"
        );
        assert!(
            replay.contains("because the order"),
            "thoughts stay thinking text on the replay, replay={replay:?}"
        );
        assert_eq!(harness.provider.calls.lock().expect("calls").len(), 1);
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        let call = harness.provider.calls.lock().expect("calls")[0].clone();
        assert!(
            call.request.history.iter().any(|message| {
                let ProjectedContent::Parts(parts) = &message.content else {
                    return false;
                };
                parts.iter().any(|part| {
                    matches!(part, ContentPart::Image { mime_type, data }
                        if mime_type == "image/png" && data == PIXELS)
                })
            }),
            "picture on this message must reach the slot"
        );
    }

    #[tokio::test]
    async fn stop_after_a_socket_drop_still_cancels_the_worker() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(gate),
            suffix: reply("should not appear"),
        }]);
        let harness = Harness::start(provider, "stop-after-drop").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request(
                    "stop-after-drop-chat",
                    "stop-after-drop-message",
                    "stop me",
                    false,
                )),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        harness
            .handle
            .command(TransportCommand::Disconnect)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        harness.append(cancel_action()).await;
        harness
            .wait_notes(|notes| {
                notes.iter().any(|note| {
                    matches!(note, Note::EndError(text) if text.contains("canceled"))
                })
            })
            .await;
        assert!(harness.provider.cancelled.load(Ordering::Relaxed) >= 1);
        assert!(!joined(&harness.notes.lock().expect("notes")).contains("should not appear"));
        assert!(
            harness
                .notes
                .lock()
                .expect("notes")
                .iter()
                .all(|note| !matches!(note, Note::EndOk)),
            "Stop must not be written as a clean end"
        );
    }

    #[tokio::test]
    async fn stop_after_a_socket_drop_aborts_the_tool() {
        let provider = HoldProvider::new(vec![Script {
            prefix: vec![
                ModelEvent::Start {
                    model_call_id: "tool-call".into(),
                },
                ModelEvent::ToolCallStart {
                    index: 0,
                    call_id: "call-1".into(),
                    name: "Read".into(),
                },
                ModelEvent::ToolCallArgumentsDelta {
                    index: 0,
                    delta: "{\"path\":\"/tmp/a\"}".into(),
                },
                ModelEvent::ToolCallEnd { index: 0 },
                ModelEvent::Done(FinishReason::ToolUse),
            ],
            hold: None,
            suffix: Vec::new(),
        }]);
        let harness = Harness::start(provider, "tool-stop").await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request(
                    "tool-stop-chat",
                    "tool-stop-message",
                    "read a file",
                    false,
                )),
            })
            .await
            .unwrap();
        harness
            .wait_notes(|notes| notes.iter().any(|note| matches!(note, Note::Exec(_))))
            .await;
        let exec_id = harness
            .notes
            .lock()
            .expect("notes")
            .iter()
            .find_map(|note| match note {
                Note::Exec(id) => Some(*id),
                _ => None,
            })
            .expect("exec");
        harness
            .handle
            .command(TransportCommand::Disconnect)
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            harness
                .notes
                .lock()
                .expect("notes")
                .iter()
                .all(|note| !matches!(note, Note::Abort(_) | Note::EndError(_))),
            "a socket drop must not abort the tool"
        );
        harness.append(cancel_action()).await;
        harness
            .wait_notes(|notes| {
                notes.iter().any(|note| matches!(note, Note::Abort(id) if *id == exec_id))
                    && notes.iter().any(|note| {
                        matches!(note, Note::EndError(text) if text.contains("canceled"))
                    })
            })
            .await;
        let notes = harness.notes.lock().expect("notes").clone();
        let abort_at = notes
            .iter()
            .position(|note| matches!(note, Note::Abort(id) if *id == exec_id))
            .expect("abort");
        let end_at = notes
            .iter()
            .position(|note| matches!(note, Note::EndError(text) if text.contains("canceled")))
            .expect("canceled end");
        assert!(abort_at < end_at, "{notes:?}");
        assert!(notes.iter().all(|note| !matches!(note, Note::EndOk)));
    }

    /// §148 2026-11-14: a Stop on a subagent card is a `CancelSubagentAction`
    /// on the parent conversation. It names only the parent's Task tool call,
    /// so the child's own provider call kept running after the owner pressed
    /// Stop. The child run must be cancelled too.
    #[tokio::test]
    async fn stopping_a_subagent_cancels_the_childs_own_provider_call() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(Arc::clone(&gate)),
            suffix: reply("the child finished its whole plan"),
        }]);
        let harness = Harness::start(provider, "parent-request").await;
        let child = harness
            .child("child-request", "parent-request", "task-9")
            .await;
        child
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request(
                    "child-chat",
                    "child-message",
                    "explore the tree",
                    false,
                )),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        assert_eq!(harness.provider.cancelled.load(Ordering::Relaxed), 0);
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(cancel_subagent_action("task-9")),
            })
            .await
            .unwrap();
        harness
            .wait(|| harness.provider.cancelled.load(Ordering::Relaxed) == 1)
            .await;
        gate.notify_one();
    }

    /// §148: Stop on the chat stops every subagent that chat started.
    #[tokio::test]
    async fn stopping_the_chat_cancels_the_subagents_it_started() {
        let gate = Arc::new(Notify::new());
        let provider = HoldProvider::new(vec![Script {
            prefix: Vec::new(),
            hold: Some(Arc::clone(&gate)),
            suffix: reply("the child finished its whole plan"),
        }]);
        let harness = Harness::start(provider, "parent-request").await;
        let child = harness
            .child("child-request", "parent-request", "task-9")
            .await;
        child
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(run_request(
                    "child-chat",
                    "child-message",
                    "explore the tree",
                    false,
                )),
            })
            .await
            .unwrap();
        harness.wait_calls(1).await;
        harness
            .handle
            .command(TransportCommand::Append {
                seqno: 0,
                message: Box::new(cancel_action()),
            })
            .await
            .unwrap();
        harness
            .wait(|| harness.provider.cancelled.load(Ordering::Relaxed) == 1)
            .await;
        gate.notify_one();
    }
}
