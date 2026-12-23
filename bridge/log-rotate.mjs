import { existsSync, renameSync, statSync } from "node:fs";

/**
 * Move `file` aside once it is larger than `maxBytes`, keeping `keep` older
 * copies (`.1` is the newest). Only for files whose writers open them per line
 * or before each start, so a rename never strands an open handle.
 */
export function rotateLog(file, { maxBytes, keep }) {
  try {
    if (statSync(file).size <= maxBytes) return false;
    for (let i = keep - 1; i >= 1; i -= 1) {
      if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    }
    renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false; // no log yet, or another program holds it: the next call tries again
  }
}
