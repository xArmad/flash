//! Maps conversation IDs to active conversation runtimes.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use tokio::sync::{mpsc, Mutex, Notify};

use crate::{
    cursor::{
        prompting::PromptCompiler,
        transport::{TransportHandle, TransportParent},
    },
    model::{ConversationId, RunId},
    provider::Provider,
    run::{CommandResult, RunHandle},
    search::WebCache,
    store::Store,
};

use super::{CompiledMessages, MessageDelivery, PendingMessages, TransportCommand};

#[derive(Clone)]
pub struct ConversationRegistry {
    inner: Arc<RegistryInner>,
}

#[derive(Clone)]
pub(crate) struct ConversationDependencies {
    pub store: Store,
    pub provider: Arc<dyn Provider>,
    pub compiler: PromptCompiler,
    pub web_cache: WebCache,
    /// 本地 rules 服务的 md 存储目录;编译请求上下文时合并其中的规则。
    pub local_rules_dir: Option<std::path::PathBuf>,
}

struct RegistryInner {
    current: Mutex<HashMap<ConversationId, ActiveRun>>,
    pending: Mutex<HashMap<ConversationId, PendingMessages>>,
    subagents: Mutex<HashMap<String, SubagentLink>>,
    changed: Notify,
    pub dependencies: ConversationDependencies,
}

#[derive(Clone)]
struct ActiveRun {
    run_id: RunId,
    handle: RunHandle,
}

/// §148 2026-11-14: one subagent Cursor started, recorded from the parent
/// headers on the child's Bidi append. `tool_call_id` is the parent's Task
/// call — the id a `CancelSubagentAction` names — and `request_id` is the
/// child's own transport, which is the parent id for its own children.
#[derive(Clone, Debug)]
struct SubagentLink {
    parent_request_id: String,
    request_id: String,
    conversation_id: ConversationId,
    stopped: bool,
}

impl ConversationRegistry {
    pub fn new(
        store: Store,
        provider: Arc<dyn Provider>,
        compiler: PromptCompiler,
        web_cache: WebCache,
        local_rules_dir: Option<std::path::PathBuf>,
    ) -> Self {
        Self {
            inner: Arc::new(RegistryInner {
                current: Mutex::new(HashMap::new()),
                pending: Mutex::new(HashMap::new()),
                subagents: Mutex::new(HashMap::new()),
                changed: Notify::new(),
                dependencies: ConversationDependencies {
                    store,
                    provider,
                    compiler,
                    web_cache,
                    local_rules_dir,
                },
            }),
        }
    }

    pub(crate) fn dependencies(&self) -> &ConversationDependencies {
        &self.inner.dependencies
    }

    pub(crate) fn bind_transport(
        &self,
        handle: TransportHandle,
        receiver: mpsc::Receiver<TransportCommand>,
    ) {
        super::ConversationRuntime::spawn(self.clone(), handle, receiver);
    }

    pub(crate) async fn activate(
        &self,
        conversation_id: ConversationId,
        run_id: RunId,
        handle: RunHandle,
    ) {
        let previous = self.inner.current.lock().await.insert(
            conversation_id,
            ActiveRun {
                run_id: run_id.clone(),
                handle,
            },
        );
        if let Some(previous) = previous.filter(|previous| previous.run_id != run_id) {
            previous.handle.cancel();
        }
    }

    pub async fn deliver(
        &self,
        conversation_id: &ConversationId,
        compiled: CompiledMessages,
    ) -> CommandResult {
        if compiled.delivery == MessageDelivery::Ignore {
            return CommandResult::Applied;
        }
        let active = self
            .inner
            .current
            .lock()
            .await
            .get(conversation_id)
            .cloned();
        let Some(active) = active else {
            self.inner
                .pending
                .lock()
                .await
                .entry(conversation_id.clone())
                .or_default()
                .push(compiled);
            return CommandResult::RunEnded;
        };
        if compiled
            .target_run_id
            .as_ref()
            .is_some_and(|target| target != &active.run_id)
        {
            return CommandResult::StaleTarget;
        }
        let pending = compiled.clone();
        let result = match compiled.delivery {
            MessageDelivery::Ignore => CommandResult::Applied,
            MessageDelivery::InsertMessages => {
                active
                    .handle
                    .insert_messages(compiled.event_id, compiled.messages)
                    .await
            }
            MessageDelivery::BreakMessages => {
                active
                    .handle
                    .break_messages(compiled.event_id, compiled.messages)
                    .await
            }
        };
        if matches!(result, CommandResult::RunClosing | CommandResult::RunEnded) {
            self.inner
                .pending
                .lock()
                .await
                .entry(conversation_id.clone())
                .or_default()
                .push(pending);
        }
        result
    }

    pub(crate) async fn release(&self, conversation_id: &ConversationId, run_id: &RunId) {
        let mut current = self.inner.current.lock().await;
        if current
            .get(conversation_id)
            .is_some_and(|run| &run.run_id == run_id)
        {
            current.remove(conversation_id);
            self.inner.changed.notify_waiters();
        }
    }

    /// §148: records the subagent a child conversation belongs to and reports
    /// whether that subagent was already stopped, so a turn that arrives after
    /// Stop cannot start.
    pub(crate) async fn note_subagent(
        &self,
        parent: &TransportParent,
        request_id: &str,
        conversation_id: &ConversationId,
    ) -> bool {
        let mut subagents = self.inner.subagents.lock().await;
        match subagents.get_mut(&parent.tool_call_id) {
            Some(link) => {
                link.request_id = request_id.to_owned();
                link.conversation_id = conversation_id.clone();
                link.stopped
            }
            None => {
                subagents.insert(
                    parent.tool_call_id.clone(),
                    SubagentLink {
                        parent_request_id: parent.request_id.clone(),
                        request_id: request_id.to_owned(),
                        conversation_id: conversation_id.clone(),
                        stopped: false,
                    },
                );
                false
            }
        }
    }

    /// §148: `CancelSubagentAction` names the parent's Task call, not the
    /// child's conversation, so the proxy used to abort only the parent's exec
    /// while the subagent kept generating. Cancel the run behind that link.
    pub(crate) async fn cancel_subagent(&self, tool_call_id: &str) -> bool {
        let link = {
            let mut subagents = self.inner.subagents.lock().await;
            subagents.get_mut(tool_call_id).map(|link| {
                link.stopped = true;
                link.clone()
            })
        };
        match link {
            Some(link) => self.cancel_active(&link.conversation_id).await,
            None => false,
        }
    }

    /// §148: Stop on the chat stops every subagent that chat started, at any
    /// depth. Each child's own transport is the parent id for its children.
    pub(crate) async fn cancel_subagents(&self, parent_request_id: &str) -> usize {
        let subagents = self.inner.subagents.lock().await.clone();
        let mut parents = vec![parent_request_id.to_owned()];
        let mut seen = HashSet::new();
        let mut stopped = 0;
        while let Some(parent) = parents.pop() {
            let children = subagents
                .iter()
                .filter(|(tool_call_id, link)| {
                    link.parent_request_id == parent && seen.insert((*tool_call_id).clone())
                })
                .map(|(_, link)| link.clone())
                .collect::<Vec<_>>();
            for link in children {
                if self.cancel_active(&link.conversation_id).await {
                    stopped += 1;
                }
                parents.push(link.request_id);
            }
        }
        if !seen.is_empty() {
            let mut subagents = self.inner.subagents.lock().await;
            for tool_call_id in &seen {
                if let Some(link) = subagents.get_mut(tool_call_id) {
                    link.stopped = true;
                }
            }
        }
        stopped
    }

    async fn cancel_active(&self, conversation_id: &ConversationId) -> bool {
        let handle = self
            .inner
            .current
            .lock()
            .await
            .get(conversation_id)
            .map(|active| active.handle.clone());
        match handle {
            Some(handle) => {
                handle.cancel();
                true
            }
            None => false,
        }
    }

    pub(crate) async fn wait_until_idle(&self, conversation_id: &ConversationId) {
        loop {
            let changed = self.inner.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if !self
                .inner
                .current
                .lock()
                .await
                .contains_key(conversation_id)
            {
                return;
            }
            changed.await;
        }
    }

    pub(crate) async fn take_pending(
        &self,
        conversation_id: &ConversationId,
    ) -> Vec<CompiledMessages> {
        self.inner
            .pending
            .lock()
            .await
            .remove(conversation_id)
            .map(|mut pending| pending.drain().collect())
            .unwrap_or_default()
    }

    pub async fn shutdown(&self) {
        let current = std::mem::take(&mut *self.inner.current.lock().await);
        for active in current.into_values() {
            active.handle.cancel();
        }
    }
}
