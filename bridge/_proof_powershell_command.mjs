import { commandForWindowsPowerShell } from "./powershell-command.mjs";

const gymrat = "cd /c/Users/armad/Documents/Gymrat && git status 2>&1 | head -5; echo \"---\"; npm ping 2>&1 | tail -3";
const translated = commandForWindowsPowerShell(gymrat);
if (!translated.includes("C:\\Users\\armad\\Documents\\Gymrat")) throw new Error("path not rewritten");
if (translated.includes("&&")) throw new Error("&& survived");
if (!translated.includes("if ($script:__flash -eq 0)")) throw new Error("chain missing");
if (!translated.includes('echo "---"')) throw new Error("semicolon command dropped");

const quoted = commandForWindowsPowerShell('echo "a && b"');
if (quoted !== 'echo "a && b"') throw new Error("quoted && changed: " + quoted);

const plain = commandForWindowsPowerShell("node -e \"console.log(1)\"");
if (plain !== "node -e \"console.log(1)\"") throw new Error("plain command changed");

const either = commandForWindowsPowerShell('cd /c/Users/armad/Documents/Gymrat && pwd && (pnpm -v || echo "no pnpm")');
if (either.includes("||") || either.includes("&&")) throw new Error("operator survived: " + either);
if (!either.includes('if ($script:__flash -ne 0)')) throw new Error("or-chain missing");
if (!either.includes('echo "no pnpm"')) throw new Error("echo dropped");

const mark = commandForWindowsPowerShell(
  "cd /c/Users/armad/Documents/flash-testbed && node -e \"console.log('ANDMARK-20261025')\"",
);
if (!mark.includes("C:\\Users\\armad\\Documents\\flash-testbed")) throw new Error("testbed path");
if (!mark.includes("ANDMARK-20261025")) throw new Error("mark dropped");
if (mark.includes("&&")) throw new Error("mark still has &&");

console.log("powershell command translation ok");
