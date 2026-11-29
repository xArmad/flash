import sqlite3

path = r"C:\Users\armad\.cursor-byok-v3\cursor-byok.db"
con = sqlite3.connect(path)
for key, value in con.execute("select setting_key, value_json from service_settings"):
    print(key)
    print(value)
    print("---")
