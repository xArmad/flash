/**
 * Windows PowerShell 5.1 rejects `&&` and `||`, and a git-bash path
 * `/c/Users/...` is not `C:\Users\...`. The Gymrat window stored both as
 * parser errors, so the command the customer approved never ran.
 * A command that is already PowerShell is returned unchanged.
 * Operators inside quotes stay. A parenthesized `||` is translated on its
 * own, so the echo in `(pnpm -v || echo "no pnpm")` runs only when pnpm fails.
 */

function splitOperators(command) {
  const parts = [];
  let text = "";
  let quote = "";
  let depth = 0;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      text += ch;
      if (ch === quote && command[i - 1] !== "`") quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      text += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")" && depth > 0) depth -= 1;
    if (depth === 0 && (command.startsWith("&&", i) || command.startsWith("||", i))) {
      parts.push({ text, op: command.slice(i, i + 2) });
      text = "";
      i += 1;
      continue;
    }
    text += ch;
  }
  parts.push({ text, op: "" });
  return parts;
}

function rewriteGitBashPaths(text) {
  const driven = text.replace(
    /(^|[\s='"`])\/([A-Za-z])\//g,
    (_, lead, drive) => `${lead}${drive.toUpperCase()}:\\`,
  );
  return driven.replace(
    /(^|[\s='"`])([A-Za-z]:\\[^\s'"`]*)/g,
    (_, lead, path) => `${lead}${path.replaceAll("/", "\\")}`,
  );
}

function outerParens(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return null;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote && trimmed[i - 1] !== "`") quote = "";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i !== trimmed.length - 1) return null;
    }
  }
  return depth === 0 ? trimmed.slice(1, -1).trim() : null;
}

const NOTE =
  "if ($null -ne $LASTEXITCODE) { $script:__flash = [int]$LASTEXITCODE } elseif ($?) { $script:__flash = 0 } else { $script:__flash = 1 }; $global:LASTEXITCODE = $script:__flash";

function translate(command) {
  const raw = String(command ?? "");
  const split = splitOperators(raw);
  const parts = split.map((part) => {
    const inner = outerParens(part.text);
    const source = inner != null ? inner : part.text;
    const nested = splitOperators(source).some((item) => item.op);
    const text = nested ? translate(source) : rewriteGitBashPaths(source);
    return { text, op: part.op };
  });
  const hasChain = parts.some((part) => part.op);
  const joined = parts.map((part) => part.text).join("");
  const original = split.map((part) => part.text).join("");
  if (!hasChain && joined === original) return raw;
  if (!hasChain) return joined;
  let script = "$script:__flash = 0\n";
  let gate = "";
  for (const part of parts) {
    const body = part.text.trim();
    if (body) {
      const block = `$LASTEXITCODE = $null\n${body}\n${NOTE}`;
      if (gate === "&&") script += `if ($script:__flash -eq 0) {\n${block}\n}\n`;
      else if (gate === "||") script += `if ($script:__flash -ne 0) {\n${block}\n}\n`;
      else script += `${block}\n`;
    }
    gate = part.op;
  }
  return script.trimEnd();
}

export function commandForWindowsPowerShell(command) {
  return translate(command);
}
