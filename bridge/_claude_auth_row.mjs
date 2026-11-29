import { readFileSync, writeFileSync } from "node:fs";
const path = "C:\\Users\\armad\\.pi\\agent\\auth.json";
const auth = JSON.parse(readFileSync(path, "utf8"));
const goBefore = JSON.stringify(auth["opencode-go"] ?? null);
if (!auth.anthropic) {
  auth.anthropic = { type: "api_key", key: "desktop-session" };
}
writeFileSync(path, JSON.stringify(auth, null, 2) + "\n");
const after = JSON.parse(readFileSync(path, "utf8"));
console.log(JSON.stringify({
  goUntouched: goBefore === JSON.stringify(after["opencode-go"] ?? null),
  anthropicType: after.anthropic?.type,
  oat: String(after.anthropic?.key || after.anthropic?.access || "").includes("sk-ant-oat"),
}));
