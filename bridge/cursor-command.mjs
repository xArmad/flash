/**
 * Put a `/name` command in Cursor's menu. Cursor merges every
 * `.cursor/commands/*.md` it finds, so one copy goes to the user's home (all
 * workspaces) and one into this repo. The installers of /goal, /judge and
 * /self-review share this.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const commandFile = (base, name) => path.join(base, ".cursor", "commands", `${name}.md`);

export function installCommand(name, text, { root, home = os.homedir(), user = true }) {
  const out = { written: [], unchanged: [], skipped: [] };
  for (const file of [...(user ? [commandFile(home, name)] : []), commandFile(root, name)]) {
    try {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) { out.unchanged.push(file); continue; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Write beside the target, then rename: a failed write can never leave a
      // half-written command that Cursor loads.
      const tmp = `${file}.${process.pid}.new`;
      fs.writeFileSync(tmp, text, "utf8");
      fs.renameSync(tmp, file);
      out.written.push(file);
    } catch (e) {
      out.skipped.push(`${file}: ${e.message}`);
    }
  }
  return out;
}

export function removeUserCommand(name, { home = os.homedir() } = {}) {
  const file = commandFile(home, name);
  try { fs.rmSync(file, { force: true }); return { removed: file }; } catch (e) { return { error: `${file}: ${e.message}` }; }
}