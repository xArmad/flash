/**
 * More than one OpenCode Go key.
 *
 * Pi reads a single opencode-go key from ~/.pi/agent/auth.json. Pi 1.4.0
 * reads that file again on the next request when the file changes
 * (AuthStorage.readLatestData). A second chat writing its key would move
 * the cook already going. Each Go cook therefore gets a private copy, and
 * the shared file stays the one the panel last chose. OPENCODE_API_KEY does
 * not override a key that is already in the file (withEnvApiKey). The key
 * itself is never returned on /control and never written to a log.
 */
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, renameSync, linkSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { clearSecretCache, protectText, unprotectTextAsync } from "./claude-secret.mjs";
import { cooldownUntil, limitHit, limitNotice, limitResetAt, nextAccountAfterLimit, otherAccounts, pickAccount, tightest, usageLookupSignal } from "./routing.mjs";
import { writeJsonFile } from "./atomic-json.mjs";
import { accountDir } from "./account-ids.mjs";

// ?74: FLASH_GO_ROOT / FLASH_GO_AUTH exist for offline proofs only: an
// isolated slot copy can then run the whole DeepSeek route against a fake
// local provider (_proof_s74_slot_offline.mjs). Unset in the live slot.
const ROOT = process.env.FLASH_GO_ROOT || join(import.meta.dirname, "go-accounts");
const ACTIVE = join(ROOT, "active.json");
// ?74/§84: the routing file lives with the Claude accounts, and both are
// redirected by an offline proof. FLASH_CLAUDE_ROUTING redirects this one; a
// proof that only moved FLASH_CLAUDE_ACCOUNTS used to write the live file.
const ROUTING = process.env.FLASH_CLAUDE_ROUTING || join(import.meta.dirname, "claude-accounts", "routing.json");
const GO_AUTH = process.env.FLASH_GO_AUTH || join(homedir(), ".pi", "agent", "auth.json");
const GO_MODELS = join(dirname(GO_AUTH), "models.json");
const usageCache = new Map();

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

function routingMode(kind) {
  const parsed = readJson(ROUTING, {});
  const mode = parsed[kind];
  return mode === "order" || mode === "smart" || mode === "off" ? mode : "order";
}

export function setRoutingMode(kind, mode) {
  if (kind !== "claude" && kind !== "go") throw new Error("Unknown account kind.");
  if (mode !== "off" && mode !== "order" && mode !== "smart") throw new Error("Unknown routing mode.");
  const parsed = readJson(ROUTING, {});
  parsed[kind] = mode;
  mkdirSync(dirname(ROUTING), { recursive: true });
  writeJsonFile(ROUTING, parsed);
  return { claude: routingMode("claude"), go: routingMode("go") };
}

export function routingStatus() {
  return { claude: routingMode("claude"), go: routingMode("go") };
}

function publicGo(meta) {
  const usage = meta.usage || null;
  return {
    id: meta.id,
    label: meta.label,
    tail: meta.tail || "",
    rank: Number(meta.rank) || 100,
    enabled: meta.enabled !== false,
    selected: meta.id === readJson(ACTIVE, {}).id,
    // ?74d: same fields as a Claude row. signedOut = OpenCode refused the key
    // (401/403); exhaustedUntil = a limit cooldown (routing.mjs cooling).
    signedOut: meta.signedOut === true,
    exhaustedUntil: meta.exhaustedUntil || null,
    usage,
    used: tightest(usage),
  };
}

function validMeta(meta) {
  return Boolean(meta && typeof meta === "object" && typeof meta.id === "string" && meta.id
    && (meta.rank === undefined || Number.isFinite(Number(meta.rank))));
}

function listMeta() {
  if (!existsSync(ROOT)) return [];
  const rows = [];
  for (const id of readdirSync(ROOT)) {
    const metaPath = join(ROOT, id, "meta.json");
    if (!existsSync(metaPath)) continue;
    const meta = readJson(metaPath, null);
    if (validMeta(meta)) rows.push(meta);
  }
  return rows;
}

// ?74d: keys the owner forgot, by SHA-256 (never the key). The importer below
// re-adds the key it finds in Pi's auth.json when no account is saved, so
// forgetting the last account used to bring it back on the next poll.
const FORGOTTEN = join(ROOT, "forgotten.json");

function keyHash(key) {
  return createHash("sha256").update(String(key)).digest("hex");
}

function forgottenHashes() {
  const parsed = readJson(FORGOTTEN, {});
  return new Set(Array.isArray(parsed?.hashes) ? parsed.hashes.map(String) : []);
}

function setForgotten(key, forgotten) {
  const hashes = forgottenHashes();
  const hash = keyHash(key);
  if (forgotten === hashes.has(hash)) return;
  if (forgotten) hashes.add(hash);
  else hashes.delete(hash);
  mkdirSync(ROOT, { recursive: true });
  writeJsonFile(FORGOTTEN, { hashes: [...hashes] });
}

export function listGoAccounts() {
  ensureImported();
  return listMeta().map(publicGo).sort((a, b) => a.rank - b.rank || String(a.label).localeCompare(String(b.label)));
}

export function withProviderKey(auth, provider, key) {
  const next = auth && typeof auth === "object" ? { ...auth } : {};
  const current = next[provider] && typeof next[provider] === "object" ? next[provider] : {};
  next[provider] = { ...current, type: "api_key", key };
  return next;
}

export function writeGoKeyFile(path, key) {
  // Re-read, change only the Go key, and replace the file by rename. The
  // panel is the only writer now; the old engine-side file lock is gone.
  const release = lockAuth(path);
  try {
    const auth = JSON.parse(readFileSync(path, "utf8"));
    const next = withProviderKey(auth, "opencode-go", key);
    const tmp = `${path}.flash-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
    renameSync(tmp, path);
  } finally {
    release();
  }
}

function lockAuth() {
  // The panel owns the write; the process-wide rename below is atomic. No
  // engine-side lock file is needed.
  return () => {};
}

function writeAuthKey(key) {
  writeGoKeyFile(GO_AUTH, key);
}

/**
 * Copy the login the panel just chose into a folder only this cook reads.
 * A later chat can rewrite the shared file. This copy stays, so the cook
 * keeps its account. DeepSeek and the other entries are copied with it.
 * The model list is linked so the Claude website address stays the one
 * already configured.
 */
export function pinGoHome(dir, sourceAuth = GO_AUTH) {
  mkdirSync(dir, { recursive: true });
  const release = lockAuth(sourceAuth);
  let auth;
  try {
    auth = JSON.parse(readFileSync(sourceAuth, "utf8"));
  } finally {
    release();
  }
  writeJsonFile(join(dir, "auth.json"), auth);
  const modelsLink = join(dir, "models.json");
  if (existsSync(GO_MODELS) && !existsSync(modelsLink)) {
    try {
      linkSync(GO_MODELS, modelsLink);
    } catch {
      copyFileSync(GO_MODELS, modelsLink);
    }
  }
  return dir;
}

export function activeGoAccountId() {
  return String(readJson(ACTIVE, {}).id || "");
}

/**
 * The panel writes the chosen account into the shared login file. A cook
 * that is already running keeps the private copy it started with, so the
 * click would never reach the next order. A cook that has not started yet
 * pins whatever is current. A started cook with no recorded account also
 * restarts once an account is selected.
 */
export function goCookNeedsRepin(pinnedId, activeId, started) {
  if (started !== true) return false;
  const pinned = String(pinnedId || "");
  const active = String(activeId || "");
  if (!active) return false;
  if (!pinned) return true;
  return pinned !== active;
}

function ensureImported() {
  if (listMeta().length) return;
  try {
    const auth = JSON.parse(readFileSync(GO_AUTH, "utf8"));
    const key = String(auth?.["opencode-go"]?.key || "");
    if (key.length < 8) return;
    if (forgottenHashes().has(keyHash(key))) return;
    addGoAccount("OpenCode", key, { select: true, authPath: GO_AUTH, alreadyWritten: true });
  } catch {
    // no key yet
  }
}

export function addGoAccount(label, key, options = {}) {
  const next = String(key || "").trim();
  if (next.length < 8 || /[\r\n]/.test(next)) throw new Error("Paste the OpenCode Go key.");
  const name = String(label || "OpenCode").trim().slice(0, 60) || "OpenCode";
  const id = randomUUID().slice(0, 8);
  const folder = join(ROOT, id);
  const ranks = listMeta().map((meta) => Number(meta.rank) || 100);
  const meta = {
    id,
    label: name,
    tail: next.slice(-4),
    rank: ranks.length ? Math.max(...ranks) + 1 : 1,
    enabled: true,
    savedAt: new Date().toISOString(),
  };
  // ?74d: everything that can fail runs before anything is committed: the
  // key is protected, and (when selecting) Pi's login file takes the key,
  // first. A missing lock library used to leave a saved, selected account
  // that Pi was not using.
  const sealed = protectText(next);
  const select = options.select !== false;
  if (select && !options.alreadyWritten) writeAuthKey(next);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "key.bin"), sealed);
  writeJsonFile(join(folder, "meta.json"), meta);
  if (!options.alreadyWritten) setForgotten(next, false); // the owner added it again
  if (select) writeJsonFile(ACTIVE, { id });
  return publicGo(meta);
}

/**
 * ?74d: async ? the key unlock (~300 ms of PowerShell) no longer blocks the
 * slot during a mid-turn failover. The two writes after it stay together.
 */
export async function useGoAccount(id) {
  const meta = listMeta().find((row) => row.id === id);
  if (!meta) throw new Error("That OpenCode account is not on this machine.");
  const key = await unprotectTextAsync(readFileSync(join(accountDir(ROOT, id), "key.bin"), "utf8"));
  writeAuthKey(key);
  writeJsonFile(ACTIVE, { id });
  return { active: id };
}

export async function forgetGoAccount(id) {
  // ?74: accountDir refuses ".." and every other id that leaves ROOT (this
  // used to rmSync the folder of whatever id a /control POST named).
  const folder = accountDir(ROOT, id);
  try {
    setForgotten(await unprotectTextAsync(readFileSync(join(folder, "key.bin"), "utf8")), true);
  } catch { /* no readable key: nothing the importer could bring back from it */ }
  if (existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  usageCache.delete(id);
  clearSecretCache();
  if (readJson(ACTIVE, {}).id === id) writeJsonFile(ACTIVE, { id: "" });
  return { active: readJson(ACTIVE, {}).id || "" };
}

/** ?74d: atomic, and a change returning null writes nothing (as claude-accounts writeMeta). */
function updateMeta(id, change) {
  const folder = accountDir(ROOT, id);
  const metaPath = join(folder, "meta.json");
  const meta = readJson(metaPath, null);
  if (!validMeta(meta)) throw new Error("That OpenCode account is not on this machine.");
  const patch = change(meta);
  if (patch === null) return publicGo(meta);
  const next = { ...meta, ...patch };
  writeJsonFile(metaPath, next);
  return publicGo(next);
}

export function setGoEnabled(id, enabled) {
  return updateMeta(id, () => ({ enabled: Boolean(enabled) }));
}

export function moveGo(id, direction) {
  const delta = direction === "up" ? -1 : 1;
  updateMeta(id, (meta) => ({ rank: (Number(meta.rank) || 100) + delta }));
  return { id };
}

export function parseGoUsage(data) {
  const windows = data?.usage && typeof data.usage === "object" ? data.usage : data;
  const num = (block) => {
    if (block?.status === "rate-limited") return 100;
    const value = Number(block?.percent ?? block?.utilization);
    return Number.isFinite(value) ? Math.round(value) : null;
  };
  // ?69: the OpenCode `/v1/usage` block already carries `resetsAt` (seen in
  // _proof_routing.mjs fixtures). Pass it through so the Flash panel can
  // print "Resets at HH:MM" under each window bar.
  const when = (block) => {
    const raw = block?.resetsAt || block?.resets_at;
    if (!raw) return null;
    const ts = Date.parse(String(raw));
    return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
  };
  const usage = {
    rolling: num(windows?.rolling),
    week: num(windows?.weekly),
    month: num(windows?.monthly),
    rollingResetsAt: when(windows?.rolling),
    weekResetsAt: when(windows?.weekly),
    monthResetsAt: when(windows?.monthly),
  };
  return tightest(usage) === null ? null : usage;
}

export async function goUsage(key) {
  const response = await fetch("https://opencode.ai/zen/go/v1/usage", {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: usageLookupSignal(),
  });
  // ?74d: a refused key is not "no data": OpenCode answering 401/403 means
  // the key was revoked, and the row is marked signed out (routing skips it,
  // the same as a Claude login Claude refuses).
  if (response.status === 401 || response.status === 403) {
    const error = new Error(`OpenCode refused the key (${response.status})`);
    error.status = response.status;
    throw error;
  }
  if (!response.ok) return null;
  return parseGoUsage(await response.json());
}

export async function refreshGoUsage() {
  ensureImported();
  const rows = [];
  for (const meta of listMeta()) {
    const cached = usageCache.get(meta.id);
    if (cached && Date.now() - cached.at < 60_000) {
      rows.push(publicGo({ ...meta, usage: cached.usage }));
      continue;
    }
    const started = Date.now();
    let usage = meta.usage || null;
    try {
      const key = await unprotectTextAsync(readFileSync(join(ROOT, meta.id, "key.bin"), "utf8"));
      const fetched = await goUsage(key);
      const latest = usageCache.get(meta.id);
      if (latest && latest.at > started) {
        usage = latest.usage;
      } else {
        usage = fetched || usage;
        usageCache.set(meta.id, { at: Date.now(), usage });
        if (fetched || meta.signedOut) {
          updateMeta(meta.id, () => ({ ...(fetched ? { usage } : {}), signedOut: false }));
          meta.signedOut = false;
        }
      }
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        try { updateMeta(meta.id, () => ({ signedOut: true })); } catch { /* removed meanwhile */ }
        meta.signedOut = true;
      }
      // otherwise keep the last percentage
    }
    rows.push(publicGo({ ...meta, usage }));
  }
  return rows.sort((a, b) => a.rank - b.rank);
}

let goFlight = null;

export function refreshGoSoon() {
  if (goFlight) return goFlight;
  goFlight = new Promise((resolve) => {
    setImmediate(() => resolve(refreshGoUsage().catch(() => [])));
  }).finally(() => { goFlight = null; });
  return goFlight;
}

/**
 * ?74d: marks the account full with a cooldown beside its usage (as Claude's
 * markExhausted). The usage poll used to overwrite a plain 100 a minute
 * later and routing went straight back to the full account.
 */
export function noteGoLimit(id) {
  if (!id) return;
  const usage = { ...(usageCache.get(id)?.usage || {}), rolling: 100 };
  usageCache.set(id, { at: Date.now(), usage });
  try {
    updateMeta(id, (meta) => ({
      usage: { ...(meta.usage || {}), rolling: 100 },
      exhaustedUntil: cooldownUntil(meta.usage),
    }));
  } catch { /* already removed */ }
}

/**
 * `servedId` is the account the failed cook was pinned to (slot.pinnedGoId).
 * ?74d: the globally selected account used to be marked instead, so another
 * chat's switch made this failure land on a healthy account.
 */
export function noteActiveGoLimit(message, servedId = "") {
  if (!limitHit(0, message)) return false;
  const id = String(servedId || readJson(ACTIVE, {}).id || "");
  if (!id) return false;
  noteGoLimit(id);
  return true;
}

export async function switchGoAfterLimit() {
  const before = readJson(ACTIVE, {}).id || "";
  const mode = routingMode("go");
  if (mode === "off") return "";
  // ?78b: never onto an account that is cooling itself (pickAccount falls
  // back to every enabled row when all are full; a failover onto one of
  // those only repeats the failed request).
  const picked = nextAccountAfterLimit(listGoAccounts(), mode, before);
  if (!picked || picked.id === before) return "";
  await useGoAccount(picked.id);
  return picked.id;
}

/**
 * ?78b: the sentence for a Go limit with nowhere to move (routing.mjs
 * limitNotice, the same words the Claude transport uses). `servedId` is the
 * account the failed cook was pinned to.
 */
export function goLimitNotice(message, servedId = "") {
  const rows = listGoAccounts();
  const id = String(servedId || readJson(ACTIVE, {}).id || "");
  const row = rows.find((item) => item.id === id) || null;
  const counts = otherAccounts(rows, id);
  return limitNotice({
    provider: "opencode-go",
    label: row ? String(row.label || row.tail || row.id) : "",
    resetsAt: limitResetAt(message, null, row?.exhaustedUntil || row?.usage?.rollingResetsAt || ""),
    others: counts.others,
    othersWithRoom: counts.othersWithRoom,
    mode: routingMode("go"),
  });
}

