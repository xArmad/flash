import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";

/**
 * renameSync, tried again while another program holds the target open: Windows
 * answers EPERM or EBUSY for as long as a reader or a virus scanner has it.
 */
export function renameWithRetry(from, to, budgetMs) {
  const deadline = Date.now() + budgetMs;
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const left = deadline - Date.now();
      if (left <= 0 || !["EPERM", "EACCES", "EBUSY", "EEXIST"].includes(error?.code)) throw error;
      // Jittered, so two writers do not retry in step.
      const wait = Math.min(20 + attempt * 20 + Math.floor(Math.random() * 20), left);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

export function writeJsonFile(path, value) {
  const tmp = `${path}.flash-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}
