/**
 * Replay slice A's two recorded edits to docs/CHANGES.md.
 *
 * This turn's `write` replaced the file by mistake; the full 1687-line file was
 * restored byte-for-byte from Cursor's checkpoint (`anysphere.cursor-commits`,
 * `docs/CHANGES.md` -> `files/2ad314aa-…`). A's entry was in the deleted bytes
 * and is still recorded as tool-call arguments in its Pi session, so the same
 * old/new strings are applied here in order. Each old string must occur exactly
 * once; nothing else is written.
 */
import fs from "node:fs";

const session =
  "pi-sessions/2026-10-26T10-07-59-221Z_58137121-0c31-4e24-976c-d5f38b6f1ff5-18467339.jsonl";
const target = "..\\docs\\CHANGES.md";

const edits = [];
for (const line of fs.readFileSync(session, "utf8").split(/\r?\n/)) {
  if (!line) continue;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    continue;
  }
  if (row?.type !== "message" || row?.message?.role !== "assistant") continue;
  for (const part of row.message.content || []) {
    if (part?.type !== "toolCall" || part.name !== "edit") continue;
    const args = part.arguments || {};
    if (!/CHANGES\.md$/i.test(String(args.file_path || args.path || ""))) continue;
    if (typeof args.old_string !== "string" || typeof args.new_string !== "string") continue;
    edits.push({ old: args.old_string, next: args.new_string });
  }
}

let text = fs.readFileSync(target, "utf8");
for (const [index, edit] of edits.entries()) {
  const first = text.indexOf(edit.old);
  if (first < 0) throw new Error(`edit ${index + 1}: old_string not found`);
  if (text.indexOf(edit.old, first + 1) >= 0) {
    throw new Error(`edit ${index + 1}: old_string is not unique`);
  }
  text = `${text.slice(0, first)}${edit.next}${text.slice(first + edit.old.length)}`;
  console.log(`edit ${index + 1} applied (${edit.old.length} -> ${edit.next.length})`);
}
fs.writeFileSync(target, text, "utf8");
console.log(`wrote ${target}: ${text.split("\n").length} lines, ${Buffer.byteLength(text)} bytes`);
