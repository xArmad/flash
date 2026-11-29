import { readFileSync } from "node:fs";
const path = "C:/Users/armad/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/providers/data/anthropic.json";
const data = JSON.parse(readFileSync(path, "utf8"));
const models = data["anthropic-messages"];
for (const model of Object.values(models)) {
  if (!String(model.id).startsWith("claude-")) continue;
  const levels = model.thinkingLevelMap
    ? Object.entries(model.thinkingLevelMap).filter(([, value]) => value).map(([key]) => key)
    : [];
  console.log([model.id, model.name, model.contextWindow, levels.join(",")].join("\t"));
}
