/**
 * Flash's own credential file: the Claude OAuth token the transport holds.
 *
 * It used to live in Pi's `~/.pi/agent/auth.json` (shared with the Pi agent,
 * which Flash no longer runs). On a machine that never had Pi, the first read
 * or read-modify-write threw ENOENT ("open c:\users\<you>\.pi\agent\auth.json")
 * and the panel failed. Flash now owns `bridge/state/credentials.json`: missing
 * means empty, writes are atomic, and an old Pi file is read once, only to
 * import what Flash had already put there.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeJsonFile } from "./atomic-json.mjs";

export const CREDENTIALS_PATH = process.env.FLASH_OAUTH_AUTH
  || join(import.meta.dirname, "state", "credentials.json");
const LEGACY_PI_AUTH = join(homedir(), ".pi", "agent", "auth.json");

function readFile(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** The credential document; `{}` when nothing has been stored yet. Never throws. */
export function readCredentials(path = CREDENTIALS_PATH) {
  const doc = readFile(path);
  if (doc && typeof doc === "object") return doc;
  // One-time import from Pi's file, only on the real path (a proof's sandbox never reads it).
  if (path === join(import.meta.dirname, "state", "credentials.json") && !process.env.FLASH_OAUTH_AUTH) {
    const legacy = readFile(LEGACY_PI_AUTH);
    if (legacy && typeof legacy === "object") {
      const imported = {};
      if (legacy.anthropic) imported.anthropic = legacy.anthropic;
      if (Object.keys(imported).length) {
        writeCredentials(imported, path);
        return imported;
      }
    }
  }
  return {};
}

/** Replace one provider's entry, keep the rest, write atomically. */
export function updateCredentials(provider, value, path = CREDENTIALS_PATH) {
  const doc = { ...readCredentials(path) };
  if (value === null || value === undefined) delete doc[provider];
  else doc[provider] = value;
  writeCredentials(doc, path);
  return doc;
}

export function writeCredentials(doc, path = CREDENTIALS_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonFile(path, doc);
}

/** Is an old Pi-era login file still on this machine (the doctor reports it). */
export function legacyPiFilePresent() {
  return existsSync(LEGACY_PI_AUTH);
}

/** The Pi key Flash used to read, for a one-time import into the OpenCode store. */
export function legacyGoKey() {
  if (process.env.FLASH_GO_AUTH || process.env.FLASH_GO_ROOT) return "";
  if (!existsSync(LEGACY_PI_AUTH)) return "";
  return String(readFile(LEGACY_PI_AUTH)?.["opencode-go"]?.key || "");
}
