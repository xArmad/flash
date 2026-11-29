/**
 * Resolve Pi's global packages for a proof outside the Pi runtime.
 *
 * Pi loads `pi-cursor-bridge.ts` with its own resolver, so the extension has no
 * local node_modules. This hook points `@earendil-works/*` at the global npm
 * install only for the proof process; it does not touch the repo or the engine.
 */
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@earendil-works/")) {
    return nextResolve(specifier, {
      ...context,
      parentURL:
        "file:///C:/Users/armad/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
    });
  }
  return nextResolve(specifier, context);
}
