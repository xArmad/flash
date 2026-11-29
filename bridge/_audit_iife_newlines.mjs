// s74d audit: do the appended IIFEs contain raw newlines? (decides whether a
// stale IIFE can be removed as one line without touching other patches)
const ctx = await import("./patch-context-usage.mjs");
const strip = await import("./patch-chat-usage-strip.mjs");
for (const [name, mod] of [["context", ctx], ["strip", strip]]) {
  const body = mod.IIFE_BODY;
  console.log(name, "exports:", Object.keys(mod).join(","), "bodyNewlines:", typeof body === "string" ? (body.match(/\n/g) || []).length : "n/a", "markerNewlines:", typeof mod.IIFE_MARKER === "string" ? (mod.IIFE_MARKER.match(/\n/g) || []).length : "n/a");
}
