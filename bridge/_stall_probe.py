import sqlite3, os, time, datetime

p = os.path.join(os.environ['USERPROFILE'], '.cursor-byok-v3', 'cursor-byok.db')
c = sqlite3.connect(f'file:{p}?mode=ro', uri=True, timeout=5)
cols = [r[1] for r in c.execute("pragma table_info(llm_calls)")]
print("COLS", cols)


def ts(ms):
    try:
        return datetime.datetime.utcfromtimestamp(int(ms) / 1000).strftime('%H:%M:%S')
    except Exception:
        return str(ms)


q = """select conversation_id, call_id, provider_call_index, status, http_status,
       stream_event_count, created_at_ms, finished_at_ms, error_kind,
       substr(error_message,1,140)
       from llm_calls order by created_at_ms desc limit 30"""
for r in c.execute(q):
    print("CALL", ts(r[6]), "end", ts(r[7]) if r[7] else "-", r[0][:8], r[1][:14], "idx", r[2], r[3], "http", r[4], "ev", r[5], r[8], (r[9] or "").replace("\n", " ")[:110])

print()
q2 = """select conversation_id, run_id, status, provider_call_index, updated_at_ms
        from runs order by updated_at_ms desc limit 8"""
for r in c.execute(q2):
    print("RUN", ts(r[4]), r[0][:8], r[1][:14], r[2], "idx", r[3])
c.close()
