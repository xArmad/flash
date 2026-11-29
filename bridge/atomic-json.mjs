import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";

export function writeJsonFile(path, value) {
  const tmp = `${path}.flash-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}
