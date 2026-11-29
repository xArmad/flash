import { openCompletion } from "./claude-desktop.mjs";

const opened = await openCompletion({
  model: "claude-sonnet-5-5",
  output_config: { effort: "max" },
  max_tokens: 16,
  messages: [{ role: "user", content: "Reply with the single word pong." }],
}, "effort-shape");
const reader = opened.response.body.getReader();
await reader.cancel();
console.log("opened");
