/**
 * @proof-kind offline
 * §132 2026-11-13 — the 4.5 models and effort.
 *
 * Opus 4.5 takes low, medium and high, alongside a thinking budget (Anthropic's
 * effort page). Flash dropped the level whenever thinking was on, which is
 * every chat, so low and high sent the same request. Haiku 4.5 publishes no
 * effort at all, so none may be sent.
 */
import assert from "node:assert/strict";
import { apiRequestBody } from "./claude-desktop.mjs";

const send = (model, effort, extra = {}) => apiRequestBody({
  model,
  max_tokens: 1024,
  messages: [{ role: "user", content: "hi" }],
  output_config: { effort },
  ...extra,
});

const opus = "claude-opus-4-5-20251101";
const haiku = "claude-haiku-4-5-20251001";
const adaptive = { thinking: { type: "adaptive" } };
const budget = { thinking: { type: "enabled", budget_tokens: 4096 } };

for (const level of ["low", "medium", "high"]) {
  for (const shape of [{}, adaptive, budget]) {
    assert.equal(send(opus, level, shape).output_config?.effort, level, `Opus 4.5 lost ${level} with ${JSON.stringify(shape)}`);
  }
}
assert.equal(send(opus, "xhigh").output_config?.effort, "high", "Opus 4.5 refuses xhigh, so it becomes high");

for (const shape of [{}, adaptive, budget]) {
  assert.equal(send(haiku, "high", shape).output_config, undefined, `Haiku 4.5 was sent an effort with ${JSON.stringify(shape)}`);
}

for (const model of [opus, haiku]) {
  assert.equal(send(model, "high", adaptive).thinking?.type, "enabled", `${model}: adaptive thinking must become a budget`);
  assert.equal(send(model, "high", budget).thinking?.budget_tokens, 4096, `${model}: the caller's own budget must survive`);
}

assert.equal(send("claude-sonnet-4-6", "xhigh").output_config?.effort, "high", "Sonnet 4.6 has no xhigh");
assert.equal(send("claude-opus-5-5", "xhigh").output_config?.effort, "xhigh", "Opus 5.5 must keep xhigh");

console.log("§132 effort on the 4.5 models: passed");
