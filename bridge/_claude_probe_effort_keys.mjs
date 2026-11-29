import { tryCompletionExtra } from "./claude-desktop.mjs";

for (const effort of ["off", "medium", "high", "xhigh"]) {
  console.log(JSON.stringify({ effort, ...(await tryCompletionExtra({ effort })) }));
}
