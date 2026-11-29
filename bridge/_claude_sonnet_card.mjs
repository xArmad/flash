import { readFileSync } from "node:fs";
const data = JSON.parse(readFileSync("C:\\Users\\armad\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\node_modules\\@earendil-works\\pi-ai\\dist\\providers\\data\\anthropic.json", "utf8"));
const models = data["anthropic-messages"];
const sonnet = Object.values(models).find((model) => model.id === "claude-sonnet-5-5");
console.log(JSON.stringify({
  id: sonnet.id,
  baseUrl: sonnet.baseUrl,
  contextWindow: sonnet.contextWindow,
  maxTokens: sonnet.maxTokens,
  thinkingLevelMap: sonnet.thinkingLevelMap,
  forceAdaptive: sonnet.compat?.forceAdaptiveThinking,
  midEffort: sonnet.compat?.supportsMidConvoEffort,
  reasoning: sonnet.reasoning,
}, null, 2));
