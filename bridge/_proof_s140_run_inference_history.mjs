/**
 * §140 proof — RunInference histories are capped to the provider window.
 *
 * Cursor's 3.30.8 local loop resends the whole chat on every invocation. A
 * chat that accumulated failed retries reached 13,284 messages / 6,760,951
 * prompt tokens and the provider rejected it before the model saw the current
 * turn. The Rust test builds a synthetic 10,004-message / roughly 5M-token
 * history with a recent tool round, then asserts the bridge keeps a suffix
 * that fits the context budget, drops the old retries, retains the current
 * user turn, and never leaves an orphaned tool result at the cut boundary.
 *
 * @proof-kind state (needs the engine's cargo registry already fetched (cargo --offline))
 * @proof-timeout 180000
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.join(here, "..", "cursor-byok");
const filter =
  "api::cursor::inference::tests::synthetic_oversized_run_inference_history_is_capped_and_keeps_recent_tool_pair";
const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";

const result = spawnSync(
  cargo,
  ["test", "--offline", "-p", "cursor-server", "--lib", filter, "--", "--exact"],
  {
    cwd: project,
    encoding: "utf8",
    timeout: 170_000,
  },
);

if (result.error) {
  console.error(`FAIL  cargo test did not run: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  console.error(`FAIL  oversized RunInference history test exited ${result.status}`);
  process.exit(1);
}

const passed = /test result: ok\. 1 passed/.test(result.stdout || "");
if (!passed) {
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  console.error("FAIL  synthetic oversized history test did not report a pass");
  process.exit(1);
}

console.log("pass  synthetic 10,004-message RunInference history fits the context window");
console.log("pass  recent tool call/result pair and current user turn survive the trim");
