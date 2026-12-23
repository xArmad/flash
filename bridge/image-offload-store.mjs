/**
 * Persistence and the real uploader for image-offload.mjs.
 *
 * The cache maps an image's sha256 to the Anthropic file that holds it, so a
 * screenshot uploaded once is referenced by id on every later turn, across
 * host reloads. It is a small JSON file (ids and timestamps only, no image
 * bytes, no tokens).
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFile } from "./atomic-json.mjs";
import { FILE_TTL_SECONDS, FILES_BETA } from "./image-offload.mjs";

export const CACHE_PATH = process.env.FLASH_IMAGE_OFFLOAD_CACHE || join(import.meta.dirname, "image-offload-cache.json");
const MAX_ENTRIES = 20_000;
const FILES_URL = `${process.env.FLASH_ANTHROPIC_BASE || "https://api.anthropic.com"}/v1/files`;
const UPLOAD_TIMEOUT_MS = 60_000;

let loaded = null;
let dirty = false;

function load() {
  if (loaded) return loaded;
  loaded = new Map();
  try {
    if (existsSync(CACHE_PATH)) {
      const data = JSON.parse(readFileSync(CACHE_PATH, "utf8"));
      for (const [key, entry] of Object.entries(data?.entries || {})) {
        if (entry?.fileId && Number(entry.expiresAtMs) > Date.now()) loaded.set(key, entry);
      }
    }
  } catch {
    loaded = new Map();
  }
  return loaded;
}

/**
 * The uploaded files of one login. A file belongs to the login that uploaded
 * it: sent with another one it is "not found", and the refusal used to throw
 * away every other chat's uploads too. `owner` is "" for the subscription.
 */
export function offloadCacheFor(owner = "") {
  const own = (key) => (owner ? `${owner}:${key}` : key);
  return {
    get: (key) => load().get(own(key)),
    set(key, entry) {
      const map = load();
      map.set(own(key), { ...entry, at: Date.now() });
      while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
      dirty = true;
    },
    clear() {
      const map = load();
      for (const key of [...map.keys()]) {
        if (owner ? key.startsWith(`${owner}:`) : !key.includes(":")) map.delete(key);
      }
      dirty = true;
    },
    flush() {
      if (!dirty) return;
      dirty = false;
      try {
        writeJsonFile(CACHE_PATH, { version: 1, entries: Object.fromEntries(load()) });
      } catch {
        dirty = true;
      }
    },
  };
}

/** Uploader bound to one credential (an OAuth token or a Console key). */
export function makeUploader({ token, apiKey = false, signal = null, fetchImpl = fetch }) {
  return async function upload({ bytes, mediaType }) {
    const form = new FormData();
    const ext = String(mediaType || "image/png").split("/")[1] || "png";
    form.append("file", new Blob([bytes], { type: mediaType || "image/png" }), `image.${ext}`);
    form.append("expires_in_seconds", String(FILE_TTL_SECONDS));
    const headers = {
      "anthropic-version": "2023-06-01",
      "anthropic-beta": apiKey ? FILES_BETA : `oauth-2025-04-20,${FILES_BETA}`,
      ...(apiKey ? { "x-api-key": token } : { authorization: `Bearer ${token}` }),
    };
    const response = await fetchImpl(FILES_URL, { method: "POST", headers, body: form, signal: AbortSignal.any([AbortSignal.timeout(UPLOAD_TIMEOUT_MS), ...(signal ? [signal] : [])]) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.id) {
      throw new Error(`file upload ${response.status} ${String(data?.error?.message || "").slice(0, 120)}`);
    }
    const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : Date.now() + FILE_TTL_SECONDS * 1000;
    return { fileId: data.id, expiresAtMs };
  };
}
