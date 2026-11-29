/**
 * @proof-kind state (case B cites real files of this machine's Cursor install)
 * §38 2026-10-30 — proof: subagent-verify correctly distinguishes
 *   (A) a mostly-hallucinated subagent report → "reject"
 *   (B) a mostly-real subagent report         → "trust"
 *   (C) a mixed report                        → "sanitize"
 *
 * Case A uses the actual hallucinated DSH report from the subagent run
 * on 2026-10-30 ~17:40 — every file:line it cited turned out not to
 * exist in the real `deepseek-harness/` tree.
 *
 * Case B uses the Cursor install's REAL file paths (verified by hand
 * this turn: product.json 724 bytes, workbench.desktop.main.js 42 MB).
 *
 * Case C mixes real and fake citations.
 */
import { verifyReport } from "./subagent-verify.mjs";

const ROOTS = [
  "c:/Users/armad/Documents/reversecursor",
  "C:/Users/armad",
];

// ---- Case A: hallucinated DSH report ----
const flashDshReport = `
The harness is at \`deepseek-harness/package.json\` and \`deepseek-harness/benchmarks/run-cache-bench.mjs:34\`
imports constants from \`bridge/legacy-engine.mjs\`. See \`deepseek-harness/compare/prefix-strategies.mjs:21\`
for cache analysis. Schema at \`deepseek-harness/schemas/opencode-go-protocol.json\`.
Drift monitor at \`deepseek-harness/tools/prefix-drift.mjs\`.
Also \`deepseek-harness/vendor-mock/mock-server.mjs\`,
\`deepseek-harness/experiments/v4.0-comparison/report.md\`,
\`deepseek-harness/legacy/claude-prefix/preamble.mjs\`,
\`deepseek-harness/sdk/python/client.py\`.
`;

// ---- Case B: real Cursor install paths ----
const realCursorReport = `
Cursor's product config: \`C:/Users/armad/AppData/Local/Programs/cursor/resources/app/product.json\`
Package manifest: \`C:/Users/armad/AppData/Local/Programs/cursor/resources/app/package.json\`
Compiled workbench: \`C:/Users/armad/AppData/Local/Programs/cursor/resources/app/out/vs/workbench/workbench.desktop.main.js\`
User data: \`C:/Users/armad/AppData/Roaming/Cursor/User/settings.json\`
`;

// ---- Case C: mixed (half real, half fake) ----
const mixedReport = `
Fix at \`bridge/claude-desktop.mjs:1601\` (real) and \`bridge/claude-desktop.mjs:1143\` (real).
See also \`bridge/native-operating-contract.md:1\` (real) and \`bridge/foo-bar-nonexistent.mjs:999\` (fake).
Reference docs at \`docs/CHANGES.md\` (real) and \`docs/NEVER-EXISTED.md\` (fake).
`;

const checks = [];
const check = (name, cond, note = "") => checks.push({ name, pass: !!cond, note });

const A = verifyReport(flashDshReport, ROOTS);
console.log("\n== A: Flash DSH (hallucinated) ==");
console.log(JSON.stringify(A, null, 2));
check("A total citations >= 5", A.total >= 5, `got ${A.total}`);
check("A confab_rate >= 0.5", A.confab_rate >= 0.5, `rate=${A.confab_rate.toFixed(2)}`);
check("A verdict is reject", A.verdict === "reject", `verdict=${A.verdict}`);

const B = verifyReport(realCursorReport, ROOTS);
console.log("\n== B: Real Cursor install ==");
console.log(JSON.stringify(B, null, 2));
check("B total citations >= 3", B.total >= 3, `got ${B.total}`);
check("B confab_rate < 0.1", B.confab_rate < 0.1, `rate=${B.confab_rate.toFixed(2)}`);
check("B verdict is trust", B.verdict === "trust", `verdict=${B.verdict}`);

const C = verifyReport(mixedReport, ROOTS);
console.log("\n== C: Mixed real/fake ==");
console.log(JSON.stringify(C, null, 2));
check("C total citations >= 5", C.total >= 5, `got ${C.total}`);
check("C confab_rate in [0.1, 0.5)", C.confab_rate >= 0.1 && C.confab_rate < 0.5, `rate=${C.confab_rate.toFixed(2)}`);
check("C verdict is sanitize", C.verdict === "sanitize", `verdict=${C.verdict}`);

console.log("\n== Summary ==");
let pass = 0, fail = 0;
for (const r of checks) {
  console.log(`${r.pass ? "  OK  " : "FAIL  "} ${r.name}${r.note ? "  — " + r.note : ""}`);
  r.pass ? pass++ : fail++;
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
