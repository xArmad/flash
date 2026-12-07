// Native availability: ask Cursor's own server (with the owner's own token)
// whether /goal is in this account's command list. Read-only. No model calls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOST = "https://api2.cursor.sh";
const METHOD = "/aiserver.v1.DashboardService/GetGlobalCommands";
const SURFACES = [
  ["classic", "GLOBAL_COMMAND_SURFACE_CLASSIC"],
  ["glass", "GLOBAL_COMMAND_SURFACE_GLASS"],
  ["cli", "GLOBAL_COMMAND_SURFACE_CLI"],
];

/** Cursor's own login token: %APPDATA%\Cursor\auth.json. */
function cursorToken() {
  const file = path.join(process.env.APPDATA || "", "Cursor", "auth.json");
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const t = j?.accessToken;
    return typeof t === "string" && t.length > 20 ? t : "";
  } catch {
    return "";
  }
}

export async function nativeGoalAvailability({ fetchImpl = fetch, token = "" } = {}) {
  const jwt = String(token || cursorToken());
  if (!jwt) return { reachable: false, token: false, surfaces: {}, goal: false, why: "no Cursor login token found (sign in to Cursor)" };
  const surfaces = {};
  let reachable = false;
  let lastError = "";
  for (const [label, surface] of SURFACES) {
    try {
      const r = await fetchImpl(`${HOST}${METHOD}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${jwt}`, "user-agent": "cursor/3.33.23" },
        body: JSON.stringify({ surface }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status !== 200) { surfaces[label] = { ok: false, status: r.status, error: String(j?.message || j?.error || "").slice(0, 120) }; lastError = `HTTP ${r.status}`; continue; }
      reachable = true;
      const names = Array.isArray(j.commands) ? j.commands.map((c) => String(c.name)) : [];
      surfaces[label] = { ok: true, count: names.length, hasGoal: names.some((n) => /^goal$/i.test(n)), names: names.slice(0, 40) };
    } catch (e) {
      surfaces[label] = { ok: false, error: e?.cause?.code || e?.message || String(e) };
      lastError = e?.cause?.code || e?.message || String(e);
    }
  }
  const goal = Object.values(surfaces).some((s) => s.ok && s.hasGoal);
  return {
    reachable,
    token: true,
    goal,
    surfaces,
    why: goal
      ? "the server now offers /goal: the native command is available"
      : reachable
        ? "the server answered and still does not offer /goal on this account"
        : `the server could not be reached (${lastError || "unknown"})`,
  };
}

if (process.argv[1] && path.basename(process.argv[1]) === "goal-native.mjs") {
  const res = await nativeGoalAvailability();
  if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(res)}\n`);
  else {
    process.stdout.write(`${res.goal ? "yes" : "no"} — ${res.why}\n`);
    for (const [s, v] of Object.entries(res.surfaces)) {
      process.stdout.write(v.ok ? `  ${s}: ${v.count} command(s), goal=${v.hasGoal}\n` : `  ${s}: unreachable (${v.status || v.error})\n`);
    }
  }
  process.exitCode = res.goal ? 0 : 0;
}
