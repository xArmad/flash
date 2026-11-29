import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = process.argv[2];
const roles = new Map();
const types = new Map();
const rl = createInterface({ input: createReadStream(file) });
for await (const line of rl) {
  if (!line) continue;
  let row;
  try { row = JSON.parse(line); } catch { continue; }
  const role = row.message?.role || row.type;
  roles.set(role, (roles.get(role) || 0) + 1);
  const blocks = row.message?.content;
  if (Array.isArray(blocks)) {
    for (const block of blocks) types.set(block?.type || "?", (types.get(block?.type || "?") || 0) + 1);
  }
}
console.log("roles", [...roles.entries()].map(([k, v]) => k + "=" + v).join(" "));
console.log("blocks", [...types.entries()].map(([k, v]) => k + "=" + v).join(" "));
