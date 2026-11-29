import { readFileSync } from "node:fs";
const raw = readFileSync("C:/Users/armad/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/providers/data/opencode-go.json", "utf8");
const data = JSON.parse(raw);
for (const api of Object.keys(data)) {
  for (const key of Object.keys(data[api])) {
    if (!key.includes("deepseek-v4.1-flash") && !key.includes("v4-flash")) continue;
    const model = data[api][key];
    console.log(JSON.stringify({
      api,
      key,
      id: model.id,
      reasoning: model.reasoning,
      thinkingLevelMap: model.thinkingLevelMap,
      compat: model.compat,
    }, null, 2));
  }
}
