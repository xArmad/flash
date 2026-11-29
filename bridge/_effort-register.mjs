import { register } from "node:module";
import { pathToFileURL } from "node:url";

// Resolve the hook beside this file, not the caller's cwd, so the proof runs
// from the repo root as well as from bridge/.
register(new URL("./_effort-loader.mjs", import.meta.url).href, pathToFileURL("./"));
