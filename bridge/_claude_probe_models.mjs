import { probeConversation } from "./claude-desktop.mjs";

const models = [
  "claude-opus-4-8",
  "claude-opus-4-7",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
];

for (const model of models) {
  const result = await probeConversation(model);
  console.log(JSON.stringify(result));
}
