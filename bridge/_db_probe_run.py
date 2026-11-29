"""Read-only: the shape of the last calls on one run.

Usage: python bridge/_db_probe_run.py <conversation_id>
"""
import os
import sqlite3
import sys

conversation = sys.argv[1] if len(sys.argv) > 1 else "012729a5-0f18-4451-a7a5-b662e8c4d494"
db = os.path.join(os.environ["USERPROFILE"], ".cursor-byok-v3", "cursor-byok.db")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)

print("== last calls for conversation", conversation, "==")
rows = list(
    con.execute(
        "select run_id, provider_call_index, http_status, stream_event_count, duration_ms, "
        "ttfb_ms, ttfr_ms, ttft_ms, status, error_kind, substr(coalesce(error_message,''),1,120), created_at_ms "
        "from llm_calls where conversation_id = ? order by created_at_ms desc limit 25",
        (conversation,),
    )
)
for row in rows:
    print(" ", row)

print("\n== runs ==")
for row in con.execute(
    "select run_id, status, created_at_ms from runs where conversation_id = ? "
    "order by created_at_ms desc limit 8",
    (conversation,),
):
    print(" ", row)
con.close()
