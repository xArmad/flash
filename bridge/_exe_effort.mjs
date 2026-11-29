import { readFileSync, statSync } from "node:fs";

const exe = "C:/Users/armad/Documents/reversecursor/bridge/vendor/cursor-byok/cursor-byok-desktop.exe";
const buf = readFileSync(exe);
const st = statSync(exe);
const text = buf.toString("latin1");
console.log("bytes", buf.length, "mtime", st.mtime.toISOString());
for (const needle of ["reasoning_effort", "reasoning=", "setThinkingLevel"]) {
  console.log(needle, text.includes(needle));
}
