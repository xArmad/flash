/**
 * More than one OpenCode Go key.
 *
 * Each key lives in its own folder under bridge/go-accounts/<id>/ (key.bin,
 * protected with Windows DPAPI). The engine serves DeepSeek from one picker
 * row per key (go-model-rows.mjs writes them); nothing here reads or writes
 * Pi's ~/.pi/agent/auth.json any more: Flash has no Pi agent. A Pi key from
 * an old install is imported once (credentials.mjs legacyGoKey). The key
 * itself is never returned on /control and never written to a log.
 */
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { legacyGoKey } from "./credentials.mjs";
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
const usageCache = new Map();
// go-model-rows.mjs registers itself here: every add/forget/enable/rank change
// re-derives the engine's DeepSeek rows from the saved keys.
let onAccountsChanged = () => {};
export function setGoAccountsChangedHook(hook) { onAccountsChanged = typeof hook === "function" ? hook : () => {}; }
function changed() { try { onAccountsChanged(); } catch { /* the rows are re-derived on the next host start */ } }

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

// ?74d: keys the owner forgot, by SHA-256 (never the key). The one-time Pi
// importer below must not bring a forgotten key back.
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

export function activeGoAccountId() {
  return String(readJson(ACTIVE, {}).id || "");
}

/** One-time import of the key an old Pi-era install kept in ~/.pi/agent/auth.json. */
function ensureImported() {
  if (listMeta().length) return;
  const key = legacyGoKey();
  if (key.length < 8 || forgottenHashes().has(keyHash(key))) return;
  try { addGoAccount("OpenCode", key, { select: true, imported: true }); } catch { /* unreadable: the owner adds it in the panel */ }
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
  // ?74d: everything that can fail runs before anything is committed
  const sealed = protectText(next);
  const select = options.select !== false;
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "key.bin"), sealed);
  writeJsonFile(join(folder, "meta.json"), meta);
  if (!options.imported) setForgotten(next, false); // the owner added it again
  if (select) writeJsonFile(ACTIVE, { id });
  changed();
  return publicGo(meta);
}

/**
 * ?74d: async ? the key unlock (~300 ms of PowerShell) no longer blocks the
 * slot during a mid-turn failover. The two writes after it stay together.
 */
export async function useGoAccount(id) {
  const meta = listMeta().find((row) => row.id === id);
  if (!meta) throw new Error("That OpenCode account is not on this machine.");
  // the key must still unlock on this machine before it becomes the pick
  await unprotectTextAsync(readFileSync(join(accountDir(ROOT, id), "key.bin"), "utf8"));
  writeJsonFile(ACTIVE, { id });
  changed();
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
  changed();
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
  const row = updateMeta(id, () => ({ enabled: Boolean(enabled) }));
  changed();
  return row;
}

export function moveGo(id, direction) {
  const delta = direction === "up" ? -1 : 1;
  updateMeta(id, (meta) => ({ rank: (Number(meta.rank) || 100) + delta }));
  changed();
  return { id };
}

/** Every saved key, unlocked, in rank order: what the engine's rows are built from. */
export async function goKeysForRows() {
  const out = [];
  for (const meta of listMeta().sort((a, b) => (Number(a.rank) || 100) - (Number(b.rank) || 100))) {
    try {
      const key = await unprotectTextAsync(readFileSync(join(accountDir(ROOT, meta.id), "key.bin"), "utf8"));
      out.push({ id: meta.id, label: meta.label, rank: Number(meta.rank) || 100, enabled: meta.enabled !== false, signedOut: meta.signedOut === true, key });
    } catch { /* a key this machine cannot unlock is not a row */ }
  }
  return out;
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
  // ?78b: never onto an account that is cooling itself (a failover onto a
  // full row only repeats the failed request; pickAccount returns no row then).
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

