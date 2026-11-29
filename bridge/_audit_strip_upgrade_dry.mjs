// s74d audit (read-only): what would the strip upgrade remove from the REAL
// workbench bundle? Prints line counts and sizes; writes nothing.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { removeIifeLines } from "./cursor-patch-lib.mjs";
const { _internals } = await import("./patch-chat-usage-strip.mjs");
const ctx = await import("./patch-context-usage.mjs");

const target = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "Cursor", "resources", "app", "out", "vs", "workbench", "workbench.desktop.main.js");
const src = fs.readFileSync(target, "utf8");
const stripLines = src.split("\n").filter((l) => _internals.ANY_STRIP_MARKER_RE.test(l));
const ctxLines = src.split("\n").filter((l) => new RegExp(ctx.ANY_MARKER_RE.source).test(l));
const base = removeIifeLines(src, _internals.ANY_STRIP_MARKER_RE);
console.log(JSON.stringify({
  size: src.length,
  stripLines: stripLines.map((l) => ({ startsWithMarker: _internals.ANY_STRIP_MARKER_RE.test(l.slice(0, 40)) && l.startsWith(";/*flash-usage-strip"), length: l.length, marker: l.slice(0, 40) })),
  contextLines: ctxLines.map((l) => ({ length: l.length, marker: l.slice(0, 30) })),
  removedChars: src.length - base.length,
  baseKeepsContext: new RegExp(ctx.ANY_MARKER_RE.source).test(base),
  baseKeepsAnchor: base.includes(_internals.ANCHOR_CLASS),
  oldBodyEqualsCurrent: stripLines.length === 1 && stripLines[0].endsWith(_internals.IIFE_BODY),
}, null, 2));
