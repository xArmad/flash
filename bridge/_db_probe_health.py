"""Read-only probe: did an empty stall cost eight idle windows after the
destroyed-stream retry cap shipped?

Opened with mode=ro so a live proxy keeps its writer lock. Prints:
  - the last 20 llm_calls rows with their error text and duration
  - every run since a cutoff that has more than two provider calls
  - how many calls followed a body-transport failure inside the same run

Usage: python bridge/_db_probe_health.py [hours]
"""
import os
import sqlite3
import sys
import time

hours = float(sys.argv[1]) if len(sys.argv) > 1 else 6.0
since_ms = int((time.time() - hours * 3600) * 1000)

db = os.path.join(os.environ["USERPROFILE"], ".cursor-byok-v3", "cursor-byok.db")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
cur = con.cursor()

cols = [r[1] for r in cur.execute("pragma table_info(llm_calls)")]
print("llm_calls cols:", cols)

# Find the timestamp column without assuming its name.
time_col = next(
    (name for name in ("started_at_ms", "created_at_ms", "started_at", "created_at") if name in cols),
    None,
)
error_cols = [name for name in ("error_message", "error", "error_kind") if name in cols]
print("time column:", time_col)

select = ", ".join(
    name
    for name in (
        "call_id",
        "run_id",
        "provider_call_index",
        "http_status",
        "stream_event_count",
        *error_cols,
        "status",
        time_col,
    )
    if name in cols
)
row = f"where {time_col} >= {since_ms}" if time_col else ""
rows = list(cur.execute(f"select {select} from llm_calls {row} order by rowid desc limit 40"))
print(f"\n== last {len(rows)} calls (newest first) ==")
for values in rows:
    item = dict(zip(select.split(", "), values))
    error = " | ".join(str(item.get(name) or "") for name in error_cols).replace("\n", " ")
    print(
        " ",
        item.get("run_id"),
        "idx=",
        item.get("provider_call_index"),
        "status=",
        item.get("http_status"),
        "events=",
        item.get("stream_event_count"),
        "error=",
        error[:160],
    )

print("\n== runs with more than two provider calls ==")
row = f"having count(*) > 2" if time_col else ""
query = (
    f"select run_id, count(*) as calls, min(provider_call_index) as first_idx, "
    f"max(provider_call_index) as last_idx from llm_calls "
    + (f"where {time_col} >= {since_ms} " if time_col else "")
    + "group by run_id "
    + row
    + " order by calls desc limit 10"
)
found = False
error_pick = error_cols[0] if error_cols else None
for run_id, calls, first_idx, last_idx in cur.execute(query):
    found = True
    print(f"  {run_id} calls={calls} idx={first_idx}..{last_idx}")
    if error_pick:
        for (message,) in cur.execute(
            f"select {error_pick} from llm_calls where run_id = ? and {error_pick} is not null "
            "order by provider_call_index",
            (run_id,),
        ):
            print("    -", str(message).replace("\n", " ")[:150])
if not found:
    print("  none")

print("\n== runs by status ==")
for status, count in cur.execute(
    "select status, count(*) from runs group by status order by count(*) desc"
):
    print(f"  {status}: {count}")

print("\n== stale running runs ==")
stale = list(
    cur.execute(
        "select run_id, conversation_id, status from runs where status = 'running' limit 20"
    )
)
for values in stale:
    print(" ", values)
if not stale:
    print("  none")

con.close()
