//! Defines retry policy for one logical model call.

use std::time::Duration;

use super::{ModelCycleFailure, RunFailure};

pub(super) const MAX_MODEL_RETRIES: u32 = 8;
pub(super) const MODEL_RETRY_DELAY: Duration = Duration::from_secs(5);

/// How many full idle windows an empty stream may spend. One retry separates a
/// transient network blip from a dead worker; eight cost the owner forty
/// minutes of "pending" on 2026-10-26 (four recon children: `retry-3` ended on
/// the 300 s bound, `retry-4` was still waiting with zero events).
const EMPTY_STALL_RETRIES: u32 = 1;

fn is_empty_stream_stall(failure: &ModelCycleFailure) -> bool {
    if !failure.partial_text.is_empty() || !failure.partial_reasoning.is_empty() {
        return false;
    }
    let RunFailure::Provider(message) = &failure.failure else {
        return false;
    };
    // Two shapes mean the same thing: the proxy's own idle bound fired, or the
    // slot aborted a quiet turn and destroyed the response, which arrives as a
    // body transport failure. Both produced no content, and both repeat the
    // same wait on every attempt.
    message.contains("provider stream idle timeout")
        || message.contains("provider stream transport failed while reading the response body")
}

pub(super) fn should_retry(failure: &ModelCycleFailure, retries: u32) -> bool {
    if !failure.retryable {
        return false;
    }
    // A stream that produced no text and no reasoning and then ended on a
    // stall repeats the same wait on every attempt. A stream that died after
    // producing text keeps the full budget, because the retry can still save
    // the reply.
    let limit = if is_empty_stream_stall(failure) {
        EMPTY_STALL_RETRIES
    } else {
        MAX_MODEL_RETRIES
    };
    retries < limit
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{ModelCycleFailure, RunFailure};

    fn failure(retryable: bool) -> ModelCycleFailure {
        ModelCycleFailure {
            failure: RunFailure::Provider("failed".into()),
            partial_text: String::new(),
            partial_reasoning: String::new(),
            usage: None,
            retryable,
        }
    }

    fn idle_stall(partial_text: &str) -> ModelCycleFailure {
        ModelCycleFailure {
            failure: RunFailure::Provider(
                "provider error: provider stream idle timeout: no events received for 300 seconds (5 minutes)"
                    .into(),
            ),
            partial_text: partial_text.into(),
            partial_reasoning: String::new(),
            usage: None,
            retryable: true,
        }
    }

    fn destroyed_stream(partial_text: &str) -> ModelCycleFailure {
        ModelCycleFailure {
            failure: RunFailure::Provider(
                "provider stream transport failed while reading the response body: error decoding response body"
                    .into(),
            ),
            partial_text: partial_text.into(),
            partial_reasoning: String::new(),
            usage: None,
            retryable: true,
        }
    }

    #[test]
    fn permits_eight_retries_after_the_initial_attempt() {
        let retryable = failure(true);
        for retries in 0..MAX_MODEL_RETRIES {
            assert!(should_retry(&retryable, retries));
        }
        assert!(!should_retry(&retryable, MAX_MODEL_RETRIES));
    }

    #[test]
    fn terminal_failures_never_retry() {
        assert!(!should_retry(&failure(false), 0));
    }

    #[test]
    fn an_empty_idle_stall_gets_one_retry_not_eight() {
        let stall = idle_stall("");
        assert!(should_retry(&stall, 0), "the first retry covers a blip");
        assert!(!should_retry(&stall, 1), "a second full window is not spent");
    }

    #[test]
    fn an_idle_stall_after_text_keeps_the_full_budget() {
        let stall = idle_stall("half an answer");
        for retries in 0..MAX_MODEL_RETRIES {
            assert!(should_retry(&stall, retries), "retry {retries} may save the reply");
        }
        assert!(!should_retry(&stall, MAX_MODEL_RETRIES));
    }

    #[test]
    fn a_destroyed_empty_stream_also_gets_one_retry() {
        // The slot aborts a quiet turn and destroys the response. That arrives
        // here as a body transport failure, not as the proxy's idle message.
        let destroyed = destroyed_stream("");
        assert!(should_retry(&destroyed, 0));
        assert!(!should_retry(&destroyed, 1), "a second full wait is not spent");
        let partial = destroyed_stream("half an answer");
        assert!(should_retry(&partial, 0));
        assert!(should_retry(&partial, MAX_MODEL_RETRIES - 1));
        assert!(!should_retry(&partial, MAX_MODEL_RETRIES));
    }
}
