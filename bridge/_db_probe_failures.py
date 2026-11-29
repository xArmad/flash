"""Second read-only probe: today's failures and header waits.

Opened mode=ro. Purpose: decide whether any provider call really waited on
response headers for longer than the five-minute stream bound, and how many
runs are left claiming `running` by a dead proxy process.
"""
import os
import sqlite3
import time

db = os.path.join(os.environ["USERPROFILE"], ".cursor-byok-v3", "cursor-byok.db")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
cur = con.cursor()

day_start = int(time.time() * 1000) - 12 * 3600 * 1000

print("== calls today by status/error ==")
for row in cur.execute(
    "select status, coalesce(error_kind,'-'), coalesce(substr(error_message,1,90),'-'), count(*) "
    "from llm_calls where created_at_ms >= ? group by 1,2,3 order by 4 desc",
    (day_start,),
):
    print(" ", row)

print("\n== slowest response headers today (top 8) ==")
for row in cur.execute(
    "select conversation_id, provider_call_index, status, ttfb_ms, duration_ms, "
    "coalesce(http_status,'-'), coalesce(substr(error_message,1,70),'-') "
    "from llm_calls where created_at_ms >= ? and ttfb_ms is not null "
    "order by ttfb_ms desc limit 8",
    (day_start,),
):
    print(" ", row)

print("\n== slowest first event today (top 8) ==")
for row in cur.execute(
    "select conversation_id, provider_call_index, status, "
    "(first_event_at_ms - request_started_at_ms) as first_event_ms, stream_event_count "
    "from llm_calls where created_at_ms >= ? and first_event_at_ms is not null "
    "order by first_event_ms desc limit 8",
    (day_start,),
):
    print(" ", row)

print("\n== runs still marked running ==")
for row in cur.execute(
    "select run_id, conversation_id, provider_call_index, created_at_ms, updated_at_ms "
    "from runs where status = 'running' order by updated_at_ms desc"
):
    age = (int(time.time() * 1000) - int(row[4])) // 1000
    print(f"  {row[0]} conv={row[1]} idx={row[2]} last_update={age}s ago")

con.close()
