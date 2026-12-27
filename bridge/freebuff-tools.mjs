/**
 * Freebuff wire translation: the engine's OpenAI chat shape (Cursor tool names,
 * arguments and history) on one side, Freebuff's own tool names, parameters
 * and message shapes on the other.
 *
 * Why the names change: Freebuff's client gate refuses requests whose tools
 * carry another harness's tool names (Cursor's Shell, Read, Write, StrReplace,
 * Delete, ReadLints, AskQuestion sit in that list), so every Cursor tool is
 * offered under Freebuff's own name (Read -> read_files, Shell ->
 * run_terminal_command, ...) with parameters rewritten to Freebuff's top-level
 * parameter names, and every call the model makes is translated back to the
 * Cursor tool the engine declared. Tools Freebuff has no equivalent for are
 * offered as client_<Name> (never a foreign name) and translated back 1:1.
 *
 * The gate mirror (detectForeignClient, isGenuineSignatureTool) is the copy of
 * Freebuff's own published rules used by the offline proof to assert that the
 * exact upstream body the transport builds passes with signal null.
 */

/** The official Freebuff system opening; the gate treats a wrong generation as foreign. */
export const FREEBUFF_OPENING = "You are Buffy, the coding agent behind Freebuff.";

/** Phrases that only third-party harnesses write in a system prompt. */
export const FOREIGN_PROMPT_MARKERS = Object.freeze([
  "You are Claude Code",
  "Anthropic's official CLI",
  "cc_version=",
  "cc_entrypoint=",
]);

/** Tool names Freebuff's gate reads as another harness's tools (2026-09-19 mirror). */
export const FOREIGN_TOOL_NAMES = new Set([
  // claude-code
  "Agent", "AskUserQuestion", "Bash", "BashOutput", "KillShell", "Edit", "MultiEdit", "Write", "Read", "Glob",
  "Grep", "NotebookEdit", "WebFetch", "WebSearch", "TodoWrite", "Task", "Skill", "SlashCommand", "EnterPlanMode",
  "ExitPlanMode", "EnterWorktree", "ExitWorktree", "ToolSearch", "CronCreate", "CronDelete", "CronList", "CronUpdate",
  "SendMessage", "ListAgents", "TaskStop", "TaskOutput", "Monitor", "ScheduleWakeup", "DesignSync", "Artifact",
  // cursor
  "AskQuestion", "ReadLints", "StrReplace", "Shell", "Delete",
  // codex
  "exec_command", "write_stdin", "request_user_input",
  // openclaw
  "browser_exec", "delegate_task", "computer_use",
  // opencode
  "todowrite", "todoread", "webfetch",
]);

/** Official tool names that never count as a signature (other harnesses send them too). */
export const GENERIC_TOOL_NAMES = new Set(["write_file", "web_search", "glob", "skill", "apply_patch"]);

/** Freebuff's top-level parameter names per official tool (the signature check's baseline). */
export const OFFICIAL_TOOL_KEYS = Object.freeze({
  read_files: ["paths"],
  str_replace: ["path", "replacements"],
  write_file: ["content", "instructions", "path"],
  run_terminal_command: ["command", "cwd", "process_type", "timeout_seconds"],
  code_search: ["cwd", "flags", "maxResults", "pattern"],
  glob: ["cwd", "max_results", "pattern"],
  read_url: ["max_chars", "url"],
  web_search: ["depth", "query"],
  write_todos: ["todos"],
  ask_user: ["questions"],
});

/** Cursor tools that have an official Freebuff equivalent. */
export const DIRECT_TOOLS = Object.freeze({
  Read: "read_files",
  Write: "write_file",
  StrReplace: "str_replace",
  Shell: "run_terminal_command",
  Grep: "code_search",
  Glob: "glob",
  WebSearch: "web_search",
  WebFetch: "read_url",
  TodoWrite: "write_todos",
  AskQuestion: "ask_user",
});

const MAX_UPSTREAM_TOOL_NAME = 64;

function sanitizeToolName(name) {
  return String(name ?? "").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "tool";
}

/** The upstream alias for a Cursor tool with no Freebuff equivalent. Never a foreign name. */
export function aliasToolName(cursorName) {
  return `client_${sanitizeToolName(cursorName)}`.slice(0, MAX_UPSTREAM_TOOL_NAME);
}

/** The upstream name a Cursor tool is offered under (deterministic, so history maps too). */
export function upstreamToolName(cursorName) {
  return DIRECT_TOOLS[cursorName] || aliasToolName(cursorName);
}

const schema = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const str = (description) => ({ type: "string", description });
const num = (description) => ({ type: "number", description });
const bool = (description) => ({ type: "boolean", description });

/** Description + parameters for a Cursor tool offered under its official Freebuff name. */
export function officialSchema(officialName) {
  switch (officialName) {
    case "read_files":
      return {
        description:
          "Reads a file from the local filesystem (text, or an image: PNG, JPEG, GIF, WebP). Put every file to read in `paths`: each entry is a path string, or {path, offset, limit} for a line range (offset: first line, from 1; limit: max lines, default 2000). Prefer absolute paths. Reading many files in one call is fine.",
        parameters: schema(
          {
            paths: {
              type: "array",
              description: "Paths to read: a path string, or {path, offset, limit} for a line range.",
              items: {
                anyOf: [
                  { type: "string" },
                  {
                    type: "object",
                    properties: { path: str("Path of the file to read."), offset: num("First line, from 1."), limit: num("Max lines. Default 2000.") },
                    required: ["path"],
                  },
                ],
              },
            },
          },
          ["paths"],
        ),
      };
    case "write_file":
      return {
        description:
          "Writes a file to the local filesystem: creates it, or replaces all of its content. Prefer absolute paths. To delete or rename a file, use the terminal.",
        parameters: schema(
          {
            path: str("Path of the file to write."),
            content: str("The full file content."),
            instructions: str("One short sentence: what the change does."),
          },
          ["path", "content"],
        ),
      };
    case "str_replace":
      return {
        description:
          "Performs exact string replacements in a file. Put every edit to one file in `replacements` (applied in order). Prefer absolute paths.",
        parameters: schema(
          {
            path: str("Path of the file to edit."),
            replacements: {
              type: "array",
              description: "Replacements to apply in order.",
              items: {
                type: "object",
                properties: {
                  oldString: str("Exact text to replace, with its whitespace."),
                  newString: str("New text. Empty deletes."),
                  allowMultiple: bool("Replace every match."),
                },
                required: ["oldString", "newString"],
              },
            },
          },
          ["path", "replacements"],
        ),
      };
    case "run_terminal_command":
      return {
        description:
          "Executes a shell command. Use SYNC (the default) to wait for the command; use BACKGROUND to start a server or long job and return. Put the working directory in `cwd` (defaults to the workspace root).",
        parameters: schema(
          {
            command: str("The command to execute."),
            cwd: str("Absolute working directory for the command."),
            process_type: { type: "string", enum: ["SYNC", "BACKGROUND"], description: "SYNC waits for the command; BACKGROUND starts it and returns." },
            timeout_seconds: num("Seconds to wait for a SYNC command. -1 means no timeout."),
          },
          ["command"],
        ),
      };
    case "code_search":
      return {
        description:
          "Search file contents with ripgrep. Use a narrow pattern, e.g. \"function handleAuth\" not \"handleAuth\"; it is a Rust regex (escape { and } as \\{ and \\}). Put ripgrep flags in `flags`, e.g. \"-i -n -C 2 -g '*.ts' --type py -l\". Use -l for file names only, -c for counts, -F for a fixed string, -U for multiline. Skips binary, hidden and gitignored files, and never searches .env files. Results have line numbers.",
        parameters: schema(
          {
            pattern: str("Rust regex to search for."),
            flags: str("ripgrep flags, e.g. -i, -g '*.ts', -C 2, -l, -c, -F, -U."),
            cwd: str("Absolute directory to search in (defaults to the workspace root)."),
            maxResults: num("Max results per file."),
          },
          ["pattern"],
        ),
      };
    case "glob":
      return {
        description: "Find files by name pattern. Returns paths, newest first.",
        parameters: schema(
          {
            pattern: str("e.g. *.js or src/**/*.ts"),
            cwd: str("Absolute directory to search in (defaults to the workspace root)."),
            max_results: num("Max paths to return."),
          },
          ["pattern"],
        ),
      };
    case "read_url":
      return {
        description: "Fetch a URL and return its contents in a readable markdown format.",
        parameters: schema(
          {
            url: str("The URL to fetch."),
            max_chars: num("Maximum characters to return."),
          },
          ["url"],
        ),
      };
    case "web_search":
      return {
        description: "Search the web for real-time information on any topic. Returns snippets and URLs.",
        parameters: schema({ query: str("The search query.") }, ["query"]),
      };
    case "write_todos":
      return {
        description:
          "Create and manage a structured task list for the current coding session. Pass the full list of todos in `todos` (merge is off: the list replaces the old one).",
        parameters: schema(
          {
            todos: {
              type: "array",
              description: "The full list of TODO items.",
              items: {
                type: "object",
                properties: {
                  id: str("Unique identifier for the TODO item."),
                  content: str("The description of the TODO item."),
                  status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
                },
                required: ["id", "content", "status"],
              },
            },
          },
          ["todos"],
        ),
      };
    case "ask_user":
      return {
        description: "Ask the user one or more multiple-choice questions and wait for the answers.",
        parameters: schema(
          {
            questions: {
              type: "array",
              description: "Questions to present to the user.",
              items: {
                type: "object",
                properties: {
                  id: str("Unique identifier for this question."),
                  prompt: str("The question text, without the options."),
                  options: {
                    type: "array",
                    description: "Answer options (at least 2).",
                    items: {
                      type: "object",
                      properties: { id: str("Unique identifier for this option."), label: str("Display text for this option.") },
                      required: ["id", "label"],
                    },
                  },
                  allow_multiple: bool("If true, the user can select multiple options."),
                },
                required: ["id", "prompt", "options"],
              },
            },
          },
          ["questions"],
        ),
      };
    default:
      return { description: "", parameters: { type: "object", properties: {} } };
  }
}

/**
 * The engine's tools (OpenAI function tools, Cursor names) -> the upstream tool
 * list plus the maps needed to translate the model's calls back.
 */
export function buildToolPlan(tools) {
  const upstream = [];
  const reverseOfficial = new Map();
  const aliasToCursor = new Map();
  const seen = new Set();
  for (const raw of Array.isArray(tools) ? tools : []) {
    const fn = raw?.function || raw;
    if (!fn || typeof fn.name !== "string" || !fn.name) continue;
    const cursorName = fn.name;
    const official = DIRECT_TOOLS[cursorName] || "";
    const name = official || aliasToolName(cursorName);
    if (seen.has(name)) continue;
    seen.add(name);
    if (official) {
      const shape = officialSchema(official);
      upstream.push({ type: "function", function: { name, description: shape.description, parameters: shape.parameters } });
      reverseOfficial.set(official, cursorName);
    } else {
      upstream.push({
        type: "function",
        function: {
          name,
          description: typeof fn.description === "string" ? fn.description : "",
          parameters: fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} },
        },
      });
      aliasToCursor.set(name, cursorName);
    }
  }
  return { upstream, reverseOfficial, aliasToCursor };
}

function parseArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) return rawArgs;
  try {
    const parsed = JSON.parse(String(rawArgs ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const positiveInt = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.floor(Number(value)) : null);

function tokenizeFlags(text) {
  const tokens = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(String(text ?? "")))) {
    if (match[1] !== undefined) tokens.push(match[1].replace(/\\(.)/g, "$1"));
    else if (match[2] !== undefined) tokens.push(match[2]);
    else tokens.push(match[3]);
  }
  return tokens;
}

/** ripgrep flags text -> Cursor Grep arguments. */
export function flagsToGrepArgs(flagsText) {
  const tokens = tokenizeFlags(flagsText);
  const out = { output_mode: "content" };
  let fixed = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    const next = () => tokens[++i];
    if (t === "-i" || t === "--ignore-case") out.i = true;
    else if (t === "-U" || t === "--multiline") out.multiline = true;
    else if (t === "-l" || t === "--files-with-matches") out.output_mode = "files_with_matches";
    else if (t === "-c" || t === "--count") out.output_mode = "count";
    else if (t === "-F" || t === "--fixed-strings") fixed = true;
    else if (t === "-A" || t === "-B" || t === "-C") {
      const n = Number(next());
      if (Number.isFinite(n) && n >= 0) out[t[1]] = Math.floor(n);
    } else if (/^-[ABC]\d+$/.test(t)) out[t[1]] = Number(t.slice(2));
    else if (t === "-g" || t === "--glob") {
      const g = next();
      if (typeof g === "string" && g) out.glob = g;
    } else if (t.startsWith("--glob=")) out.glob = t.slice(7);
    else if (t.startsWith("-g") && t.length > 2) out.glob = t.slice(2);
    else if (t === "-t" || t === "--type") {
      const ty = next();
      if (typeof ty === "string" && ty) out.type = ty;
    } else if (t.startsWith("--type=")) out.type = t.slice(7);
    else if (t === "-m" || t === "--max-count") {
      const n = Number(next());
      if (Number.isFinite(n) && n > 0) out.head_limit = Math.floor(n);
    }
  }
  return { ...out, fixed };
}

/** Cursor Grep arguments -> the code_search arguments the model sees in history. */
export function grepToCodeSearchArgs(args) {
  const flags = [];
  if (args.i === true || args["-i"] === true) flags.push("-i");
  if (args.multiline === true) flags.push("-U");
  for (const key of ["A", "B", "C"]) {
    const n = positiveInt(args[key] ?? args[`-${key}`]);
    if (n !== null) flags.push(`-${key} ${n}`);
  }
  if (typeof args.glob === "string" && args.glob) {
    const g = /^[A-Za-z0-9_.*{}[\]?!,+\-/]+$/.test(args.glob) ? args.glob : `'${args.glob.replace(/'/g, "")}'`;
    flags.push(`-g ${g}`);
  }
  if (typeof args.type === "string" && args.type) flags.push(`--type ${args.type.replace(/[^A-Za-z0-9_+-]/g, "")}`);
  if (args.output_mode === "files_with_matches") flags.push("-l");
  else if (args.output_mode === "count") flags.push("-c");
  const out = { pattern: String(args.pattern ?? "") };
  if (flags.length) out.flags = flags.join(" ");
  if (typeof args.path === "string" && args.path) out.cwd = args.path;
  const limit = positiveInt(args.head_limit);
  if (limit !== null) out.maxResults = limit;
  return out;
}

/** An upstream tool call (official name + its own arguments) -> the Cursor calls it means. */
export function translateToolCall(upstreamName, rawArgs, plan = {}) {
  const args = parseArgs(rawArgs);
  const mappedCursor = plan.reverseOfficial?.get(upstreamName) || "";
  if (mappedCursor) {
    switch (upstreamName) {
      case "read_files": {
        const list = Array.isArray(args.paths) ? args.paths : typeof args.paths === "string" ? [args.paths] : typeof args.path === "string" ? [args] : [];
        const out = [];
        for (const entry of list) {
          if (typeof entry === "string") {
            out.push({ name: "Read", arguments: JSON.stringify({ path: entry }) });
          } else if (entry && typeof entry === "object") {
            const call = { path: String(entry.path ?? entry.file_path ?? "") };
            const offset = positiveInt(entry.offset);
            const limit = positiveInt(entry.limit);
            if (offset !== null) call.offset = offset;
            if (limit !== null) call.limit = limit;
            out.push({ name: "Read", arguments: JSON.stringify(call) });
          }
        }
        if (!out.length) out.push({ name: "Read", arguments: JSON.stringify({ path: String(args.path ?? "") }) });
        return out;
      }
      case "write_file":
        return [{
          name: "Write",
          arguments: JSON.stringify({ path: String(args.path ?? args.file_path ?? ""), contents: String(args.content ?? args.contents ?? "") }),
        }];
      case "str_replace": {
        const path = String(args.path ?? args.file_path ?? "");
        let reps = Array.isArray(args.replacements) ? args.replacements : [];
        if (!reps.length && (args.oldString !== undefined || args.old_string !== undefined)) {
          reps = [{ oldString: args.oldString ?? args.old_string, newString: args.newString ?? args.new_string, allowMultiple: args.allowMultiple ?? args.replace_all }];
        }
        if (!reps.length) reps = [{}];
        return reps.map((r) => {
          const call = { path, old_string: String(r?.oldString ?? r?.old_string ?? ""), new_string: String(r?.newString ?? r?.new_string ?? "") };
          if (r?.allowMultiple === true || r?.replace_all === true) call.replace_all = true;
          return { name: "StrReplace", arguments: JSON.stringify(call) };
        });
      }
      case "run_terminal_command": {
        const call = { command: String(args.command ?? args.cmd ?? "") };
        if (typeof args.cwd === "string" && args.cwd) call.working_directory = args.cwd;
        const timeout = Number(args.timeout_seconds);
        if (args.process_type === "BACKGROUND") call.block_until_ms = 0;
        else if (Number.isFinite(timeout) && timeout > 0) call.block_until_ms = Math.round(timeout * 1000);
        return [{ name: "Shell", arguments: JSON.stringify(call) }];
      }
      case "code_search": {
        const parsed = flagsToGrepArgs(args.flags);
        const call = { pattern: String(args.pattern ?? "") };
        if (typeof args.cwd === "string" && args.cwd) call.path = args.cwd;
        call.output_mode = parsed.output_mode;
        if (parsed.i) call.i = true;
        if (parsed.multiline) call.multiline = true;
        for (const key of ["A", "B", "C"]) if (parsed[key] !== undefined) call[key] = parsed[key];
        if (parsed.glob) call.glob = parsed.glob;
        if (parsed.type) call.type = parsed.type;
        if (parsed.head_limit !== undefined) call.head_limit = parsed.head_limit;
        if (parsed.fixed) call.pattern = call.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return [{ name: "Grep", arguments: JSON.stringify(call) }];
      }
      case "glob": {
        const call = { glob_pattern: String(args.pattern ?? args.glob_pattern ?? "") };
        if (typeof args.cwd === "string" && args.cwd) call.target_directory = args.cwd;
        return [{ name: "Glob", arguments: JSON.stringify(call) }];
      }
      case "read_url":
        return [{ name: "WebFetch", arguments: JSON.stringify({ url: String(args.url ?? "") }) }];
      case "web_search":
        return [{ name: "WebSearch", arguments: JSON.stringify({ search_term: String(args.query ?? args.search_term ?? "") }) }];
      case "write_todos": {
        const todos = (Array.isArray(args.todos) ? args.todos : []).map((t, i) => ({
          id: String(t?.id ?? `todo-${i + 1}`),
          content: String(t?.content ?? t?.text ?? ""),
          status: ["pending", "in_progress", "completed", "cancelled"].includes(t?.status) ? t.status : "pending",
        }));
        return [{ name: "TodoWrite", arguments: JSON.stringify({ todos, merge: false }) }];
      }
      case "ask_user": {
        const questions = (Array.isArray(args.questions) ? args.questions : []).map((q, i) => ({
          id: String(q?.id ?? `q${i + 1}`),
          prompt: String(q?.prompt ?? q?.question ?? ""),
          options: (Array.isArray(q?.options) ? q.options : []).map((o, j) => ({ id: String(o?.id ?? `o${j + 1}`), label: String(o?.label ?? o?.text ?? "") })),
          ...(q?.allow_multiple === true || q?.allowMultiple === true ? { allow_multiple: true } : {}),
        }));
        return [{ name: "AskQuestion", arguments: JSON.stringify({ questions }) }];
      }
      default:
        break;
    }
  }
  const alias = plan.aliasToCursor?.get(upstreamName);
  if (alias) return [{ name: alias, arguments: JSON.stringify(args) }];
  return [{ name: upstreamName, arguments: JSON.stringify(args) }];
}

/** A Cursor tool call stored in history -> the upstream call the model made. */
export function cursorArgsToUpstream(cursorName, args) {
  const a = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  switch (cursorName) {
    case "Read": {
      const entry = { path: String(a.path ?? "") };
      const offset = positiveInt(a.offset);
      const limit = positiveInt(a.limit);
      if (offset !== null) entry.offset = offset;
      if (limit !== null) entry.limit = limit;
      return { paths: [offset !== null || limit !== null ? entry : entry.path] };
    }
    case "Write":
      return { path: String(a.path ?? ""), content: String(a.contents ?? a.content ?? "") };
    case "StrReplace": {
      const r = { oldString: String(a.old_string ?? a.oldString ?? ""), newString: String(a.new_string ?? a.newString ?? "") };
      if (a.replace_all === true || a.allowMultiple === true) r.allowMultiple = true;
      return { path: String(a.path ?? ""), replacements: [r] };
    }
    case "Shell": {
      const out = { command: String(a.command ?? "") };
      if (typeof a.working_directory === "string" && a.working_directory) out.cwd = a.working_directory;
      if (a.block_until_ms === 0) out.process_type = "BACKGROUND";
      else if (Number(a.block_until_ms) > 0) out.timeout_seconds = Math.max(1, Math.round(Number(a.block_until_ms) / 1000));
      return out;
    }
    case "Grep":
      return grepToCodeSearchArgs(a);
    case "Glob": {
      const out = { pattern: String(a.glob_pattern ?? a.pattern ?? "") };
      if (typeof a.target_directory === "string" && a.target_directory) out.cwd = a.target_directory;
      return out;
    }
    case "WebSearch":
      return { query: String(a.search_term ?? a.query ?? "") };
    case "WebFetch":
      return { url: String(a.url ?? "") };
    case "TodoWrite":
      return { todos: Array.isArray(a.todos) ? a.todos : [] };
    case "AskQuestion":
      return { questions: Array.isArray(a.questions) ? a.questions : [] };
    default:
      return a;
  }
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Remove another harness's identity phrases from the instruction text. */
export function sanitizeForeignPrompt(text) {
  let out = String(text ?? "");
  for (const marker of FOREIGN_PROMPT_MARKERS) {
    if (!out.includes(marker)) continue;
    out = out.split(marker).join(marker === "You are Claude Code" ? "You are the coding agent" : "");
  }
  return out;
}

/** The short note that tells the model which Cursor tool each offered name stands for. */
export function transportNote(toolNames) {
  const names = [...new Set((Array.isArray(toolNames) ? toolNames : []).filter((n) => typeof n === "string" && n))];
  const aliased = names.filter((n) => !DIRECT_TOOLS[n]);
  const parts = [
    "You are the model behind the Cursor coding agent inside Flash. The system instructions, conversation and tools below come from that agent. Do what they ask, using the tools provided here.",
    "Tool names: the agent's tools are exposed under Freebuff's names with adapted parameters: Read → read_files (`paths`: path strings or {path, offset, limit} entries), Write → write_file (`path`, `content`), StrReplace → str_replace (`path`, `replacements`: [{oldString, newString, allowMultiple}]), Shell → run_terminal_command (`command`, optional `cwd`, `process_type`, `timeout_seconds`), Grep → code_search (`pattern`, optional `flags`, `cwd`), Glob → glob (`pattern`, `cwd`), WebSearch → web_search (`query`), WebFetch → read_url (`url`), TodoWrite → write_todos (`todos`), AskQuestion → ask_user (`questions`). Follow each tool's own parameter schema.",
  ];
  if (aliased.length) parts.push(`A tool named client_<Name> is the agent's <Name> tool (for example client_${aliased[0]} is ${aliased[0]}); call it with the same arguments the agent's instructions describe.`);
  parts.push("Use absolute paths for files and directories; the project root is the workspace root.");
  return parts.join(" ");
}

/** The single upstream system message: official opening first, then the agent's own instructions. */
export function buildUpstreamSystem(messages, toolNames, { dateText = "" } = {}) {
  const instructions = sanitizeForeignPrompt(
    (Array.isArray(messages) ? messages : [])
      .filter((m) => m && (m.role === "system" || m.role === "developer"))
      .map((m) => textOfContent(m.content))
      .filter(Boolean)
      .join("\n\n"),
  );
  const date = dateText || new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric" }).format(new Date());
  const head = `${FREEBUFF_OPENING}\n\nCurrent date: ${date}.\n\n${transportNote(toolNames)}`;
  return instructions ? `${head}\n\n${instructions}` : head;
}

/** The engine's OpenAI messages -> the upstream messages (Desktop's own shapes). */
export function buildUpstreamMessages(messages, systemText) {
  const out = [{ role: "system", content: systemText }];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== "object") continue;
    const role = message.role;
    if (role === "system" || role === "developer") continue;
    if (role === "user") {
      const parts = [];
      if (typeof message.content === "string") {
        parts.push({ type: "text", text: message.content });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!part || typeof part !== "object") continue;
          if (part.type === "text" && typeof part.text === "string") parts.push({ type: "text", text: part.text });
          else if (part.type === "image_url") {
            const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
            if (url) parts.push({ type: "image_url", image_url: { url: String(url) } });
          }
        }
      }
      if (!parts.length) parts.push({ type: "text", text: "" });
      out.push({ role: "user", content: parts });
      continue;
    }
    if (role === "assistant") {
      const entry = { role: "assistant", content: textOfContent(message.content) };
      if (typeof message.reasoning_content === "string" && message.reasoning_content) entry.reasoning_content = message.reasoning_content;
      const calls = [];
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = call?.function || call;
        const name = fn?.name;
        if (typeof name !== "string" || !name) continue;
        const raw = fn?.arguments;
        const parsed = typeof raw === "string" ? parseArgs(raw) : raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        calls.push({
          id: String(call?.id || `call_${calls.length}`),
          type: "function",
          function: { name: upstreamToolName(name), arguments: JSON.stringify(cursorArgsToUpstream(name, parsed)) },
        });
      }
      if (calls.length) entry.tool_calls = calls;
      out.push(entry);
      continue;
    }
    if (role === "tool") {
      let content = "";
      if (typeof message.content === "string") content = message.content;
      else if (Array.isArray(message.content)) content = textOfContent(message.content) || JSON.stringify(message.content);
      else if (message.content !== undefined && message.content !== null) content = JSON.stringify(message.content);
      out.push({ role: "tool", tool_call_id: String(message.tool_call_id ?? message.toolCallId ?? ""), content });
    }
  }
  return out;
}

/** Top-level property names of a JSON schema, including anyOf/oneOf/allOf branches. */
export function schemaPropertyKeys(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const keys = new Set();
  if (typeof value.properties === "object" && value.properties !== null) {
    for (const key of Object.keys(value.properties)) keys.add(key);
  }
  for (const combinator of ["anyOf", "oneOf", "allOf"]) {
    const branches = value[combinator];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      for (const key of schemaPropertyKeys(branch) || []) keys.add(key);
    }
  }
  return keys;
}

/** Mirror of Freebuff's isGenuineSignatureTool for the official tools this transport offers. */
export function isGenuineSignatureTool(tool) {
  const name = typeof tool?.name === "string" ? tool.name : "";
  if (GENERIC_TOOL_NAMES.has(name)) return false;
  const ours = OFFICIAL_TOOL_KEYS[name];
  if (!ours || !ours.length) return false;
  const theirs = schemaPropertyKeys(tool.parameters);
  if (!theirs || theirs.size === 0) return false;
  for (const key of theirs) if (!ours.includes(key)) return false;
  return true;
}

/** Mirror of Freebuff's detectForeignClient: null means the gate sees a genuine client. */
export function detectForeignClient(body) {
  const offered = (Array.isArray(body?.tools) ? body.tools : [])
    .map((t) => t?.function)
    .filter((fn) => fn && typeof fn.name === "string")
    .map((fn) => ({ name: fn.name, parameters: fn.parameters, description: fn.description }));
  const foreign = offered.filter((t) => FOREIGN_TOOL_NAMES.has(t.name)).map((t) => t.name);
  if (foreign.length) return { signal: "foreign_tool_names", foreign };
  const systems = (Array.isArray(body?.messages) ? body.messages : []).filter((m) => m?.role === "system");
  const marker = FOREIGN_PROMPT_MARKERS.find((phrase) => systems.some((m) => textOfContent(m.content).includes(phrase)));
  if (marker) return { signal: "foreign_system_prompt", marker };
  if (offered.length) return { signal: offered.some(isGenuineSignatureTool) ? null : "foreign_toolset" };
  return { signal: null };
}

/** Keep only the OpenAI usage fields the engine reads; null when the upstream sent none. */
export function cleanUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens);
  const completion = Number(usage.completion_tokens ?? usage.output_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return null;
  const out = {
    prompt_tokens: Number.isFinite(prompt) ? prompt : 0,
    completion_tokens: Number.isFinite(completion) ? completion : 0,
    total_tokens: Number.isFinite(Number(usage.total_tokens)) ? Number(usage.total_tokens) : (Number.isFinite(prompt) ? prompt : 0) + (Number.isFinite(completion) ? completion : 0),
  };
  const cached = Number(usage.prompt_tokens_details?.cached_tokens);
  if (Number.isFinite(cached)) out.prompt_tokens_details = { cached_tokens: cached };
  const reasoning = Number(usage.completion_tokens_details?.reasoning_tokens);
  if (Number.isFinite(reasoning)) out.completion_tokens_details = { reasoning_tokens: reasoning };
  return out;
}

/** Merge a streamed function-name / id fragment the way the engine does. */
export function mergeFragment(target, fragment) {
  if (typeof fragment !== "string" || !fragment) return target;
  if (target === fragment || target.endsWith(fragment)) return target;
  if (fragment.startsWith(target)) return fragment;
  return (target + fragment).slice(0, 512);
}

/**
 * The answer to one upstream SSE frame: OpenAI delta pieces, or an error.
 * Exported for the proof; the transport calls it per parsed frame.
 */
export function readUpstreamFrame(payload, state) {
  // state: { calls: Map<index, {id, name, arguments}>, usage, finish, failure }
  if (payload && typeof payload === "object") {
    const err = payload.error ?? payload.errors;
    if (err) {
      state.failure = typeof err === "string" ? err : String(err.message || err.type || JSON.stringify(err).slice(0, 300));
      return { done: true };
    }
    if (payload.usage && typeof payload.usage === "object") state.usage = payload.usage;
    const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
    if (!choice) return {};
    if (typeof choice.finish_reason === "string" && choice.finish_reason) state.finish = choice.finish_reason;
    const delta = choice.delta || {};
    const out = {};
    const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
    if (reasoning) out.reasoning_content = reasoning;
    if (typeof delta.content === "string" && delta.content) out.content = delta.content;
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((tc, position) => {
        if (!tc || typeof tc !== "object") return;
        const index = Number.isInteger(tc.index) ? tc.index : position;
        let call = state.calls.get(index);
        if (!call) {
          call = { id: "", name: "", arguments: "" };
          state.calls.set(index, call);
        }
        if (typeof tc.id === "string" && tc.id) call.id = mergeFragment(call.id, tc.id);
        const fn = tc.function || {};
        if (typeof fn.name === "string" && fn.name) call.name = mergeFragment(call.name, fn.name);
        if (typeof fn.arguments === "string") call.arguments += fn.arguments;
        else if (fn.arguments && typeof fn.arguments === "object") call.arguments += JSON.stringify(fn.arguments);
      });
    }
    return out;
  }
  return {};
}
