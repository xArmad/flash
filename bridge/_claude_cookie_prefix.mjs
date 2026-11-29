import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.TEMP + "\\claude-cookies-copy", { readOnly: true });
for (const row of db.prepare("select name, encrypted_value from cookies where name in ('sessionKey','lastActiveOrg','anthropic-device-id')").all()) {
  const b = Buffer.from(row.encrypted_value);
  console.log(row.name, b.length, b.subarray(0, 3).toString("latin1"), b[0], b[1], b[2]);
}
