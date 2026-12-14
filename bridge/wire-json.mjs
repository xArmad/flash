/**
 * Serialize a provider request body as JSON the API will parse.
 *
 * 2026-12-14: every truncator in the request path (stale-elide, body-fit,
 * tool-result caps, prompt trims) cuts strings by UTF-16 index. A cut that
 * lands between the two halves of an emoji leaves a lone surrogate, which
 * JSON.stringify writes as "\ud83d"; Anthropic refuses the whole body with
 * 400 "lone leading surrogate in hex escape". Because the cut is a pure
 * function of the history, every retry is byte-identical and the chat is
 * stuck for good. Replacing lone surrogates with U+FFFD here covers every
 * truncator, present and future, and stays deterministic (cache-stable).
 */
function wellFormed(key, value) {
  return typeof value === "string" && !value.isWellFormed() ? value.toWellFormed() : value;
}

export function stringifyWireBody(body) {
  return JSON.stringify(body, wellFormed);
}
