/**
 * Compare Cursor-stored tool calls for a native chat and a Flash chat.
 *
 * Owner (2026-10-23): the check has to be what Cursor recorded in the chat
 * bubbles (UI ground truth), not a proof script that talks to the proxy and
 * skips Cursor. Native baseline is the pre-proxy Grok chat
 * 3d692101-3e9d-4ba5-a69d-7d42457788be. Flash baseline is Gymrat
 * d0c24651-0dd5-43b1-8da2-9bae1133dccb. --since filters Flash only, so a
 * later run can ignore bubbles from before a proxy fix.
 *
 * The 138GB state.vscdb is opened mode=ro and never copied. immutable=1 was
 * rejected: it ignores the WAL, so bubbles Cursor has not checkpointed
 * disappear. Loading each bubble blob into Node was rejected: a full-blob
 * pass took minutes. SQLite json_extract returns toolFormerData plus the
 * nonempty top-level keys, which measured under a second on a warm cache.
 *
 * toolCallBinary is agent.v1.ToolCall. protobufjs Type.decode drops unknown
 * fields, so this file walks the wire and names fields from the proto.
 * ShellArgs field 23 (a UUID on the native chat, absent from the checked-in
 * proto) stays visible as field_23. int32 and int64 are sign-extended;
 * unsigned varints turned ShellFailure.exit_code -1 into 2^64-1. This is
 * the ToolCall Cursor stored, not the ExecServerMessage envelope.
 *
 * The nonempty-key subquery must be json_each(cursorDiskKV.value). A bare
 * json_each(value) binds json_each's own value column and returns null.
 * additionalData and params are counted only when the object is present.
 * "absent" used to count as the field being set, so additionalData looked
 * like 100% on both sides.
 */
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROTO = path.resolve(TOOL_DIR, "../../../cursor-byok/protocols/cursor/agent_v1.proto");
const GOOGLE = path.join(TOOL_DIR, "proto");

const DEFAULT_NATIVE = "3d692101-3e9d-4ba5-a69d-7d42457788be";
const DEFAULT_FLASH = "d0c24651-0dd5-43b1-8da2-9bae1133dccb";
const KINDS = ["shell", "edit", "read", "grep", "glob", "ls", "todo"];

const KIND_BY_FIELD = new Map([
  [1, "shell"],
  [4, "glob"],
  [5, "grep"],
  [8, "read"],
  [9, "todo"],
  [10, "todo"],
  [12, "edit"],
  [13, "ls"],
]);

const KIND_BY_NAME = new Map([
  ["run_terminal_command_v2", "shell"],
  ["shell", "shell"],
  ["bash", "shell"],
  ["edit_file_v2", "edit"],
  ["edit", "edit"],
  ["read_file_v2", "read"],
  ["read", "read"],
  ["ripgrep_raw_search", "grep"],
  ["grep", "grep"],
  ["glob_file_search", "glob"],
  ["glob", "glob"],
  ["list_dir", "ls"],
  ["list_dir_v2", "ls"],
  ["ls", "ls"],
  ["todo_write", "todo"],
  ["update_todos", "todo"],
  ["read_todos", "todo"],
]);

const fieldsByIdCache = new Map();

function usage() {
  return `Usage: node bubble-diff.mjs [--native <composerId>] [--flash <composerId>] [--tool shell|edit|read|grep|glob|ls|todo|all] [--since <iso>] [--limit N]

Defaults: native ${DEFAULT_NATIVE}
          flash  ${DEFAULT_FLASH}
          tool   all

--since keeps Flash bubbles with createdAt at or after that instant. Native is the baseline and is not filtered.
--limit keeps the N most recent calls of each tool on each side.`;
}

function parseArgs(argv) {
  const opts = {
    native: DEFAULT_NATIVE,
    flash: DEFAULT_FLASH,
    tool: "all",
    since: null,
    limit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--help" || flag === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (!flag.startsWith("--") || next == null) {
      throw new Error(`Unexpected argument ${flag}\n${usage()}`);
    }
    i++;
    if (flag === "--native") opts.native = next;
    else if (flag === "--flash") opts.flash = next;
    else if (flag === "--tool") opts.tool = next;
    else if (flag === "--since") opts.since = next;
    else if (flag === "--limit") opts.limit = next;
    else throw new Error(`Unknown flag ${flag}\n${usage()}`);
  }
  if (opts.tool !== "all" && !KINDS.includes(opts.tool)) {
    throw new Error(`--tool must be all or one of ${KINDS.join(", ")}`);
  }
  if (opts.limit != null) {
    const n = Number(opts.limit);
    if (!Number.isInteger(n) || n < 1) throw new Error("--limit must be a positive integer");
    opts.limit = n;
  }
  if (opts.since != null) {
    const ms = Date.parse(opts.since);
    if (Number.isNaN(ms)) throw new Error(`--since is not a time: ${opts.since}`);
    opts.sinceMs = ms;
  }
  return opts;
}

function loadSchema() {
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => {
    if (target.startsWith("google/protobuf/")) return path.join(GOOGLE, target);
    return path.resolve(path.dirname(PROTO), target);
  };
  root.loadSync(PROTO, { keepCase: true });
  root.resolveAll();
  const toolCall = root.lookupType("agent.v1.ToolCall");
  const shellArgs = root.lookupType("agent.v1.ShellArgs");
  if (!shellArgs.fields.close_stdin) {
    throw new Error("agent_v1.proto loaded without keepCase (close_stdin missing)");
  }
  return toolCall;
}

function fieldsById(type) {
  let map = fieldsByIdCache.get(type);
  if (map) return map;
  map = new Map();
  for (const field of type.fieldsArray) map.set(field.id, field);
  fieldsByIdCache.set(type, map);
  return map;
}

function readVarint(buf, i) {
  let n = 0n;
  let shift = 0n;
  while (i < buf.length) {
    const b = buf[i++];
    n |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [n, i];
    shift += 7n;
    if (shift > 70n) throw new Error("varint too long");
  }
  throw new Error("truncated varint");
}

function zigzag(n) {
  return (n >> 1n) ^ -(n & 1n);
}

function asNumber(n) {
  if (typeof n === "bigint") {
    if (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(n);
    return n.toString();
  }
  return n;
}

function signed(n, bits) {
  const width = 1n << BigInt(bits);
  const wrapped = BigInt.asUintN(bits, n);
  const sign = width >> 1n;
  return wrapped >= sign ? wrapped - width : wrapped;
}

function asText(buf) {
  if (buf.length === 0) return "";
  for (const b of buf) {
    if (b === 9 || b === 10 || b === 13) continue;
    if (b < 32 || b > 126) return null;
  }
  return buf.toString("utf8");
}

function isMessage(field) {
  return Boolean(field.resolvedType && field.resolvedType.fields);
}

function isEnum(field) {
  return Boolean(field.resolvedType && field.resolvedType.valuesById && !field.resolvedType.fields);
}

function isPackable(field) {
  if (!field || !field.repeated || field.map) return false;
  if (isMessage(field)) return false;
  return field.type !== "string" && field.type !== "bytes";
}

class FieldStat {
  constructor() {
    this.present = 0;
    this.values = new Map();
    this.overflow = 0;
    this.lenCount = 0;
    this.lenSum = 0;
    this.lenMin = Infinity;
    this.lenMax = 0;
    this.lengths = [];
    this.example = null;
    this.kind = "message";
  }

  add(value, kind) {
    this.kind = kind;
    if (kind === "string") {
      this.lenCount++;
      this.lenSum += value.length;
      this.lenMin = Math.min(this.lenMin, value.length);
      this.lenMax = Math.max(this.lenMax, value.length);
      if (this.lengths.length < 400) this.lengths.push(value.length);
      if (this.example == null) this.example = value.slice(0, 80);
      if (value.length <= 40) this.#count(value);
      return;
    }
    if (kind === "bytes") {
      this.lenCount++;
      this.lenSum += value;
      this.lenMin = Math.min(this.lenMin, value);
      this.lenMax = Math.max(this.lenMax, value);
      if (this.lengths.length < 400) this.lengths.push(value);
      return;
    }
    this.#count(value);
  }

  #count(value) {
    const key = String(value);
    if (this.values.has(key)) this.values.set(key, this.values.get(key) + 1);
    else if (this.values.size < 8) this.values.set(key, 1);
    else this.overflow++;
  }

  mode() {
    let best = null;
    let n = -1;
    for (const [key, count] of this.values) {
      if (count > n) {
        best = key;
        n = count;
      }
    }
    return best == null ? null : { value: best, count: n };
  }
}

function note(stats, seen, path, value, kind) {
  const fields = stats instanceof Map ? stats : stats.fields;
  if (seen.has(path)) {
    const stat = fields.get(path);
    if (stat && (kind === "string" || kind === "bytes" || kind === "bool" || kind === "number")) {
      stat.add(value, kind);
    }
    return;
  }
  seen.add(path);
  let stat = fields.get(path);
  if (!stat) {
    stat = new FieldStat();
    fields.set(path, stat);
  }
  stat.present++;
  if (kind !== "message") stat.add(value, kind);
}

function skip(buf, i, wire) {
  if (wire === 0) return readVarint(buf, i)[1];
  if (wire === 1) return i + 8;
  if (wire === 5) return i + 4;
  if (wire === 2) {
    const [len, next] = readVarint(buf, i);
    return next + Number(len);
  }
  throw new Error(`wire type ${wire}`);
}

function readScalar(buf, i, wire, field) {
  const type = field ? field.type : "uint64";
  if (field && isEnum(field)) {
    const [n, next] = readVarint(buf, i);
    const name = field.resolvedType.valuesById[Number(n)];
    return [{ value: name ?? asNumber(n), kind: "number" }, next];
  }
  if (wire === 0) {
    const [n, next] = readVarint(buf, i);
    if (type === "bool") return [{ value: n !== 0n, kind: "bool" }, next];
    if (type === "sint32" || type === "sint64") return [{ value: asNumber(zigzag(n)), kind: "number" }, next];
    if (type === "int32") return [{ value: asNumber(signed(n, 32)), kind: "number" }, next];
    if (type === "int64") return [{ value: asNumber(signed(n, 64)), kind: "number" }, next];
    return [{ value: asNumber(n), kind: "number" }, next];
  }
  if (wire === 5) {
    const value = type === "float" ? buf.readFloatLE(i) : buf.readInt32LE(i);
    return [{ value, kind: "number" }, i + 4];
  }
  if (wire === 1) {
    const value = type === "double" ? buf.readDoubleLE(i) : asNumber(buf.readBigUInt64LE(i));
    return [{ value, kind: "number" }, i + 8];
  }
  if (wire === 2) {
    const [len, next] = readVarint(buf, i);
    const slice = buf.subarray(next, next + Number(len));
    if (type === "string" || !field) {
      const text = slice.toString("utf8");
      return [{ value: text, kind: "string" }, next + Number(len)];
    }
    return [{ value: slice.length, kind: "bytes" }, next + Number(len)];
  }
  throw new Error(`cannot read ${type} wire ${wire}`);
}

function readPacked(buf, field) {
  const out = [];
  let i = 0;
  const numeric = field.type !== "float" && field.type !== "double" && field.type !== "fixed32"
    && field.type !== "fixed64" && field.type !== "sfixed32" && field.type !== "sfixed64";
  while (i < buf.length) {
    if (numeric || isEnum(field) || field.type === "bool" || field.type === "sint32" || field.type === "sint64"
      || field.type === "int32" || field.type === "int64" || field.type === "uint32" || field.type === "uint64") {
      const wire = (field.type === "fixed32" || field.type === "sfixed32" || field.type === "float") ? 5
        : (field.type === "fixed64" || field.type === "sfixed64" || field.type === "double") ? 1 : 0;
      const [scalar, next] = readScalar(buf, i, wire, field);
      out.push(scalar);
      i = next;
    } else {
      break;
    }
  }
  return out;
}

function parseMapEntry(buf, field) {
  let key;
  let value;
  let valueBytes = null;
  let i = 0;
  while (i < buf.length) {
    const [tag, next] = readVarint(buf, i);
    i = next;
    const id = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (id === 1) {
      const [scalar, after] = readScalar(buf, i, wire, { type: field.keyType || "string" });
      key = scalar.value;
      i = after;
    } else if (id === 2) {
      if (isMessage(field) && wire === 2) {
        const [len, after] = readVarint(buf, i);
        valueBytes = buf.subarray(after, after + Number(len));
        i = after + Number(len);
      } else {
        const valueField = { type: field.type, resolvedType: field.resolvedType };
        const [scalar, after] = readScalar(buf, i, wire, valueField);
        value = scalar;
        i = after;
      }
    } else {
      i = skip(buf, i, wire);
    }
  }
  return { key, value, valueBytes };
}

function parseMessage(type, buf, prefix, stats, seen, depth, clock) {
  if (depth > 8) return;
  const byId = fieldsById(type);
  let i = 0;
  while (i < buf.length) {
    const [tag, next] = readVarint(buf, i);
    i = next;
    const id = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (id === 0) break;
    const field = byId.get(id);
    const name = field ? field.name : `field_${id}`;
    const path = prefix ? `${prefix}.${name}` : name;
    if (clock && prefix === "" && id === 59 && wire === 0) {
      const [n, after] = readVarint(buf, i);
      clock.start = asNumber(n);
      i = after;
      note(stats, seen, path, clock.start, "number");
      continue;
    }
    if (clock && prefix === "" && id === 60 && wire === 0) {
      const [n, after] = readVarint(buf, i);
      clock.end = asNumber(n);
      i = after;
      note(stats, seen, path, clock.end, "number");
      continue;
    }
    if (wire === 2) {
      const [len, after] = readVarint(buf, i);
      const slice = buf.subarray(after, after + Number(len));
      i = after + Number(len);
      if (slice.length !== Number(len)) throw new Error(`truncated ${path}`);
      if (!field) {
        const text = asText(slice);
        if (text != null) note(stats, seen, path, text, "string");
        else note(stats, seen, path, slice.length, "bytes");
        continue;
      }
        if (field.map) {
        note(stats, seen, path, null, "message");
        const entry = parseMapEntry(slice, field);
        if (entry.valueBytes && isMessage(field)) parseMessage(field.resolvedType, entry.valueBytes, `${path}.value`, stats, seen, depth + 1, null);
        else if (entry.value) note(stats, seen, `${path}.value`, entry.value.value, entry.value.kind);
        continue;
      }
      if (isPackable(field)) {
        for (const scalar of readPacked(slice, field)) note(stats, seen, path, scalar.value, scalar.kind);
        continue;
      }
      if (isMessage(field)) {
        note(stats, seen, path, null, "message");
        parseMessage(field.resolvedType, slice, path, stats, seen, depth + 1, null);
        continue;
      }
      if (field.type === "string") note(stats, seen, path, slice.toString("utf8"), "string");
      else note(stats, seen, path, slice.length, "bytes");
      continue;
    }
    if (!field) {
      if (wire === 0) {
        const [n, after] = readVarint(buf, i);
        i = after;
        note(stats, seen, path, asNumber(n), "number");
      } else {
        i = skip(buf, i, wire);
        note(stats, seen, path, null, "message");
      }
      continue;
    }
    const [scalar, after] = readScalar(buf, i, wire, field);
    i = after;
    note(stats, seen, path, scalar.value, scalar.kind);
  }
}

function kindFromBinary(buf) {
  let i = 0;
  while (i < buf.length) {
    const [tag, next] = readVarint(buf, i);
    const id = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (KIND_BY_FIELD.has(id)) return KIND_BY_FIELD.get(id);
    i = skip(buf, next, wire);
  }
  return null;
}

function walkJson(value, path, stats, seen, depth) {
  if (depth > 6 || value == null) return;
  if (Array.isArray(value)) {
    note(stats, seen, path, value.length, "number");
    if (value.length > 0 && value[0] && typeof value[0] === "object") {
      for (const item of value) walkJson(item, path, stats, seen, depth + 1);
    } else if (value.length > 0 && (typeof value[0] === "string" || typeof value[0] === "number" || typeof value[0] === "boolean")) {
      const first = value[0];
      const kind = typeof first === "string" ? "string" : typeof first === "boolean" ? "bool" : "number";
      note(stats, seen, `${path}[]`, first, kind);
    }
    return;
  }
  if (typeof value === "object") {
    note(stats, seen, path, null, "message");
    for (const [key, child] of Object.entries(value)) {
      walkJson(child, path ? `${path}.${key}` : key, stats, seen, depth + 1);
    }
    return;
  }
  const kind = typeof value === "string" ? "string" : typeof value === "boolean" ? "bool" : "number";
  note(stats, seen, path, value, kind);
}

function idShape(id) {
  if (typeof id !== "string" || id.length === 0) return "(empty)";
  if (id.includes("\n")) return "newline-pair";
  if (id.startsWith("call_")) return "call_underscore";
  if (id.startsWith("call-")) return "call-dash";
  return "other";
}

function createdMs(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number") return value > 1e12 ? value : value * 1000;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function openDb() {
  const dbPath = path.join(process.env.APPDATA, "Cursor", "User", "globalStorage", "state.vscdb");
  const uri = `file:${dbPath.replaceAll("\\", "/")}?mode=ro`;
  const db = new DatabaseSync(uri, { readOnly: true });
  db.exec("PRAGMA query_only = ON");
  return { db, dbPath };
}

const BUBBLE_SQL = `
  SELECT
    json_extract(value, '$.createdAt') AS createdAt,
    json_extract(value, '$.toolFormerData') AS tfd,
    (
      SELECT group_concat(j.key, char(31))
      FROM json_each(cursorDiskKV.value) AS j
      WHERE j.type != 'null'
        AND NOT (j.type = 'array' AND json_array_length(j.value) = 0)
        AND NOT (j.type = 'text' AND length(j.value) = 0)
        AND NOT (j.type = 'object' AND j.value = '{}')
    ) AS bubbleKeys
  FROM cursorDiskKV
  WHERE key >= ? AND key < ?
`;

function loadBubbles(db, composerId) {
  return db.prepare(BUBBLE_SQL).all(`bubbleId:${composerId}:`, `bubbleId:${composerId};`);
}

function emptySide() {
  return {
    calls: 0,
    errors: 0,
    missingBinary: 0,
    fields: new Map(),
    siblings: new Map(),
    bubbleKeys: new Map(),
    durations: [],
    other: new Map(),
  };
}

function classifyRow(row) {
  if (!row.tfd) return { kind: null, name: "(no tool)", tfd: null, binary: null, error: false };
  let tfd;
  try {
    tfd = JSON.parse(row.tfd);
  } catch {
    return { kind: null, name: "(invalid json)", tfd: null, binary: null, error: true };
  }
  const name = typeof tfd.name === "string" && tfd.name ? tfd.name : "(unnamed)";
  let binary = null;
  let binaryKind = null;
  let error = false;
  if (typeof tfd.toolCallBinary === "string" && tfd.toolCallBinary.length > 0) {
    try {
      binary = Buffer.from(tfd.toolCallBinary, "base64");
      binaryKind = kindFromBinary(binary);
    } catch {
      error = true;
    }
  }
  return { kind: binaryKind || KIND_BY_NAME.get(name) || null, name, tfd, binary, error };
}

function absorbCall(side, row, info, toolCallType) {
  if (info.error && !info.binary) side.errors++;
  side.calls++;
  if (row.bubbleKeys) {
    for (const key of String(row.bubbleKeys).split("\u001f")) {
      if (!key) continue;
      side.bubbleKeys.set(key, (side.bubbleKeys.get(key) || 0) + 1);
    }
  }
  const seen = new Set();
  const sibSeen = new Set();
  if (!info.binary) side.missingBinary++;
  else {
    const clock = { start: null, end: null };
    try {
      parseMessage(toolCallType, info.binary, "", side, seen, 0, clock);
      if (typeof clock.start === "number" && typeof clock.end === "number" && clock.end >= clock.start) {
        side.durations.push(clock.end - clock.start);
      }
    } catch {
      side.errors++;
    }
  }
  const tfd = info.tfd;
  if (!tfd) return;
  note(side.siblings, sibSeen, "status", tfd.status ?? "(missing)", tfd.status == null ? "string" : "string");
  note(side.siblings, sibSeen, "tool", tfd.tool ?? "(missing)", "number");
  note(side.siblings, sibSeen, "toolIndex", tfd.toolIndex ?? "(missing)", "number");
  note(side.siblings, sibSeen, "toolCallId.shape", idShape(tfd.toolCallId), "string");
  note(side.siblings, sibSeen, "modelCallId", tfd.modelCallId ? "set" : "empty", "string");
  note(side.siblings, sibSeen, "rawArgs", tfd.rawArgs ? "set" : "empty", "string");
  if (typeof tfd.params === "string" && tfd.params.length > 0 && tfd.params.length < 500_000) {
    try {
      walkJson(JSON.parse(tfd.params), "params", side.siblings, sibSeen, 0);
    } catch {
      note(side.siblings, sibSeen, "params", "(invalid json)", "string");
    }
  } else if (typeof tfd.params === "string" && tfd.params.length >= 500_000) {
    note(side.siblings, sibSeen, "params", "unparsed", "string");
  }
  if (tfd.additionalData && typeof tfd.additionalData === "object") {
    walkJson(tfd.additionalData, "additionalData", side.siblings, sibSeen, 0);
  }
}

function prepare(rows, opts, flash) {
  const buckets = new Map(KINDS.map((kind) => [kind, []]));
  const other = new Map();
  let errors = 0;
  for (const row of rows) {
    if (flash && opts.sinceMs != null) {
      const ms = createdMs(row.createdAt);
      if (ms == null || ms < opts.sinceMs) continue;
    }
    const info = classifyRow(row);
    if (info.error) errors++;
    if (!info.kind || !buckets.has(info.kind)) {
      other.set(info.name, (other.get(info.name) || 0) + 1);
      continue;
    }
    buckets.get(info.kind).push({ row, info });
  }
  if (opts.limit != null) {
    for (const [kind, calls] of buckets) {
      calls.sort((a, b) => (createdMs(b.row.createdAt) || 0) - (createdMs(a.row.createdAt) || 0));
      buckets.set(kind, calls.slice(0, opts.limit));
    }
  }
  return { buckets, other, errors };
}

function buildSide(prepared, kind, toolCallType) {
  const side = emptySide();
  for (const { row, info } of prepared.buckets.get(kind)) absorbCall(side, row, info, toolCallType);
  return side;
}

function pct(count, total) {
  if (!total) return "  —";
  if (!count) return "  0%";
  const raw = (100 * count) / total;
  if (raw < 1) return " <1%";
  return `${Math.round(raw)}%`.padStart(4);
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function typical(stat) {
  if (!stat || stat.present === 0) return "";
  if (stat.kind === "message") return "(message)";
  if (stat.kind === "string" || stat.kind === "bytes") {
    const med = median(stat.lengths);
    const example = stat.example == null ? "" : ` e.g. ${JSON.stringify(stat.example)}`;
    const len = stat.lenCount
      ? `len ${stat.lenMin === stat.lenMax ? stat.lenMin : `${stat.lenMin}-${stat.lenMax}`} med ${med}`
      : "len ?";
    const mode = stat.mode();
    // Strings longer than 40 chars are not entered in the value map, so a
    // repeated short string (an empty cwd, one short command) must not be
    // labeled the mode when most values were long.
    const dist = mode && stat.kind === "string" && mode.count * 2 >= stat.present && (stat.overflow === 0 || mode.count > stat.overflow)
      ? ` mode ${JSON.stringify(mode.value)}×${mode.count}`
      : "";
    return `${len}${dist}${example}`;
  }
  const parts = [...stat.values.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([value, count]) => `${value}×${count}`);
  if (stat.overflow) parts.push(`other×${stat.overflow}`);
  return parts.join(", ");
}

function scalarMode(stat, path) {
  if (!stat || stat.present === 0) return null;
  if (stat.kind === "bool") return stat.mode();
  if (stat.overflow > 0) return null;
  if (stat.kind === "number") {
    if (/(^|\.)(started_at_ms|completed_at_ms|execution_time|local_execution_time_ms|pid|shell_id|startedAtMs)$/.test(path)) {
      return null;
    }
    if (stat.values.size > 6) return null;
    return stat.mode();
  }
  if (stat.kind === "string") {
    if (stat.values.size === 0 || stat.values.size > 6) return null;
    const mode = stat.mode();
    if (!mode || mode.value.length > 24) return null;
    return mode;
  }
  return null;
}

function compareMaps(native, flash, nativeTotal, flashTotal) {
  const paths = new Set([...native.keys(), ...flash.keys()]);
  const onlyNative = [];
  const onlyFlash = [];
  const mismatch = [];
  for (const path of paths) {
    const left = native.get(path);
    const right = flash.get(path);
    const ln = left ? left.present : 0;
    const rn = right ? right.present : 0;
    if (ln > 0 && rn === 0) onlyNative.push([path, left]);
    else if (rn > 0 && ln === 0) onlyFlash.push([path, right]);
    else if (ln > 0 && rn > 0) {
      const a = scalarMode(left, path);
      const b = scalarMode(right, path);
      if (a && b && a.value !== b.value) mismatch.push([path, a, b, left, right]);
    }
  }
  onlyNative.sort((a, b) => b[1].present - a[1].present || a[0].localeCompare(b[0]));
  onlyFlash.sort((a, b) => b[1].present - a[1].present || a[0].localeCompare(b[0]));
  mismatch.sort((a, b) => a[0].localeCompare(b[0]));
  return { onlyNative, onlyFlash, mismatch, nativeTotal, flashTotal };
}

function printDiff(title, diff) {
  console.log(`\nDIFF ${title}`);
  if (diff.nativeTotal === 0 || diff.flashTotal === 0) {
    const which = diff.nativeTotal === 0 ? "native" : "flash";
    console.log(`  ${which} has no calls, so every field the other side sets is one-sided. See the frequency table.`);
    return;
  }
  const line = (path, stat, total, side) => {
    const mode = scalarMode(stat, path);
    const shown = mode ? ` = ${mode.value}` : stat.kind === "string" && stat.example ? ` e.g. ${JSON.stringify(stat.example)}` : "";
    console.log(`  ${side} ${pct(stat.present, total)} ${stat.present}/${total}  ${path}${shown}`);
  };
  if (diff.onlyNative.length === 0) console.log("  only native: (none)");
  else {
    console.log("  only native:");
    for (const [path, stat] of diff.onlyNative) line(path, stat, diff.nativeTotal, "native");
  }
  if (diff.onlyFlash.length === 0) console.log("  only flash: (none)");
  else {
    console.log("  only flash:");
    for (const [path, stat] of diff.onlyFlash) line(path, stat, diff.flashTotal, "flash ");
  }
  if (diff.mismatch.length === 0) console.log("  value mismatch: (none)");
  else {
    console.log("  value mismatch (both sides set the field; most common value differs):");
    for (const [path, a, b] of diff.mismatch) {
      console.log(`    ${path}  native ${a.value}×${a.count}  flash ${b.value}×${b.count}`);
    }
  }
}

function printTable(native, flash) {
  const score = (path) => Math.max(native.fields.get(path)?.present || 0, flash.fields.get(path)?.present || 0);
  const paths = [...new Set([...native.fields.keys(), ...flash.fields.keys()])].sort(
    (a, b) => score(b) - score(a) || a.localeCompare(b),
  );
  console.log("\nfield presence (toolCallBinary, % of calls that put the field on the wire)");
  console.log("  field  native  flash  native typical  |  flash typical");
  for (const path of paths) {
    const left = native.fields.get(path);
    const right = flash.fields.get(path);
    console.log(
      `  ${path}  ${pct(left?.present || 0, native.calls)}  ${pct(right?.present || 0, flash.calls)}  ${typical(left)}  |  ${typical(right)}`,
    );
  }
}

function printSiblings(native, flash) {
  console.log("\ntoolFormerData siblings (params, additionalData, status, ids)");
  const diff = compareMaps(native.siblings, flash.siblings, native.calls, flash.calls);
  printDiff("siblings", diff);
  const paths = [...new Set([...native.siblings.keys(), ...flash.siblings.keys()])].sort();
  for (const path of paths) {
    const left = native.siblings.get(path);
    const right = flash.siblings.get(path);
    console.log(
      `  ${path}  ${pct(left?.present || 0, native.calls)}  ${pct(right?.present || 0, flash.calls)}  ${typical(left)}  |  ${typical(right)}`,
    );
  }
}

function printBubbleKeys(native, flash) {
  console.log("\nbubble keys that are nonempty");
  if (native.calls === 0 || flash.calls === 0) {
    console.log("  skipped (one side has no calls of this tool; the shared scaffolding would all look one-sided)");
    return;
  }
  const keys = new Set([...native.bubbleKeys.keys(), ...flash.bubbleKeys.keys()]);
  const onlyNative = [];
  const onlyFlash = [];
  let shared = 0;
  for (const key of keys) {
    const ln = native.bubbleKeys.get(key) || 0;
    const rn = flash.bubbleKeys.get(key) || 0;
    if (ln > 0 && rn === 0) onlyNative.push([key, ln]);
    else if (rn > 0 && ln === 0) onlyFlash.push([key, rn]);
    else if (ln > 0 && rn > 0) shared++;
  }
  onlyNative.sort((a, b) => b[1] - a[1]);
  onlyFlash.sort((a, b) => b[1] - a[1]);
  console.log(`  shared nonempty keys: ${shared}`);
  if (onlyNative.length === 0) console.log("  only native: (none)");
  else for (const [key, count] of onlyNative) console.log(`  only native ${pct(count, native.calls)} ${count}/${native.calls}  ${key}`);
  if (onlyFlash.length === 0) console.log("  only flash: (none)");
  else for (const [key, count] of onlyFlash) console.log(`  only flash  ${pct(count, flash.calls)} ${count}/${flash.calls}  ${key}`);
}

function printDurations(native, flash) {
  const left = median(native.durations);
  const right = median(flash.durations);
  console.log(
    `\ntiming  proto completed_at_ms - started_at_ms median  native ${left == null ? "—" : `${left}ms`} (n=${native.durations.length})  flash ${right == null ? "—" : `${right}ms`} (n=${flash.durations.length})`,
  );
}

function main() {
  const started = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  const toolCallType = loadSchema();
  const { db, dbPath } = openDb();
  const nativeRows = loadBubbles(db, opts.native);
  const flashRows = loadBubbles(db, opts.flash);
  db.close();
  const kinds = opts.tool === "all" ? KINDS : [opts.tool];
  console.log("bubble-diff  Cursor-stored ToolCall (not the RunSSE ExecServerMessage)");
  console.log(`db ${dbPath}`);
  console.log(`native ${opts.native}  bubbles ${nativeRows.length}`);
  console.log(`flash  ${opts.flash}  bubbles ${flashRows.length}${opts.since ? `  since ${opts.since}` : ""}`);
  if (opts.limit) console.log(`limit ${opts.limit} most recent calls per tool per side`);

  const nativePrepared = prepare(nativeRows, opts, false);
  const flashPrepared = prepare(flashRows, opts, true);
  console.log(`classify errors native ${nativePrepared.errors} flash ${flashPrepared.errors}`);
  for (const kind of kinds) {
    const native = buildSide(nativePrepared, kind, toolCallType);
    const flash = buildSide(flashPrepared, kind, toolCallType);
    console.log(`\n======== ${kind}  native ${native.calls}  flash ${flash.calls}  decode errors native ${native.errors} flash ${flash.errors}  missing binary native ${native.missingBinary} flash ${flash.missingBinary} ========`);
    if (native.calls === 0 && flash.calls === 0) {
      console.log("  no stored calls");
      continue;
    }
    printDiff("proto fields", compareMaps(native.fields, flash.fields, native.calls, flash.calls));
    printTable(native, flash);
    printSiblings(native, flash);
    printBubbleKeys(native, flash);
    printDurations(native, flash);
  }
  console.log("\nother tool names (not shell/edit/read/grep/glob/ls/todo)");
  const names = new Set([...nativePrepared.other.keys(), ...flashPrepared.other.keys()]);
  const ranked = [...names].filter((name) => name !== "(no tool)").sort((a, b) => {
    const score = (name) => (nativePrepared.other.get(name) || 0) + (flashPrepared.other.get(name) || 0);
    return score(b) - score(a) || a.localeCompare(b);
  });
  if (ranked.length === 0) console.log("  (none)");
  for (const name of ranked) {
    console.log(`  ${name}  native ${nativePrepared.other.get(name) || 0}  flash ${flashPrepared.other.get(name) || 0}`);
  }
  console.log(`\ndone in ${Date.now() - started}ms`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : error);
  process.exit(1);
}
