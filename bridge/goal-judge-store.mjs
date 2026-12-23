/**
 * Per-chat judge overrides, stored beside the global judge config.
 *
 * The judge for a chat is one setting with the exact same schema and the exact
 * same interpretation as the global one: a chat override, or the global judge
 * when the chat has none. Only the lookup differs. All the lookups and writes
 * go through this module (goal-judge.mjs, goal-hook.mjs), so both sides agree
 * on which file belongs to which conversation.
 *
 * Files live in `<state>/goal-judge-chats/<goalStem(chat)>.json`; each record
 * carries `conversationId`, `judge`, `model`, `effort` and `at`. The same
 * conversation-id folding goal.mjs uses keeps `"ABC"` and `"abc"` on one file
 * and keeps unsafe ids off the path.
 */
import fs from "node:fs";
import path from "node:path";
import { goalStem } from "./goal.mjs";
import judges from "./flash-switch/judge.js";

/** The folder of chat-level judge files beside the global config. */
export function chatJudgeDir(baseDir) {
  return path.join(baseDir, "goal-judge-chats");
}

/** The file one chat's override lives in. */
export function chatJudgeFile(conversationId, { baseDir } = {}) {
  const id = String(conversationId || "");
  if (!id) throw new Error("a chat judge needs a conversation id");
  if (!baseDir) throw new Error("a chat judge needs the state folder");
  return path.join(chatJudgeDir(baseDir), `${goalStem(id)}.json`);
}

const defaultRead = (file) => fs.readFileSync(file, "utf8");

/** State folder holding the global judge file and the chat override folder. */
function defaultStateDir(baseDir) {
  return baseDir || path.dirname(judges.configFile());
}

/**
 * One chat's override, or null when none/not usable. Same normalisation as the
 * global file (`normalizeConfig`), so an invalid file never half-answers.
 */
export function readChatJudge(conversationId, { baseDir, readFile = defaultRead } = {}) {
  if (!conversationId) return null;
  let raw = null;
  const file = chatJudgeFile(conversationId, { baseDir: defaultStateDir(baseDir) });
  try { raw = JSON.parse(readFile(file)); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // A copied file still names its own chat; it must not judge another one.
  if (typeof raw.conversationId === "string" && raw.conversationId
    && goalStem(raw.conversationId) !== goalStem(conversationId)) return null;
  const cfg = judges.normalizeConfig(raw);
  if (!cfg) return null;
  return { ...cfg, at: typeof raw.at === "string" ? raw.at : "" };
}

/** The judge that actually judges `conversationId`: its override, else the global one. */
export function resolveJudgeConfig(conversationId, { baseDir, readFile = defaultRead } = {}) {
  const chat = readChatJudge(conversationId, { baseDir, readFile });
  if (chat) {
    const { at, ...cfg } = chat;
    return cfg;
  }
  if (baseDir) {
    return judges.readConfigFile(path.join(baseDir, "goal-judge.json"), { readFile }) || judges.defaultConfig();
  }
  return judges.readConfig({ readFile });
}

/** Every chat with a valid override, sorted by chat id. */
export function listChatJudges({ baseDir, readFile = defaultRead } = {}) {
  const dir = chatJudgeDir(defaultStateDir(baseDir));
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")); } catch { return []; }
  const rows = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(readFile(path.join(dir, name)));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const cfg = judges.normalizeConfig(raw);
      if (!cfg) continue;
      const chat = typeof raw.conversationId === "string" && raw.conversationId
        ? raw.conversationId
        : name.replace(/\.json$/i, "");
      rows.push({ chat, ...cfg, at: typeof raw.at === "string" ? raw.at : "" });
    } catch { /* an unreadable file is not a judge */ }
  }
  return rows.sort((a, b) => a.chat.localeCompare(b.chat));
}

/** Remove one chat's override; reports whether there was one, and throws when it cannot be deleted. */
export function removeChatJudge(conversationId, { baseDir } = {}) {
  const file = chatJudgeFile(conversationId, { baseDir: defaultStateDir(baseDir) });
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return { file, existed };
}
