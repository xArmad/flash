// s74: compute (do NOT execute) the folder forgetAccount would remove for a
// hostile id. Read-only: prints paths, touches nothing.
import path from "node:path";

const accounts = path.join(import.meta.dirname, "claude-accounts");
const goRoot = path.join(import.meta.dirname, "go-accounts");
for (const id of ["..", "..\\..", "x/../..", "desktop2"]) {
  console.log(`claude id=${JSON.stringify(id)} -> ${path.join(accounts, id)}`);
  console.log(`go     id=${JSON.stringify(id)} -> ${path.join(goRoot, id)}`);
}
