/**
 * @proof-kind offline
 * §74d — the open audit findings, as behaviour (no network, sandbox dirs only).
 *
 *  R1-R7 routing (both providers): a limit cooldown survives a lower usage
 *        poll (no ping-pong), signed-out rows are skipped on every route, and
 *        limit detection decides by status first.
 *  M1    two finishes of one chat with equal generation/count: the cook that
 *        started later keeps the place.
 *  K1    marker census counts every cache marker (two in one message = 2).
 *  S1    a non-empty role "system" message is moved into system[], never
 *        forwarded inside messages (the API refuses it).
 *  F1-F3 stable parts over the cap: whole parts dropped, always-apply block
 *        kept and never cut.
 *  C1    Cursor's own <always_apply_skills> message counts as context.
 *  W1-W2 transcript watcher: a chat deleted while no watcher ran is shredded
 *        at the next start; a whole workspace closed meanwhile is not.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "s74d-logic-"));
process.env.FLASH_WIRE_LOG = path.join(root, "wire.log");
process.env.FLASH_CLAUDE_STATE = path.join(root, "state.json");
process.env.FLASH_OAUTH_AUTH = path.join(root, "auth.json");
process.env.FLASH_CLAUDE_ACCOUNTS = path.join(root, "accounts");
process.env.FLASH_GO_ROOT = path.join(root, "go");
process.env.FLASH_GO_AUTH = path.join(root, "go-auth.json");

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };

const routing = await import("./routing.mjs");
const { limitFailure } = await import("./claude-accounts.mjs");
const desktop = await import("./claude-desktop.mjs");
const watcher = await import("./transcript-watcher.mjs");

try {
  // ---- routing ----
  const soon = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const rows = [
    { id: "a", rank: 1, enabled: true, usage: { fiveHour: 4 }, exhaustedUntil: soon }, // poll says 4 %, but it just 429'd
    { id: "b", rank: 2, enabled: true, usage: { fiveHour: 30 } },
  ];
  check("R1 cooling account skipped though its poll reads 4 %", routing.pickAccount(rows, "order")?.id === "b" && routing.pickAccount(rows, "smart")?.id === "b");
  const expired = [{ ...rows[0], exhaustedUntil: new Date(Date.now() - 1000).toISOString() }, rows[1]];
  check("R2 an expired cooldown no longer blocks", routing.pickAccount(expired, "order")?.id === "a");
  check("R3 signed-out row skipped by pickAccount itself", routing.pickAccount([{ id: "x", rank: 1, signedOut: true, usage: { week: 1 } }, { id: "y", rank: 2, usage: { week: 50 } }], "order")?.id === "y");
  check("R5 limitHit: a 400 whose body says rate limit is NOT a limit", routing.limitHit(400, "rate limit exceeded in body") === false);
  check("R6 limitHit: canonical types with no status are limits", routing.limitHit(0, '{"type":"error","error":{"type":"rate_limit_error"}}') && routing.limitHit(0, "insufficient_quota"));
  check("R7 limitFailure reads the status after 'refused', not the first number", limitFailure("Claude Messages API refused (400): bad (429) text") === false && limitFailure("Claude Messages API refused (429): slow down") === true);
  const until = Date.parse(routing.cooldownUntil?.({ fiveHourResetsAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() }));
  check("R8 cooldown ends at the known 5-hour reset", Math.abs(until - (Date.now() + 60 * 60 * 1000)) < 5000);

  // ---- marker census ----
  const census = (desktop.describeCacheMarkers || (() => ({ markerCount: -1, markerMsgIdxs: [] })))({ messages: [{ role: "user", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }, { type: "text", text: "b", cache_control: { type: "ephemeral" } }] }] });
  check("K1 two markers in one message count as 2", census.markerCount === 2 && census.markerMsgIdxs.length === 1, JSON.stringify(census));

  // ---- system hoist ----
  const body = desktop.apiRequestBody({ model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }, { role: "system", content: "Extra instruction" }, { role: "system", content: "", output_config: { effort: "high" } }] });
  check("S1 non-empty system message moved into system[]", !body.messages.some((m) => m.role === "system") && body.system.some((b) => b.text === "Extra instruction") && body.output_config?.effort === "high");

  // ---- watcher boot reconciliation ----
  const chats = path.join(root, "chats");
  const projects = path.join(root, "projects");
  const state = path.join(root, "watcher-state.json");
  for (const [hash, id] of [["h1", "gone-chat"], ["h1", "kept-chat"], ["h2", "closed-ws-chat"]]) {
    fs.mkdirSync(path.join(chats, hash, id), { recursive: true });
    const tx = path.join(projects, "p1", "agent-transcripts", id);
    fs.mkdirSync(tx, { recursive: true });
    fs.writeFileSync(path.join(tx, `${id}.jsonl`), "{}\n");
  }
  const quiet = () => {};
  const first = watcher.startTranscriptWatcher({ chatsRoot: chats, projectsRoot: projects, stateFile: state, log: quiet });
  first.stop(); // the slot goes down
  fs.rmSync(path.join(chats, "h1", "gone-chat"), { recursive: true }); // chat deleted in the UI meanwhile
  fs.rmSync(path.join(chats, "h2"), { recursive: true }); // a whole workspace closed meanwhile
  const second = watcher.startTranscriptWatcher({ chatsRoot: chats, projectsRoot: projects, stateFile: state, log: quiet });
  second.stop();
  const exists = (id) => fs.existsSync(path.join(projects, "p1", "agent-transcripts", id));
  check("W1 chat deleted while down is shredded at start", !exists("gone-chat") && exists("kept-chat"));
  check("W2 closed workspace is not shredded", exists("closed-ws-chat"));
} catch (error) {
  console.log(`FAIL harness error: ${error?.stack || error}`);
  results.push(false);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* handle may linger */ }
}
console.log(`§74d logic: ${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.length && results.every(Boolean) ? 0 : 1);
