/**
 * @proof-kind offline
 * §87 2026-11-10 — Fable 5.2 and the other adaptive-always Claude families
 * reject the engine's legacy `thinking: { type: "enabled", budget_tokens }` with
 * "thinking.type.enabled is not supported for this model". The request body
 * must carry adaptive thinking (and no budget) before the §86 block_binding
 * pass. Families that still support legacy enabled thinking must not change.
 */
import assert from "node:assert/strict";
import { apiRequestBody, THINKING_SHAPE } from "./claude-desktop.mjs";

const message = { role: "user", content: "hi" };
const request = (model, thinking, extra = {}) => apiRequestBody({
  model,
  max_tokens: 64,
  messages: [message],
  ...(thinking ? { thinking } : {}),
  ...extra,
});

const enabled = request("claude-fable-5-2", { type: "enabled", budget_tokens: 32_000 });
assert.equal(enabled.thinking?.type, "adaptive", "Fable 5.2 enabled -> adaptive");
assert.equal("budget_tokens" in enabled.thinking, false, "adaptive drops budget_tokens");
assert.equal(enabled.thinking?.block_binding?.prefix_mismatch_behavior, "drop_block", "§86 binding still attached");

const disabled = request("claude-fable-5-2", { type: "disabled" });
assert.equal(disabled.thinking?.type, "adaptive", "disabled -> adaptive on adaptive-always");

const adaptiveWithBudget = request("claude-fable-5-2", { type: "adaptive", budget_tokens: 8_000 });
assert.equal(adaptiveWithBudget.thinking?.type, "adaptive", "adaptive stays adaptive");
assert.equal("budget_tokens" in adaptiveWithBudget.thinking, false, "adaptive budget is removed");

const legacy = request("claude-opus-4-5", { type: "enabled", budget_tokens: 32_000 });
assert.equal(legacy.thinking?.type, "enabled", "legacy family keeps enabled");
assert.equal(legacy.thinking?.budget_tokens, 32_000, "legacy family keeps its budget");

const effort = request("claude-fable-5-2", { type: "enabled", budget_tokens: 1 }, { output_config: { effort: "xhigh" } });
assert.equal(effort.thinking?.type, "adaptive", "effort request is normalized");
assert.equal(effort.output_config?.effort, "xhigh", "the selected effort survives");

// §88: the rewrite is never silent. It marks the body (a symbol key, not sent)
// with what it rewrote and whether an effort reaches the provider; a request
// that needed no rewrite carries no mark.
assert.deepEqual(enabled[THINKING_SHAPE], { from: "enabled+budget", effort: "" }, "a rewrite with no effort says so");
assert.deepEqual(effort[THINKING_SHAPE], { from: "enabled+budget", effort: "xhigh" });
assert.equal(JSON.stringify(enabled).includes("thinkingShape"), false, "the mark is not part of the request");
assert.equal(Object.keys(enabled).includes("thinkingShape"), false);
const native = request("claude-fable-5-2", { type: "adaptive" }, { output_config: { effort: "xhigh" } });
assert.equal(native[THINKING_SHAPE], undefined, "the shape a §88 worker sends needs no rewrite");
assert.equal(native.output_config?.effort, "xhigh");
assert.equal(legacy[THINKING_SHAPE], undefined, "a legacy family is not rewritten");

console.log("§87 thinking shape: 14/14");
