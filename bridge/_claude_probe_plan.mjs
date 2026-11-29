import { loadLiveDesktopSessionAsync } from "./claude-desktop.mjs";

const session = await loadLiveDesktopSessionAsync();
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
for (const item of data.memberships || []) {
  const org = item.organization || {};
  const filled = {};
  for (const [key, value] of Object.entries({ ...item, ...org })) {
    if (typeof value === "string" && value && value.length < 40 && /plan|tier|seat|billing|free|name|subscription/i.test(key)) {
      filled[key] = value;
    }
  }
  console.log(JSON.stringify(filled));
}
