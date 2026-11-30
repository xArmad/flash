/**
 * Flash's own credential file: the Claude OAuth token the transport holds.
 *
 * `bridge/state/credentials.json`: missing means empty, writes are atomic.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonFile } from "./atomic-json.mjs";

export const CREDENTIALS_PATH = process.env.FLASH_OAUTH_AUTH
  || join(import.meta.dirname, "state", "credentials.json");

/** The credential document; `{}` when nothing has been stored yet. Never throws. */
export function readCredentials(path = CREDENTIALS_PATH) {
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    return doc && typeof doc === "object" ? doc : {};
  } catch {
    return {};
  }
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
