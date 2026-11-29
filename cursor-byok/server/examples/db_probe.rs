// Read-only probe of the live BYOK SQLite file.
// Opened with OPEN_READ_ONLY so it can never write to the live database.
use sqlx::{ConnectOptions, Connection, Row};

#[tokio::main]
async fn main() {
    let path = std::env::args().nth(1).expect("db path");
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&path)
        .read_only(true)
        .create_if_missing(false)
        .disable_statement_logging();
    let mut conn = options.connect().await.expect("open db in read-only mode");

    let quick: String = sqlx::query_scalar("PRAGMA quick_check")
        .fetch_one(&mut conn)
        .await
        .unwrap_or_else(|error| format!("quick_check error: {error}"));
    println!("quick_check = {quick}");

    let page_count: i64 = sqlx::query_scalar("PRAGMA page_count")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    let freelist: i64 = sqlx::query_scalar("PRAGMA freelist_count")
        .fetch_one(&mut conn)
        .await
        .unwrap();
    println!("page_count = {page_count}  freelist_count = {freelist}");

    for sql in [
        "SELECT conversation_id, active_run_id, current_checkpoint_id FROM conversations WHERE active_run_id IS NOT NULL",
        "SELECT run_id, conversation_id, status FROM runs WHERE status = 'running'",
        "SELECT COUNT(*) AS n, SUM(CAST(LENGTH(payload_json) AS INTEGER)) AS bytes FROM messages",
    ] {
        println!("--- {sql}");
        let rows = sqlx::query(sql).fetch_all(&mut conn).await.expect("query");
        for row in rows {
            let mut parts = Vec::new();
            for index in 0..row.len() {
                let value: Option<String> = row.try_get(index).unwrap_or(None);
                parts.push(value.unwrap_or_else(|| "<null>".into()));
            }
            println!("{}", parts.join(" | "));
        }
    }
}
