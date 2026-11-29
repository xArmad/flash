import { loadDesktopSessionAsync } from "./claude-desktop.mjs";

const session = await loadDesktopSessionAsync(true);
const response = await fetch("https://claude.ai/api/account", {
  headers: {
    Cookie: session.cookie,
    Origin: "https://claude.ai",
    Referer: "https://claude.ai/new",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/3.6556.2 Chrome/140.0.7339.249 Electron/44.9.3 Safari/537.36",
    Accept: "application/json",
  },
});
const data = await response.json();

function keysOf(node, path, depth) {
  if (!node || typeof node !== "object" || depth > 3) return;
  const keys = Object.keys(node);
  console.log(path + " " + keys.join(","));
  for (const key of keys) {
    if (/membership|organization|account|user|plan|profile/i.test(key)) {
      keysOf(node[key], `${path}.${key}`, depth + 1);
    }
  }
}
const first = data.memberships?.[0] || {};
console.log("membership0 " + Object.keys(first).join(","));
if (first.organization) console.log("org " + Object.keys(first.organization).join(","));
console.log("display " + JSON.stringify({ name: data.display_name || data.full_name || "", memberships: (data.memberships || []).length }));
const auth = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync("C:\\Users\\armad\\.pi\\agent\\auth.json", "utf8")));
console.log("auth-providers " + Object.keys(auth).join(","));
for (const [name, value] of Object.entries(auth)) {
  if (value && typeof value === "object") console.log("auth." + name + " " + Object.keys(value).join(","));
}
