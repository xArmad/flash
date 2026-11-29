// Publication check: scan the files git would commit for credential-shaped
// strings and for dump paths. One decision lives in `_publish_gate.mjs`
// (docs/knowledge/contracts/publish-gate.md); this file is only its CLI.
// Prints file:line and the rule name, never the value.
// Usage: git add -A --dry-run | node bridge/_audit_secret_scan.mjs
//        node bridge/_audit_secret_scan.mjs --list <paths...>
import { readFileSync } from "node:fs";
import { main } from "./_publish_gate.mjs";

let input = "";
if (!process.argv.includes("--list") && !process.stdin.isTTY) {
  try {
    input = readFileSync(0, "utf8");
  } catch {
    input = "";
  }
}
process.exit(main(process.argv, input));
