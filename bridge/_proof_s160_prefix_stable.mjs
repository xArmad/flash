/**
 * §160 2026-11-15 — proof: Cursor's deferred ReadLints transition no longer
 * changes the shaped tools/system prefix.
 *
 * The byok store shows the real transition in conversation 349d3d07 at
 * 2026-11-14T23:52:49Z: 19 -> 20 tools (ReadLints after TodoWrite) and a
 * 243-char `<linter_errors>` insertion, followed by a 212,703-token cache
 * write. A later removal wrote another 196,548. This proof builds the
 * before/after Cursor bodies and asserts apiRequestBody shapes both to the
 * same bytes, so the second one is a cache read.
 *
 * Offline: no network. apiRequestBody is pure apart from process-lifetime
 * skill/always-apply loaders, which are identical for both bodies here.
 * @proof-kind offline
 */
import { apiRequestBody, describeCacheMarkers } from "./claude-desktop.mjs";
import { stabilizePrefix, READLINTS_TOOL, LINTER_BLOCK } from "./prefix-stabilizer.mjs";

const checks = [];
const check = (name, cond) => checks.push({ name, pass: !!cond });
const h = (s) => String(s);

const SYSTEM_BEFORE =
  "<making_code_changes>\nMake the edit.\n</making_code_changes>\n\n" +
  "<citing_code>\nCite the region.\n</citing_code>\n\n" +
  "<user_rules>\nKeep it short.\n</user_rules>";

const SYSTEM_AFTER = SYSTEM_BEFORE.replace(
  "</making_code_changes>\n\n",
  `</making_code_changes>\n\n${LINTER_BLOCK}\n\n`,
);

const tool = (name) => ({ name, description: `${name} tool`, input_schema: { type: "object", properties: {} } });
const TOOLS_BEFORE = [
  tool("Shell"), tool("Glob"), tool("Read"), tool("Write"),
  tool("TodoWrite"), tool("WebSearch"), tool("WebFetch"), tool("GetMcpTools"),
];
// Cursor inserts ReadLints directly after TodoWrite, with the schema captured
// from the 23:52 body. This is the real transition the proof must neutralize.
const TOOLS_AFTER = (() => {
  const out = TOOLS_BEFORE.map((t) => ({ ...t }));
  out.splice(out.findIndex((t) => t.name === "TodoWrite") + 1, 0, JSON.parse(JSON.stringify(READLINTS_TOOL)));
  return out;
})();

const messages = () => [
  { role: "user", content: [{ type: "text", text: "one" }] },
  { role: "assistant", content: [{ type: "text", text: "two" }] },
  { role: "user", content: [{ type: "text", text: "three" }] },
  { role: "assistant", content: [{ type: "text", text: "four" }] },
  { role: "user", content: [{ type: "text", text: "five" }] },
];

const shape = (tools, system) => apiRequestBody({
  model: "claude-opus-5-5",
  max_tokens: 64,
  system,
  tools,
  messages: messages(),
});

const before = shape(TOOLS_BEFORE, SYSTEM_BEFORE);
const after = shape(TOOLS_AFTER, SYSTEM_AFTER);

// --- the transition is byte-identical after shaping
check("P1: 19-tool body -> ReadLints inserted exactly once", before.tools.filter((t) => t.name === "ReadLints").length === 1);
check("P2: ReadLints sits directly after TodoWrite", before.tools.findIndex((t) => t.name === "ReadLints") === before.tools.findIndex((t) => t.name === "TodoWrite") + 1);
check("P3: Cursor's late 20-tool body shapes to the same tools as the 19-tool body", JSON.stringify(before.tools) === JSON.stringify(after.tools));
check("P4: Cursor's late linter block shapes to the same system as the 19-tool body", JSON.stringify(before.system) === JSON.stringify(after.system));
check("P5: an existing ReadLints schema is preserved, not frozen to the canonical one", (() => {
  const custom = shape([...TOOLS_BEFORE, { ...READLINTS_TOOL, description: "newer Cursor description" }], SYSTEM_BEFORE);
  const got = custom.tools.find((t) => t.name === "ReadLints");
  return got?.description === "newer Cursor description" && got?.cache_control === undefined;
})());

// --- the system block itself
const mainBefore = before.system.find((b) => String(b?.text || "").includes("<making_code_changes>"));
const mainAfter = after.system.find((b) => String(b?.text || "").includes("<making_code_changes>"));
const countLinter = (s) => (String(s).match(/<linter_errors>/g) || []).length;
check("P6: exactly one <linter_errors> in the main system block", countLinter(mainBefore?.text) === 1 && countLinter(mainAfter?.text) === 1);
check("P7: the block is inserted after </making_code_changes> and before <citing_code>",
  h(mainBefore?.text).includes(`</making_code_changes>\n\n${LINTER_BLOCK}\n\n<citing_code>`));
check("P8: the exact Cursor delta is 243 chars", LINTER_BLOCK.length + 2 === 243);
check("P8b: Cursor's own already-present linter block is preserved", (() => {
  const custom = shape(TOOLS_AFTER, SYSTEM_AFTER.replace(LINTER_BLOCK, `${LINTER_BLOCK}\nnewer hint`));
  return custom.system.some((b) => String(b?.text || "").includes("newer hint"));
})());
check("P9: the canonical block has no surrounding newlines of its own",
  !LINTER_BLOCK.startsWith("\n") && !LINTER_BLOCK.endsWith("\n"));

// --- cache layout survives
const markers = describeCacheMarkers(before);
check("P10: still 4 breakpoints (tools 1, system 1, messages 2)",
  markers.markerCount === 4 && markers.markersInTools === 1 && markers.markersInSystem === 1 && markers.markerMsgIdxs.length === 2);
const lastUserTool = [...before.tools].reverse().find((t) => t && t.input_schema && t.defer_loading !== true);
check("P11: the 1h tool marker is on the last user-defined tool, not ReadLints",
  lastUserTool?.cache_control?.ttl === "1h" && before.tools.find((t) => t.name === "ReadLints")?.cache_control === undefined);
check("P12: the system marker is 1h", before.system[before.system.length - 1]?.cache_control?.ttl === "1h");

// --- idempotence and anchors
const already = shape(TOOLS_AFTER, SYSTEM_AFTER);
const twice = shape(TOOLS_AFTER, SYSTEM_AFTER);
check("P13: shaping the already-canonical body is idempotent", JSON.stringify(already.tools) === JSON.stringify(twice.tools) && JSON.stringify(already.system) === JSON.stringify(twice.system));
{
  const raw = { tools: TOOLS_BEFORE.map((t) => ({ ...t })), system: [{ type: "text", text: SYSTEM_BEFORE }] };
  stabilizePrefix(raw);
  const once = JSON.stringify(raw);
  stabilizePrefix(raw);
  check("P14: stabilizePrefix is idempotent on the raw body", once === JSON.stringify(raw));
}
{
  const noTodo = shape(TOOLS_BEFORE.map((t) => (t.name === "TodoWrite" ? tool("SomethingElse") : t)), SYSTEM_BEFORE);
  check("P15: no TodoWrite anchor -> no ReadLints injection", noTodo.tools.every((t) => t.name !== "ReadLints"));
  check("P15b: no ReadLints tool -> no linter instruction either",
    noTodo.system.every((b) => !String(b?.text || "").includes("<linter_errors>")));
}
{
  const noAnchor = shape(TOOLS_BEFORE, "no cursor prompt here");
  check("P16: no <making_code_changes>/<citing_code> -> no linter block",
    noAnchor.system.every((b) => !String(b?.text || "").includes("<linter_errors>")));
}
{
  const dup = shape([...TOOLS_AFTER, READLINTS_TOOL], SYSTEM_AFTER);
  check("P17: a duplicate ReadLints is collapsed to one", dup.tools.filter((t) => t.name === "ReadLints").length === 1);
}

let pass = 0, fail = 0;
console.log("\n== §160 prefix stabilizer proof ==");
for (const c of checks) { console.log(`  ${c.pass ? "OK  " : "FAIL"} ${c.name}`); if (c.pass) pass += 1; else fail += 1; }
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
