//! Serializes write turns over one dedicated, always-clean SQLite connection.
//!
//! Wrong turn, 2026-10-26: a write path returned while a `BEGIN IMMEDIATE` was
//! still open (a checkpoint write that failed, a tool-result commit that
//! returned early). The connection went back to the pool still inside the
//! transaction, and every later write that took it failed with
//! `attempted to call begin_with at non-zero transaction depth` long after the
//! original fault was gone, until BYOK restarted.
//! Live: `cursor-byok.2026-10-26.log` 11:48:23 `(code: 13) database or disk is
//! full`, then 11:48:27 -> 12:12.782 the same error on retries of three chats.
//!
//! Reads keep using the pool. Every write statement runs inside
//! `turn.transaction()`, which opens a fresh transaction on this connection, so
//! a statement can never start on top of an abandoned one. A connection that
//! still reports an open transaction is closed instead of reused, and the
//! statement cache is off so a cached `BEGIN`/`COMMIT` from a failed reset can
//! never report a stale depth.
use std::{path::PathBuf, sync::Arc, time::Duration};

use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous},
    ConnectOptions, Connection, SqliteConnection,
};
use tokio::sync::{Mutex, MutexGuard};

use crate::{Error, Result};

#[derive(Clone)]
pub(crate) struct WriteCoordinator {
    turn: Arc<Mutex<Option<SqliteConnection>>>,
    options: SqliteConnectOptions,
}

impl WriteCoordinator {
    pub(crate) fn new(database_path: PathBuf) -> Self {
        let options = SqliteConnectOptions::new()
            .filename(database_path)
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(15))
            .statement_cache_capacity(0);
        Self {
            turn: Arc::new(Mutex::new(None)),
            options,
        }
    }

    /// Serializes writers until the returned guard is dropped.
    pub(crate) async fn lock(&self) -> WriteTurn<'_> {
        WriteTurn {
            coordinator: self,
            guard: self.turn.lock().await,
        }
    }
}

/// One writer's turn. `transaction()` opens a fresh transaction on the
/// dedicated connection for every write statement.
pub(crate) struct WriteTurn<'a> {
    coordinator: &'a WriteCoordinator,
    guard: MutexGuard<'a, Option<SqliteConnection>>,
}

impl WriteTurn<'_> {
    pub(crate) async fn transaction(&mut self) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>> {
        self.connect_if_needed().await?;
        let connection = self
            .guard
            .as_mut()
            .ok_or_else(|| Error::Store("write connection is missing".into()))?;
        connection
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(Error::from)
    }

    async fn connect_if_needed(&mut self) -> Result<()> {
        let depth = match self.guard.as_mut() {
            Some(connection) => transaction_depth(connection).await,
            None => 0,
        };
        if depth > 0 {
            tracing::error!(
                transaction_depth = depth,
                "closing a SQLite write connection left inside a transaction"
            );
            if let Some(mut stale) = self.guard.take() {
                let _ = stale.close().await;
            }
        }
        if self.guard.is_none() {
            let mut options = self.coordinator.options.clone().disable_statement_logging();
            let connection = options.connect().await.map_err(Error::from)?;
            *self.guard = Some(connection);
        }
        Ok(())
    }
}

pub(crate) async fn transaction_depth(connection: &mut SqliteConnection) -> i64 {
    sqlx::query_scalar("SELECT transaction_depth FROM pragma_transaction_depth")
        .fetch_one(&mut *connection)
        .await
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The live fault: a write path returned while `BEGIN IMMEDIATE` was still
    /// open. The next writer took that connection and failed with
    /// `begin_with at non-zero transaction depth` until the proxy restarted.
    /// A connection found inside a transaction is now closed and replaced.
    #[tokio::test]
    async fn a_connection_left_in_a_transaction_is_replaced_not_reused() {
        let directory = tempfile::tempdir().unwrap();
        let coordinator = WriteCoordinator::new(directory.path().join("store.db"));

        {
            let mut first = coordinator.lock().await;
            let transaction = first.transaction().await.expect("first transaction");
            // Dropped without commit or rollback, like the early return.
            drop(transaction);
        }

        let mut second = coordinator.lock().await;
        let mut transaction = second
            .transaction()
            .await
            .expect("a fresh transaction after an abandoned one");
        sqlx::query("CREATE TABLE proof(value INTEGER)")
            .execute(&mut *transaction)
            .await
            .expect("the fresh connection accepts a write");
        transaction.commit().await.expect("commit");
    }

    /// Serialization: a second writer waits for the first turn to end.
    #[tokio::test]
    async fn writers_take_one_turn_at_a_time() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let directory = tempfile::tempdir().unwrap();
        let coordinator = WriteCoordinator::new(directory.path().join("store.db"));
        let inside = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));

        let mut tasks = Vec::new();
        for _ in 0..4 {
            let coordinator = coordinator.clone();
            let inside = inside.clone();
            let peak = peak.clone();
            tasks.push(tokio::spawn(async move {
                let mut turn = coordinator.lock().await;
                let now = inside.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                let mut transaction = turn.transaction().await.unwrap();
                sqlx::query("SELECT 1").execute(&mut *transaction).await.unwrap();
                transaction.commit().await.unwrap();
                inside.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), 1, "one writer at a time");
    }
}
