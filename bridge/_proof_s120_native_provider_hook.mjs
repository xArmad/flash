/**
 * @proof-kind offline
 * §120 2026-11-13 — the parent quality layer is a property of every native
 * provider, not a habit.
 *
 * N1: every `impl Provider for` in the Rust source is classified. A new
 *     implementation cannot be added silently.
 * N2: each native adapter calls `shape_direct_body` exactly once and never
 *     reaches past it to `shape_native_body`.
 * N3: the hook call is unconditional in each adapter; only the predicate
 *     inside `shape_direct_body` may skip the layer.
 * N4: wrappers and plugins delegate; they never apply the layer themselves.
 * N5: the hook is defined once, always runs the shared layer, and
 *     is the only caller of the shared native body function.
 *
 * This is intentionally a structural proof: the compiler cannot enumerate
 * trait implementations, and a runtime fixture would still need a hand-written
 * list of adapters. The tokens checked here are the interface itself, so a new
 * file or adapter is caught without knowing its name.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const sourceRoot = process.env.PROOF_RUST_SOURCE_ROOT
  ? path.resolve(process.env.PROOF_RUST_SOURCE_ROOT)
  : path.join(repo, "cursor-byok", "server", "src");
const mainSource = path.join(sourceRoot, "provider", "mod.rs");
// This proof verifies the RUST sibling project (`cursor-byok`), which is gitignored
// and therefore cannot exist in a clean checkout of this repository. Skipping is
// honest: the subject is absent, not broken. A clone must not report red for a file
// that was never in it. Point PROOF_RUST_SOURCE_ROOT at the project to run it.
if (!existsSync(mainSource)) {
  console.log(`SKIP ${path.basename(fileURLToPath(import.meta.url))}: no Rust source at ${sourceRoot} (the cursor-byok project is not part of this checkout)`);
  process.exit(0);
}

const NATIVE = ["AnthropicProvider", "OpenAiChatProvider", "OpenAiResponsesProvider"];
// Test doubles live below `#[cfg(test)]`, so N1 (which scans the whole tree)
// sees them while N2–N4 (production prefix only) do not. Each new double in a
// test module belongs here with the row it refuses for.
const TEST_DOUBLES = [
  // inference.rs: reads the fallback chain and the hand-over call ids.
  "DeadPrimaryScriptedProvider",
  "FallbackScriptedProvider",
  "HandoverThenDeadProvider",
  "RegionBlockedScriptedProvider",
  "ScriptedProvider",
  // inference.rs §178: the gateway's own upstream failure (the `trace_id` 400).
  "UpstreamBrokenProvider",
  // inference.rs §190: 429 waits on the same row, network hold re-issued
  // through the policy, labelled failures (all below `#[cfg(test)]`).
  "AnsweringProvider",
  "CapturingProvider",
  "CountingProvider",
  "CutMidAnswerProvider",
  "OutageProvider",
  "PhasedProvider",
  "RefusingProvider",
  "RefusesTheRequest",
  // inference.rs: `InferenceRegistry::ask`'s quota double (records llm_calls).
  "RecordingQuotaProvider",
  // inference.rs: a reply that thinks before it calls a tool.
  "ThinkingProvider",
  // routing_tests.rs: scripted events, a slow reply, and two kinds of failure.
  "FakeEvents",
  "FakeSlow",
  "FakeStartThenError",
  "FakeUpstreamFault",
  // live_two_go_accounts.rs: the hand-run, #[ignore]d live proof's doubles.
  "Recording",
  "RowRoutingProvider",
];
const NON_NATIVE = ["HoldProvider", "NormalizedProvider", "PluginModelProvider", "PreEventRetryProvider", "ProviderRouter", ...TEST_DOUBLES];
const IMPL_RE = /\bimpl(?:<[^>{}]*>)?\s+(?:[A-Za-z_][A-Za-z0-9_]*::)*Provider\s+for\s+([A-Za-z_][A-Za-z0-9_]*)/g;
const HOOK = "shape_direct_body(";
const INNER = "shape_native_body(";

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push(true);
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`FAIL ${name}: ${error.message}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function rustFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...rustFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".rs")) files.push(full);
  }
  return files;
}

/**
 * Keep byte offsets stable while blanking comments, strings and char literals.
 *
 * One left-to-right pass, the way the Rust lexer reads: whichever of `//`,
 * `/*`, `"`, `r#"` or a char literal starts first wins, so a `//` inside a
 * string ("https://...") is not a comment and a `"` inside a comment is not a
 * string. The earlier chain of regexes masked comments first and blanked half
 * of a URL string, which left an unbalanced quote that swallowed the next
 * `impl Provider for ...` (2026-11-18 and again 2026-11-20).
 */
function mask(source) {
  const out = source.split("");
  const blankRange = (from, to) => {
    for (let k = from; k < to; k += 1) if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  };
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? n : end;
      blankRange(i, stop);
      i = stop;
    } else if (c === "/" && next === "*") {
      let depth = 1;
      let k = i + 2;
      while (k < n && depth > 0) {
        if (source[k] === "/" && source[k + 1] === "*") { depth += 1; k += 2; }
        else if (source[k] === "*" && source[k + 1] === "/") { depth -= 1; k += 2; }
        else k += 1;
      }
      blankRange(i, k);
      i = k;
    } else if ((c === "r" || (c === "b" && next === "r")) && !/[A-Za-z0-9_]/.test(source[i - 1] || "")) {
      let k = c === "b" ? i + 2 : i + 1;
      let hashes = 0;
      while (source[k] === "#") { hashes += 1; k += 1; }
      if (source[k] === '"') {
        const close = '"' + "#".repeat(hashes);
        const end = source.indexOf(close, k + 1);
        const stop = end < 0 ? n : end + close.length;
        blankRange(i, stop);
        i = stop;
      } else {
        i += 1;
      }
    } else if (c === '"') {
      let k = i + 1;
      while (k < n && source[k] !== '"') k += source[k] === "\\" ? 2 : 1;
      blankRange(i, k + 1);
      i = k + 1;
    } else if (c === "'") {
      const m = /^'(?:\\[^\n]{1,10}?|[^'\\\n])'/.exec(source.slice(i, i + 14));
      if (m) { blankRange(i, i + m[0].length); i += m[0].length; } else i += 1;
    } else {
      i += 1;
    }
  }
  return out.join("");
}

function matchingBrace(source, open) {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** True when the target sits inside any braced control-flow block. */
function insideConditional(masked, start, end, target) {
  const block = masked.slice(start, end);
  for (const match of block.matchAll(/\b(?:if|else|match|loop|while|for)\b/g)) {
    const open = block.indexOf("{", match.index);
    if (open < 0) continue;
    const close = matchingBrace(block, open);
    if (close >= 0 && target >= start + open && target <= start + close) return true;
  }
  return false;
}

function providerImpls(source) {
  const impls = [];
  const masked = mask(source);
  for (const match of masked.matchAll(IMPL_RE)) {
    const start = match.index;
    const name = match[1];
    const nameStart = masked.indexOf(name, start + match[0].indexOf(name));
    const next = source.indexOf("\nimpl ", nameStart);
    const end = next < 0 ? source.length : next;
    impls.push({ name, start, end, text: source.slice(start, end) });
  }
  return impls;
}

function collect(file, source) {
  return providerImpls(source).map((impl) => ({
    ...impl,
    file: path.relative(repo, file).replace(/\\/g, "/"),
    masked: mask(impl.text),
  }));
}
const rust = rustFiles(sourceRoot).map((file) => ({ file, source: readFileSync(file, "utf8") }));
// N1 sees the whole tree, including a production provider accidentally added
// below a test module. The call checks use the production prefix so an adapter's
// own test helpers cannot be mistaken for the adapter body.
const allImpls = rust.flatMap(({ file, source }) => collect(file, source));
const impls = rust.flatMap(({ file, source }) => collect(file, source.split("\n#[cfg(test)]")[0]));
const native = impls.filter((impl) => NATIVE.includes(impl.name));
const wrappers = impls.filter((impl) => NON_NATIVE.includes(impl.name));

check("N1 every Provider implementation is classified", () => {
  const discovered = allImpls.map((impl) => impl.name).sort();
  const known = [...NATIVE, ...NON_NATIVE].sort();
  assert(discovered.length > 0, "found no Provider implementations");
  assert(
    JSON.stringify(discovered) === JSON.stringify(known),
    `discovered ${JSON.stringify(discovered)}; expected ${JSON.stringify(known)}. ` +
      "A new transport adapter must call shape_direct_body and be added to NATIVE; " +
      "a decorator/plugin/test double belongs in NON_NATIVE.",
  );
});

check("N2 every native adapter calls the shared hook exactly once", () => {
  assert(native.length === NATIVE.length, `found ${native.length} native adapters, expected ${NATIVE.length}`);
  for (const impl of native) {
    const calls = impl.text.split(HOOK).length - 1;
    assert(
      calls === 1,
      `${impl.file} ${impl.name} calls shape_direct_body ${calls} times; expected exactly once`,
    );
    assert(
      !impl.text.includes(INNER),
      `${impl.file} ${impl.name} calls ${INNER.slice(0, -1)} directly instead of the parent hook`,
    );
  }
});

check("N3 the adapter hook call is unconditional", () => {
  for (const impl of native) {
    const at = impl.text.indexOf(HOOK);
    assert(at >= 0, `${impl.file} ${impl.name} does not call the shared hook`);
    const bodyStart = impl.text.indexOf("{");
    assert(
      !insideConditional(impl.masked, bodyStart, impl.masked.length, at),
      `${impl.file} ${impl.name} calls shape_direct_body inside a conditional or loop; only the old-slot predicate may skip it`,
    );
  }
});

check("N4 non-native wrappers do not apply the layer", () => {
  for (const impl of wrappers) {
    assert(
      !impl.text.includes(HOOK),
      `${impl.file} ${impl.name} calls shape_direct_body; wrappers and plugins must delegate, not shape twice`,
    );
    assert(
      !impl.text.includes(INNER),
      `${impl.file} ${impl.name} calls ${INNER.slice(0, -1)} directly`,
    );
  }
});

const main = readFileSync(mainSource, "utf8");
const hookStart = main.indexOf("fn shape_direct_body(");
check("N5 the hook exists once and always runs the shared layer", () => {
  assert(hookStart >= 0, "provider/mod.rs has no shape_direct_body");
  const definitions = rustFiles(sourceRoot).reduce((total, file) => {
    const masked = mask(readFileSync(file, "utf8"));
    return total + masked.split("fn shape_direct_body(").length - 1;
  }, 0);
  assert(definitions === 1, `found ${definitions} shape_direct_body definitions; expected one`);
  assert(
    impls.every((impl) => !impl.text.includes("fn shape_direct_body(")),
    "a provider adapter defines its own shape_direct_body",
  );
  const maskedMain = mask(main);
  const open = maskedMain.indexOf("{", maskedMain.indexOf("fn shape_direct_body("));
  const close = matchingBrace(maskedMain, open);
  assert(open >= 0 && close > open, "could not read the shape_direct_body body");
  const body = main.slice(open, close + 1);
  const maskedBody = mask(body);
  assert(!maskedBody.includes("is_pi_slot("), "shape_direct_body must not skip a provider");
  assert((maskedBody.split(INNER).length - 1) === 1, "shape_direct_body must call the shared native body exactly once");
  assert((maskedBody.split("shape_task_tools(").length - 1) === 1, "shape_direct_body must call the shared task shaping exactly once");
});

const failed = results.filter((ok) => !ok).length;
console.log(`§120 native provider hook: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
