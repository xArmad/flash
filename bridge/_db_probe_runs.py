"""Read-only probe of the proxy store: what happened to today's model calls.

Opened with mode=ro so a live proxy keeps its writer lock. Failure of this
probe must never touch the store.
"""
import os
import sqlite3

db = os.path.join(os.environ["USERPROFILE"], ".cursor-byok-v3", "cursor-byok.db")
con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=10)
cur = con.cursor()

names = [r[0] for r in cur.execute("select name from sqlite_master where type='table' order by name")]
print("TABLES:", ", ".join(names))

for table in ("llm_calls", "model_calls", "runs"):
    if table not in names:
        continue
    cols = [r[1] for r in cur.execute(f"pragma table_info({table})")]
    print(f"\n== {table} cols ==\n{cols}")
    try:
        rows = list(cur.execute(f"select * from {table} order by rowid desc limit 12"))
    except sqlite3.Error as exc:
        print("  query failed:", exc)
        continue
    for row in rows:
        print(" ", {c: (str(v)[:180] if v is not None else None) for c, v in zip(cols, row)})

con.close()
