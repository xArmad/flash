/**
 * §32 proof — request_id capture on wire log rows.
 *
 * Anthropic returns `anthropic-request-id` (and `request-id`) on every
 * Messages API response. §31 marked this as Left; §32 wires it through so
 * a 429 / 5xx / support ticket can grep claude-wire.log by request id.
 *
 * Shape proof: the module source now accepts the 7th arg on noteWire,
 * reads either header, propagates it through openApiCompletion's return
 * (as `requestId`), and includes it on the message_stop wire row.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, "claude-desktop.mjs"), "utf8");

let pass = 0;
let fail = 0;
function check(label, cond) {
  cond ? pass++ : fail++;
  process.stdout.write(`${cond ? "pass" : "FAIL"}  ${label}\n`);
}

// §74d: noteWire takes named fields; the rows themselves are checked by
// _proof_s74d_wire_row.mjs (behaviour). These source checks follow the shape.
check(
  "noteWire takes a requestId field",
  /export function noteWire\(\{[^}]*\brequestId\b[^}]*\} = \{\}\)/.test(src),
);
check(
  "noteWire writes row.requestId only when truthy",
  /if \(requestId\) row\.requestId = String\(requestId\);/.test(src),
);
check(
  "openApiCompletion captures request_id from both header spellings",
  /response\.headers\?\.get\?\.\("anthropic-request-id"\)\s*\|\|\s*response\.headers\?\.get\?\.\("request-id"\)/.test(src),
);
// §84: the old check pinned two exact call shapes and broke when the refused
// row gained markerInfo for the API-key route (a "shape" proof failing on a
// rewording that kept the property). The property is: every noteWire call in
// openApiCompletion carries requestId. Read that, not the punctuation.
const openStart = src.indexOf("export async function openApiCompletion(");
const openEnd = src.indexOf("\n}\n", openStart);
const openBody = openStart >= 0 && openEnd > openStart ? src.slice(openStart, openEnd) : "";
const wireCalls = (openBody.match(/noteWire\(\{[\s\S]*?\}\)/g) || [])
  // A retry-start row (status 0) has no response yet, so it has no id to carry.
  .filter((call) => /status: response\.status/.test(call));
check(
  "openApiCompletion threads requestId into every noteWire call (success + refused; signature extended by §41/§46)",
  openBody.length > 1000
    && wireCalls.length >= 2
    && wireCalls.every((call) => /\brequestId\b/.test(call)),
);
check(
  "retry wire rows also carry the request id",
  /noteWire\(\{ model, effort, status: response\.status, transport: "api-retry", requestId: response\.headers\?\.get\?\.\("anthropic-request-id"\)/.test(src),
);
check(
  "refused-error message includes [req ...] when known",
  /\$\{requestId \? ` \[req \$\{requestId\}\]`/.test(src),
);
check(
  "openApiCompletion returns requestId on the opened object (so streaming row has it)",
  /return \{[\s\S]*?requestId,[\s\S]*?remember\(\)/.test(src),
);
check(
  "the message_stop wire-log line forwards turnRequestId",
  // Current code uses optional chaining and separates declaration from assignment:
  //   let turnRequestId = "";          (line ~1759)
  //   turnRequestId = String(opened?.requestId || "");  (line ~1800)
  // Both the let-init and the opened?.requestId assignment must be present.
  /let turnRequestId = "";/.test(src)
    && /turnRequestId = String\(opened\??\.requestId \|\| ""\);/.test(src)
    // §153: the message_stop call is multi-line now (session/duration shape).
    && /noteWire\(\{[\s\S]*?requestId: turnRequestId[\s\S]*?\}\)/.test(src),
);

process.stdout.write(`\n${pass} pass, ${fail} fail\n`);
process.exit(fail === 0 ? 0 : 1);
