import { probeAccountModels } from "./claude-desktop.mjs";

const result = await probeAccountModels();
console.log(JSON.stringify(result, null, 2));
