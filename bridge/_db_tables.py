import sqlite3
import sys

path = sys.argv[1]
conn = sqlite3.connect("file:" + path + "?mode=ro", uri=True)
names = [row[0] for row in conn.execute("select name from sqlite_master where type = 'table'")]
print("tables:", names)
for name in names:
    try:
        count = conn.execute(f"select count(*) from {name}").fetchone()[0]
    except sqlite3.Error as error:
        count = f"error: {error}"
    print(f"{name}: {count}")
