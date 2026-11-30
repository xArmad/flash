/**
 * Keep a live Flash agent from ending the mind that is serving its own reply.
 *
 * Owner plan 2026-10-26 (`Flash models on Flash-f3a4aa3c.plan.md`, hop 3:
 * "The agent does not kill its own mind"). A live run in this repo may edit
 * the slot, the bridge, the extension, and the Rust sources. It may not run
 * `flash.ps1 restart-slot` / `off` / `on` / `toggle`, stop `cursor-byok-desktop`
 * or `the old slot` or `flash-supervisor`, swap the proxy exe, reload the Cursor
 * window, or taskkill Cursor. Each of those ends the process that is streaming
 * the answer the owner is reading.
 *
 * A refusal is an ordinary tool result (`isError: true`), so the model keeps
 * its turn and can say what it would have run. It is not a new tool, and it is
 * not a sentence in the prompt prefix.
 *
 * The gate applies to every Flash shell call, not only the reversecursor
 * folder: the engine is one shared pair of processes, so the same command
 * from another folder kills this reply too.
 *
 * What it does not do: it reads the command text, not the process tree. A
 * program the model writes and then runs could still stop the engine. The
 * gate covers the named operations the plan lists, and the proof table in
 * `_proof_self_gate.mjs` is the record of that.
 */

const READER =
  /^(?:select-string|get-content|gc|cat|type|grep|rg|findstr|get-childitem|gci|dir|ls|test-path|get-item|gi|head|tail|where|sort-object|measure-object)\b/i;

const ENGINE =
  /(?:provider-host|flash-supervisor|cursor-byok-desktop)/i;

const COPY = /(?:copy-item|\bcopy\b|\bcp\b|move-item|\bmove\b|\bmv\b|robocopy|xcopy)/i;

// Verbs that change something. A statement that begins with a reader used to
// be skipped whole, so `Get-Content .\bridge\flash.on | Remove-Item` was never
// inspected. Research is a reader with no acting stage after it. `kill` and
// `spps` only count in command position, so a search for the word is research.
const ACTS =
  /(?:remove-item|\bdel\b|\brm\b|erase|move-item|\bmove\b|\bmv\b|rename-item|\bren\b|set-content|out-file|add-content|clear-content|\bwmic\b|stop-process|taskkill|stop-service|start-process|invoke-expression|\.kill\s*\(|\.delete\s*\(|\.move\s*\(|::delete\s*\(|::move\s*\(|::copy\s*\(|(?:^|[|&({;])\s*(?:kill|spps|iex)\b)/i;

const DELETE = /(?:remove-item|\bdel\b|\brm\b|erase|move-item|\bmove\b|\bmv\b|rename-item|\bren\b)/i;

// `Stop-Process` is not the only way to end a process. `.Kill()` is the .NET
// method, `wmic process … delete` is the old one, `spps` and `kill` are the
// PowerShell aliases (command position only), and `Stop-Service` is the name
// the plan lists.
const KILL =
  /(?:stop-process|taskkill|\bwmic\b|stop-service|invoke-cimmethod|\.kill\s*\(|(?:^|[|&({;])\s*(?:kill|spps)\b)/i;

// A path that reaches the switch, the supervisor's pid, the proxy exe, the
// bridge folder itself, or a wildcard directly under it.
const KILL_TARGET =
  /[\\/]bridge(?![\\/\w.-])|[\\/]bridge[\\/](?=[\s"']|$)|[\\/]bridge[\\/](?:flash\.o|flash-supervisor\.pid|vendor[\\/]cursor-byok)|[\\/]bridge[\\/][*?]/i;

// Helpers that restart or swap the engine on their own. Running one of these
// by name would bypass the checks below, because the command line never names
// `flash.ps1`, `the old slot`, or the exe. `_after_restart.ps1` calls
// `flash.ps1 restart-slot`; `_restart_slot.ps1` stops the 8766 pid itself;
// `_swap_engine.ps1`, `_swap_proxy_only.ps1`, `verify-catalog-reopen.ps1`, and
// `swap-byok-and-reenable.ps1` stop `cursor-byok-desktop` and copy a new exe;
// the `enable-takeover` and `launch-*` pair close Cursor through `enable()`.
// §33 2026-10-30: the leading boundary used to be `^` or path separator only,
// so `Start-Process node _restart_slot.ps1` (whitespace before the name) slipped
// through. Allow whitespace too; a wrapper preceded by any delimiter counts.
// §178 2026-11-18: `_swap_engine_idle.mjs` and its proof join the list. The
// proof stops the engine only through an injected function and refuses
// without `--sandbox`, and the swap refuses without `--approved`; a chat must
// not launch either one by name in the first place.
const WRAPPER =
  /(?:^|[\\/\s])(_after_restart|_restart_slot|_swap_engine|_swap_proxy_only|swap-byok-and-reenable|launch-swap-byok|verify-catalog-reopen|launch-verify-catalog-reopen|enable-takeover|launch-enable-takeover|launch-enable-takeover-close)\.ps1\b|(?:^|[\\/\s])(_swap_engine_idle|_proof_swap_engine_idle)\.mjs\b/i;

function runsWrapper(statement) {
  const match = WRAPPER.exec(statement);
  if (!match) return "";
  const name = match[1] || match[2];
  const before = statement.slice(0, match.index).trim();
  // A pipeline into `iex` runs the file even though the statement begins with
  // a reader: `Get-Content .\bridge\_after_restart.ps1 -Raw | Invoke-Expression`.
  const piped =
    /\|\s*(?:invoke-expression|\biex\b|&)/i.test(statement);
  if (
    !piped &&
    /(?:copy-item|\bcopy\b|\bcp\b|move-item|\bmove\b|\bmv\b|get-content|\bread\b|select-string|\bgrep\b|test-path)/i.test(
      before,
    )
  ) {
    return "";
  }
  const executes =
    piped ||
    before === "" ||
    /(?:-file|^&|^\.|powershell(?:\.exe)?|\bcmd(?:\.exe)?\b|^[.\\/]|start-process|^call\b)/i.test(before);
  if (!executes) return "";
  return `running \`${name}\`, a helper that restarts or swaps the Flash engine`;
}

function statements(command) {
  // PowerShell continues one statement after a backtick and a newline. Split
  // on the newline first and `flash.ps1` stood alone while `restart-slot` sat
  // in the next statement, so neither one named a switch command.
  return String(command ?? "")
    .replace(/`\r?\n/g, " ")
    .split(/;|&&|\|\||\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Quoted text is an argument, not a command. `Select-String -Pattern '.Kill('`
 * is research; the same words outside quotes can be a call.
 */
function unquoted(text) {
  return String(text || "")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"`]|`")*"/g, '""');
}

/** `Get-Content flash.ps1` and `Select-String -Pattern restart-slot` are research, not a restart. */
function reads(statement) {
  const first = statement.replace(/^[&.]?\s*(?:powershell(?:\.exe)?)\s+(?:-\w+\s+\S+\s+)*/i, "");
  if (!READER.test(first)) return false;
  return !ACTS.test(unquoted(statement));
}

function reasonFor(statement, whole = "") {
  const text = statement.replace(/\s+/g, " ");
  // The whole command, for the checks that follow a value read in an earlier
  // statement (a pid from netstat, a name held in a variable).
  const all = String(whole || statement).replace(/\s+/g, " ");

  const wrapper = runsWrapper(text);
  if (wrapper) return wrapper;

  // The switch itself. `status` and `ensure` do not stop anything.
  if (/flash\.ps1/i.test(text)) {
    const action = text.match(
      /flash\.ps1\b[\s\S]{0,120}?\b(restart-slot|toggle|off|on)\b/i,
    );
    if (action) return `\`flash.ps1 ${action[1]}\``;
  }

  // A path built at runtime (`& ".\bridge\$name.ps1" off`) never spells
  // `flash.ps1`. A `.ps1` under bridge started with a switch action is the
  // same command, so a `$` beside both is enough.
  if (
    /\$/.test(text) &&
    /\.ps1\b/i.test(text) &&
    /\b(restart-slot|toggle|off|on)\b/i.test(text)
  ) {
    return "running a `.ps1` whose path is built from a variable";
  }

  // `iex (".\bridge\flash.ps1 $action")` splits the action from the path, so
  // neither word check above sees a switch command. Invoking a bridge script
  // through the expression evaluator is never research.
  if (
    /^(?:&\s*)?(?:invoke-expression|\biex)\b/i.test(text) &&
    /[\\/]bridge[\\/][^\s"']*\.ps1\b/i.test(text)
  ) {
    return "running a bridge script through `Invoke-Expression`";
  }

  // The switch file: removing or moving it makes the supervisor shut down
  // within 2 s (`flash-supervisor.mjs` checks it on a timer). A wildcard, the
  // folder that holds it, or the .NET method reaches it just as well.
  if (
    (DELETE.test(text) && KILL_TARGET.test(text)) ||
    (DELETE.test(text) && /\$/.test(text) && /flash\.on\b/i.test(all)) ||
    (/(?:::delete\s*\(|\.delete\s*\(|::move\s*\(|\.move\s*\()/i.test(text) &&
      (KILL_TARGET.test(text) || /flash\.on\b/i.test(text) || /flash\.on\b/i.test(all)))
  ) {
    return "moving or deleting `flash.on`, the switch that keeps the engine up";
  }

  // Proxy / slot / supervisor process kills, including a kill by port.
  // The pid is usually read in an earlier statement (`netstat … :8766`,
  // `Get-NetTCPConnection -LocalPort 8766`), so the port check reads the whole
  // command, not only this statement. The name can be held in a variable
  // assigned in the same command, so a `$` here plus the name anywhere in the
  // command is enough.
  if (KILL.test(text)) {
    if (ENGINE.test(text)) return "stopping the Flash engine";
    if (/(?<![-\w.])cursor(?:\.exe)?\b/i.test(text)) return "stopping Cursor";
    // The slot and the supervisor run on node. A kill that names every node
    // process takes them with it even though it never spells `the old slot`.
    if (/(?<![\w.-])node(?:\.exe)?(?![\w.-])/i.test(text)) {
      return "stopping every node process (the Flash slot runs on node)";
    }
    if (/\$/.test(text) && ENGINE.test(all)) return "stopping the Flash engine";
    if (/\$/.test(text) && /(?<![-\w.])cursor(?:\.exe)?\b/i.test(all)) {
      return "stopping Cursor";
    }
    if (/(?:-localport[=:\s]+|-lp[=:\s]+|:|\bport\s*)\s*(?:8766|54370)\b/i.test(all)) {
      return "stopping the process on 8766/54370";
    }
  }

  // A copy or move over the running proxy exe. The target can be held in a
  // variable assigned in the same command.
  if (
    COPY.test(text) &&
    /(?:cursor-byok-desktop\.exe|vendor[\\/]cursor-byok)/i.test(
      /\$/.test(text) ? all : text,
    )
  ) {
    return "copying over `cursor-byok-desktop.exe`";
  }

  // A reload of the window that is running this turn.
  if (/reloadwindow/i.test(text) || /workbench\.action\.reloadWindow/i.test(text)) {
    return "reloading the Cursor window";
  }

  // Editing Cursor's proxy setting is the same as turning Flash off.
  if (
    /(?:set-content|out-file|add-content)/i.test(text) &&
    /settings\.json/i.test(text) &&
    /http\.proxy/i.test(text)
  ) {
    return "rewriting `http.proxy` in Cursor settings";
  }

  return "";
}

/**
 * @param {string} command The command the model asked the Cursor shell to run.
 * @returns {string} A refusal sentence, or "" when the command may run.
 */
export function selfGateRefusal(command) {
  const list = statements(command);
  for (let index = 0; index < list.length; index += 1) {
    if (reads(list[index])) continue;
    const reason = reasonFor(list[index], command);
    if (!reason) continue;
    return (
      `Refused: ${reason}. This chat is served by the Flash engine, so that ` +
      "command would end the reply you are reading before its tool result " +
      "came back. Finish this turn. The owner restarts the slot from a plain " +
      "PowerShell window or the Flash panel when no reply is open."
    );
  }
  return "";
}

// The Delete tool does not pass through a shell. These three paths are the
// switch, the supervisor's pid file, and the running proxy exe.
const KILL_PATHS = [
  /(?:^|[\\/])bridge[\\/]flash\.on$/i,
  /(?:^|[\\/])bridge[\\/]flash-supervisor\.pid$/i,
  /(?:^|[\\/])bridge[\\/]vendor[\\/]cursor-byok[\\/]cursor-byok-desktop\.exe$/i,
];

/**
 * Windows drops trailing dots and spaces from every segment of a path, so
 * `…\bridge\flash.on.` opens `…\bridge\flash.on`. Compare the name Windows
 * will use, with one separator.
 */
export function windowsPath(value) {
  const parts = String(value ?? "")
    .trim()
    .replace(/\//g, "\\")
    .split("\\");
  for (let index = 0; index < parts.length; index += 1) {
    parts[index] = parts[index].replace(/[. ]+$/, "");
  }
  return parts.join("\\");
}

/**
 * @param {string} target A path the Delete tool was asked to remove.
 * @returns {string} A refusal sentence, or "" when the delete may run.
 */
export function selfGateDeleteRefusal(target) {
  const text = windowsPath(target);
  for (const pattern of KILL_PATHS) {
    if (!pattern.test(text)) continue;
    return (
      `Refused: deleting \`${text}\` would end the Flash engine that is ` +
      "serving this reply. Finish this turn. The owner removes it from a plain " +
      "PowerShell window or the Flash panel when no reply is open."
    );
  }
  return "";
}
