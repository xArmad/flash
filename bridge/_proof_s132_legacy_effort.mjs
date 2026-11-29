/**
 * @proof-kind offline
 * §132 2026-11-13 — legacy Claude 4.5 rows must not send xhigh.
 *
 * Owner report: Opus 4.5 / Haiku 4.5 rows can still answer 400
 * "This model does not support effort level 'xhigh'. Supported levels:
 * high, low, max, medium." The §117 legacy branch only removed
 * output_config when the request carried a thinking block, so a body
 * without `thinking` kept the row's unsupported xhigh. FAMILY_FACTS owns
 * the supported effort, and the single facts-driven clamp in apiRequestBody
 * must cover both request shapes while leaving 4.6 and 5-series unchanged.
 */
import assert from "node:assert/strict";
import { apiRequestBody } from "./claude-desktop.mjs";

const base = (model, extra = {}) => apiRequestBody({
  model,
  max_tokens: 1024,
  messages: [{ role: "user", content: "hi" }],
  output_config: { effort: "xhigh" },
  ...extra,
});

for (const model of ["claude-opus-4-5-20251101", "claude-haiku-4-5-20251001"]) {
  const plain = base(model);
  assert.equal(plain.output_config?.effort, "high", `${model}: no-thinking request must clamp xhigh to high`);

  const adaptive = base(model, { thinking: { type: "adaptive" } });
  assert.equal(adaptive.thinking?.type, "enabled", `${model}: adaptive thinking must become legacy enabled`);
  assert.equal(adaptive.output_config, undefined, `${model}: legacy thinking request must omit effort`);

  const enabled = base(model, { thinking: { type: "enabled", budget_tokens: 4096 } });
  assert.equal(enabled.thinking?.budget_tokens, 4096, `${model}: caller's legacy budget must survive`);
  assert.equal(enabled.output_config, undefined, `${model}: enabled thinking request must omit effort`);
}

const sonnet46 = base("claude-sonnet-4-6");
assert.equal(sonnet46.output_config?.effort, "high", "Sonnet 4.6 must keep its existing high clamp");

const opus55 = base("claude-opus-5-5");
assert.equal(opus55.output_config?.effort, "xhigh", "Opus 5.5 must keep xhigh");

console.log("§132 legacy effort: 8/8");
