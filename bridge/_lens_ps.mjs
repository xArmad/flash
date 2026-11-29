import { commandForWindowsPowerShell } from "./powershell-command.mjs";
const gymrat = "cd /c/Users/armad/Documents/Gymrat && git status";
console.log(JSON.stringify(commandForWindowsPowerShell(gymrat)));
console.log("---");
console.log(JSON.stringify(commandForWindowsPowerShell('cd /c/Users/armad/Documents/Gymrat && pwd && (pnpm -v || echo "no pnpm")')));
