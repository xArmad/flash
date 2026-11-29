//! Scratch repro for the live 2026-10-26 wedge (kept while proving the fix;
//! the permanent regression test is in `tests/error_lifecycle.rs`).
//!
//! Live evidence (`cursor-byok.2026-10-26.log`):
//!   11:38:10 `ignoring ToolCompletion delivered after Run stopped accepting results`
//!   11:38:11 `failed to prepare Cursor Run ... begin_with at non-zero transaction depth`
//!   11:41:33 `failed to build or publish Cursor checkpoint ... begin_with ...`
//!   11:48:23 `failed to build or publish Cursor checkpoint ... (code: 13)`
//!   11:48:27 .. 12:12 every retry `Run claim failed` / `failed to prepare`
//!
//! Hypothesis under test: once a transport stops accepting appends (an output
//! write failed, or the reply socket dropped), `bidi::append` rejects every
//! later append with `RunNotFound`, so Cursor's retry of the same message can
//! never reach the actor again and the window waits until BYOK restarts.
#[path = "support/fake_provider.rs"]
mod fake_provider;

use std::sync::Arc;

use cursor_server::{
    api::cursor::bidi::{self, DecodedAppend},
    cursor::prompting::{PromptAssets, PromptCompiler},
    cursor::protocol::{connect, proto::agent::v1 as pb},
    cursor::{TransportCommand, TransportRegistry},
    provider::{FinishReason, ModelEvent},
};
use prost::Message;

#[tokio::test]
async fn a_retried_run_request_reaches_a_transport_that_stopped_accepting() {
    let directory = tempfile::tempdir().unwrap();
    let url = format!("sqlite://{}", directory.path().join("wedge.db").display());
    let store = cursor_server::store::Store::connect(&url).await.unwrap();

    let provider = fake_provider::FakeProvider::default();
    provider.push(vec![
        ModelEvent::Start {
            model_call_id: "model-call".into(),
        },
        ModelEvent::TextStart,
        ModelEvent::TextDelta("first".into()),
        ModelEvent::TextEnd,
        ModelEvent::Done(FinishReason::Stop),
    ]);
    provider.push(vec![
        ModelEvent::Start {
            model_call_id: "retry-model-call".into(),
        },
        ModelEvent::TextStart,
        ModelEvent::TextDelta("retried".into()),
        ModelEvent::TextEnd,
        ModelEvent::Done(FinishReason::Stop),
    ]);
    let assets = PromptAssets::load(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("prompt/cursor")
            .as_path(),
    )
    .unwrap();
    let registry = TransportRegistry::new(
        store.clone(),
        Arc::new(provider),
        PromptCompiler::new(assets),
    );
    let handle = registry.get_or_create("wedge-request").await.unwrap();
    let mut output = handle.subscribe();
    println!("subscribed");
    handle
        .command(TransportCommand::Append {
            seqno: 0,
            message: Box::new(client_run("wedge-request", "wedge-user")),
        })
        .await
        .unwrap();
    println!("first append sent");

    // Live wedge state: the transport stopped accepting appends while the
    // actor is still alive (the reply socket dropped, or a write failed).
    handle.disconnect().await;
    handle.close_transport_for_test();

    let retry = DecodedAppend {
        request_id: "wedge-request".into(),
        seqno: 1,
        message: client_run("wedge-request", "wedge-user"),
    };
    bidi::append(&registry, retry, None)
        .await
        .expect("a retried RunRequest must not be answered with RunNotFound");
    let mut saw_retry_text = false;
    let _ = (saw_retry_text, &mut output);
}
fn client_run(request_id: &str, message_id: &str) -> pb::AgentClientMessage {
    pb::AgentClientMessage {
        message: Some(pb::agent_client_message::Message::RunRequest(
            pb::AgentRunRequest {
                action: Some(pb::ConversationAction {
                    action: Some(pb::conversation_action::Action::UserMessageAction(
                        pb::UserMessageAction {
                            user_message: Some(pb::UserMessage {
                                text: "hello".into(),
                                message_id: message_id.into(),
                                mode: pb::AgentMode::Agent as i32,
                                ..Default::default()
                            }),
                            ..Default::default()
                        },
                    )),
                    ..Default::default()
                }),
                conversation_id: Some(format!("{request_id}-conversation")),
                run_id: Some(request_id.into()),
                requested_model: Some(pb::RequestedModel {
                    model_id: "test-model".into(),
                    ..Default::default()
                }),
                ..Default::default()
            },
        )),
    }
}
