//! Buffers, replays, broadcasts, and atomically closes downstream output.

use bytes::Bytes;
use tokio::sync::mpsc;

#[derive(Default)]
pub struct OutputHub {
    state: parking_lot::Mutex<OutputState>,
}

#[derive(Default)]
struct OutputState {
    history: Vec<Bytes>,
    subscribers: Vec<mpsc::UnboundedSender<Bytes>>,
    closed: bool,
}

impl OutputHub {
    pub fn emit(&self, frame: Bytes) -> bool {
        let mut state = self.state.lock();
        if state.closed {
            return false;
        }
        state.history.push(frame.clone());
        state
            .subscribers
            .retain(|subscriber| subscriber.send(frame.clone()).is_ok());
        true
    }

    pub fn subscribe(&self) -> mpsc::UnboundedReceiver<Bytes> {
        let (sender, receiver) = mpsc::unbounded_channel();
        let mut state = self.state.lock();
        for frame in &state.history {
            let _ = sender.send(frame.clone());
        }
        state.subscribers.push(sender);
        receiver
    }

    /// Reopens a hub that `close` sealed.
    ///
    /// Wrong turn, 2026-10-26: `close` was permanent, and `emit` turned every
    /// later frame into `RunNotFound`. When Cursor retried the same message on
    /// the same Bidi stream (the live wedge in
    /// `docs/CHANGES.md`, 2026-10-26), the retry reached the actor but every
    /// frame it wrote was dropped, so the window waited on a socket that could
    /// never answer until the BYOK process was restarted.
    pub fn reopen(&self) {
        let mut state = self.state.lock();
        state.closed = false;
        state.subscribers.retain(|subscriber| !subscriber.is_closed());
    }

    pub fn close(&self) -> bool {
        let mut state = self.state.lock();
        if state.closed {
            return false;
        }
        state.closed = true;
        state.subscribers.clear();
        drop(state);
        true
    }
}
