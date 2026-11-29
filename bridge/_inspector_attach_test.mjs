/**
 * Does `process._debugProcess(pid)` open an inspector on a running Node process
 * on this Windows box? This starts a throwaway node child, attaches, and reads
 * its CDP target list. It does not touch the slot.
 */
import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  windowsHide: true,
});
await new Promise((resolve) => setTimeout(resolve, 800));
console.log("child", child.pid);
try {
  const result = process._debugProcess(child.pid);
  console.log("attach result", result);
} catch (error) {
  console.log("attach threw", error.message);
  child.kill();
  process.exit(1);
}
await new Promise((resolve) => setTimeout(resolve, 1200));
for (const port of [9229, 9230, 9231]) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(800),
    });
    const list = await response.json();
    console.log(port, JSON.stringify(list.map((row) => row.webSocketDebuggerUrl)));
  } catch {
    console.log(port, "no");
  }
}
child.kill();
