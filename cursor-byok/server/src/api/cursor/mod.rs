//! Wires the Cursor-facing API routes.

pub mod beacon;
pub mod bidi;
mod handlers;
pub mod flash_status;
pub mod inference;
mod lookup_reminder;
#[cfg(test)]
mod live_two_go_accounts;
pub mod proxy;
mod run_poll;
mod run_sse;

pub use handlers::router;
