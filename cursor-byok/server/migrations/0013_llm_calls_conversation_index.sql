-- The per-turn lookups read llm_calls by conversation, newest first:
-- `latest_context_anchor` / the last usage row (every chat turn) and the
-- routed-ask answer lookup. With no index on conversation_id each one scanned
-- all 330K rows (~150 ms on 2026-12-20), and dozens of concurrent turns held
-- the 8-connection pool until requests failed "pool timed out while waiting for
-- an open connection" (the goal judge's ask among them; the goal paused).
CREATE INDEX IF NOT EXISTS llm_calls_conversation
    ON llm_calls(conversation_id, created_at_ms DESC);
