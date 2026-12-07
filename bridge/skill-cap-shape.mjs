/**
 * Where Cursor cuts a skill or rule description.
 *
 * Owner, 2026-11-05: the 1536-character cap is a limit to remove, and a later
 * Cursor update must not quietly bring it back.
 *
 * Cursor has shipped this truncation in two spellings so far:
 *
 *   3.13.10   function _t(e){return e.slice(0,1536)}
 *   3.30.8    function Nv(e){return(0,Re.Ti)(e,1536)}
 *
 * A future minifier pass is free to rename `Nv`, `Re`, `Ti` or the argument
 * again, so the helper is found by its SHAPE — a one-argument function whose
 * body is exactly a truncation of that argument to one literal — and never by
 * a copied literal signature. This module is the one place that shape lives
 * (the patcher and the watcher both import it), so the old "two copies of the
 * regex" drift cannot come back.
 *
 * Whitespace is always spelled `\\s*`, never `\\s+`: `\\s+` next to `\\s*`
 * lets the engine backtrack to a shorter match, which made an earlier version
 * of this pattern miss the very helper it was written for. The proof
 * (_proof_cursor_update_resilience.mjs) covers each spelling.
 */

export const CAPS = Object.freeze([1536, 9e15]);

const V = "[A-Za-z_$][\\w$]*";
const B = "\\s*"; // whitespace, backtrackable on purpose
const HEAD = "function" + B + "(?<name>" + V + ")" + B + "\\(" + B + "(?<arg>" + V + ")" + B + "\\)" + B + "\\{" + B + "return" + B;
const TAIL = B + ";?" + B + "\\}";
// `return(0,NS.FN)(arg, LIT)` — the 3.30.8 form.
export const CALL_FORM =
  HEAD + "\\(" + B + "0" + B + "," + B + "(?:" + V + B + "\\." + B + ")*" + V + B + "\\)" + B +
  "\\(" + B + "\\k<arg>" + B + "," + B + "(?<lit1>1536|9e15)" + B + "\\)" + TAIL;
// `return arg.slice(0, LIT)` / `return arg.substring(0, LIT)` — the 3.13.10 form.
export const SLICE_FORM =
  HEAD + "\\k<arg>" + B + "\\." + B + "(?:slice|substring)" + B + "\\(" + B + "0" + B + "," + B + "(?<lit2>1536|9e15)" + B + "\\)" + TAIL;

export const CAP_SHAPE_SOURCE = `(?:${CALL_FORM}|${SLICE_FORM})`;

/** Every cap helper in `text`: `{ text, cap, name, arg }`, in file order. */
export function findCaps(text) {
  const re = new RegExp(CAP_SHAPE_SOURCE, "g");
  const out = [];
  for (const m of String(text).matchAll(re)) {
    const literal = m.groups.lit1 ?? m.groups.lit2;
    out.push({ text: m[0], cap: Number(literal), name: m.groups.name, arg: m.groups.arg });
  }
  return out;
}

/** `unpatched` (one helper, 1536), `patched` (one helper, 9e15), `mixed` (several), `unknown` (none). */
export function capState(text) {
  const found = findCaps(text);
  if (found.length > 1) return { state: "mixed", found };
  if (found.length === 0) return { state: "unknown", found };
  return { state: found[0].cap === 1536 ? "unpatched" : "patched", found };
}

/** The helper's text with its literal swapped (both literals are four characters). */
export function swapped(helper, to) {
  const from = helper.cap === 1536 ? "1536" : "9e15";
  const target = to === 1536 ? "1536" : "9e15";
  return helper.text.replace(from, target);
}
