//! Initializes and configures SQLite storage.
use std::{str::FromStr, time::Duration};

use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    SqlitePool,
};

use crate::Result;

use super::{migrations, writer::WriteCoordinator};

#[derive(Clone)]
pub struct Store {
    pub(crate) pool: SqlitePool,
    pub(crate) writes: WriteCoordinator,
}

impl Store {
    pub async fn connect(database_url: &str) -> Result<Self> {
        let options = SqliteConnectOptions::from_str(database_url)?
            .create_if_missing(true)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(5));
        let database_path = options.get_filename().to_owned();
        let pool = SqlitePoolOptions::new()
            .max_connections(8)
            .connect_with(options)
            .await?;
        migrations::run(&pool, &database_path).await?;
        reconcile_interrupted(&pool).await?;
        Ok(Self {
            pool,
            writes: WriteCoordinator::new(database_path),
        })
    }

    pub fn pool(&self) -> &SqlitePool {
        &self.pool
    }
}

/// Close work that belonged to a process which is no longer running.
///
/// A proxy can stop while runs are active: the owner closes it, a deploy
/// replaces it, or the watchdog restarts it. Those runs and calls can never
/// finish. Two stale `running` rows from the four stopped recon children
/// survived the 2026-10-26 17:26 restart and made a dead child look pending in
/// Cursor. One process owns this database, so the only unfinished rows at
/// startup belong to the process that is gone.
async fn reconcile_interrupted(pool: &SqlitePool) -> Result<()> {
    let now = now_ms();
    sqlx::query(
        "UPDATE llm_calls
         SET status = 'error', error_kind = 'interrupted',
             error_message = 'proxy restarted while the call was active',
             finished_at_ms = ?, duration_ms = MAX(0, ? - created_at_ms)
         WHERE finished_at_ms IS NULL",
    )
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    sqlx::query(
        "UPDATE runs
         SET status = 'failed', failure_category = 'interrupted',
             failure_summary = 'proxy restarted while the run was active',
             updated_at_ms = ?
         WHERE status = 'running'",
    )
    .bind(now)
    .execute(pool)
    .await?;
    sqlx::query(
        "UPDATE conversations
         SET active_run_id = NULL, updated_at_ms = ?
         WHERE active_run_id IS NOT NULL",
    )
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The 17:26 restart left two `running` runs in the live database. A second
    /// `connect` is what a restarted process does; it must close them.
    #[tokio::test]
    async fn a_restart_closes_runs_and_calls_left_running() {
        let directory = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}", directory.path().join("store.db").display());
        let first = Store::connect(&url).await.unwrap();
        sqlx::query(
            "INSERT INTO conversations(conversation_id, current_checkpoint_id, active_run_id, updated_at_ms)
             VALUES ('c', 1, 'r', 0)",
        )
        .execute(&first.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO conversation_checkpoints(checkpoint_id, conversation_id, parent_checkpoint_id, state_digest, created_at_ms)
             VALUES (1, 'c', NULL, zeroblob(32), 0)",
        )
        .execute(&first.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO runs(run_id, conversation_id, base_checkpoint_id, head_checkpoint_id, run_kind, status, provider_call_index, created_at_ms, updated_at_ms)
             VALUES ('r', 'c', 1, 1, 'root', 'running', 3, 0, 0)",
        )
        .execute(&first.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO llm_calls(call_id, run_id, conversation_id, provider_call_index, provider_type, provider_url,
                 request_type, request_url, model_id, display_name, status, created_at_ms, message_count, tool_count, detailed)
             VALUES ('call', 'r', 'c', 3, 'p', 'u', 't', 'u', 'm', 'd', 'running', 0, 0, 0, 0)",
        )
        .execute(&first.pool)
        .await
        .unwrap();

        let second = Store::connect(&url).await.unwrap();

        let status: String = sqlx::query_scalar("SELECT status FROM runs WHERE run_id = 'r'")
            .fetch_one(&second.pool)
            .await
            .unwrap();
        assert_eq!(status, "failed");
        let active: Option<String> =
            sqlx::query_scalar("SELECT active_run_id FROM conversations WHERE conversation_id = 'c'")
                .fetch_one(&second.pool)
                .await
                .unwrap();
        assert_eq!(active, None, "the conversation no longer points at a dead run");
        let (call_status, finished): (String, Option<i64>) = sqlx::query_as(
            "SELECT status, finished_at_ms FROM llm_calls WHERE call_id = 'call'",
        )
        .fetch_one(&second.pool)
        .await
        .unwrap();
        assert_eq!(call_status, "error");
        assert!(finished.is_some(), "the open call was closed");
    }
}
