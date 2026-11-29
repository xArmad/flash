import { probeGet } from "./claude-desktop.mjs";

const paths = [
  "/api/organizations/{org}/models",
  "/api/bootstrap",
  "/api/account",
  "/api/organizations/{org}",
];

for (const path of paths) {
  const result = await probeGet(path);
  console.log(JSON.stringify(result));
}
