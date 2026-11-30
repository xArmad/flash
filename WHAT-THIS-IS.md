# What this is

Cursor stays the window you open. The model behind the agent is not a Cursor cloud model. A local proxy sits in front of Cursor. Agent work currently goes through the engine, then the OpenCode Go subscription, then `deepseek-v4.1-flash`. the engine is a replaceable model-side harness: OpenCode Go is an API-key provider and does not require it.

You still use Cursor: the chat, the tools, revert, Cmd-K, the editor. The bill for that agent work is the Go allowance, not a Cursor model charge. Off-peak, Flash is $0.15 per million new tokens, $0.003 per million tokens Go already remembers, and $0.60 per million tokens the model writes. Peak hours (weekdays 8–11pm and 1–5am Central) double those prices. The monthly allowance is $80 on Go and $160 on Go Plus.

The other file, `CHAT-TRANSCRIPT.md`, sits next to this one in the project folder. It is this chat copied out in order. It is not a recap.

## How a message moves

1. Cursor starts already pointed at the local proxy, `http://127.0.0.1:54370`, when the switch is on.
2. The proxy is `cursor-byok`. It accepts Cursor's agent calls and hands the work to the slot on port 8766.
3. The slot runs the engine with the bridge in `bridge/the removed the engine bridge`. the engine calls OpenCode Go. Go runs `deepseek-v4.1-flash`.
4. When the model asks for a tool, the bridge runs that tool inside Cursor (read, edit, shell, search, and the rest) and sends the result back.

Thinking stays off unless you pick low, high, or max on the effort control. Fast is gone from the picker. The effort choices are off, low, high, and max.

## The switch

The status-bar pill labeled Flash is the only switch. It opens the controls: on or off, which Claude account the next chat uses, and the OpenCode Go key. When Flash is on, opening Cursor starts the engine from that same extension. There is no tray app and no sign-in startup entry.

Turning Flash off clears the proxy setting for the next launch. The window that is already open keeps the route it started with until you open Cursor again. The switch does not close Cursor.

## What the agent can do

The Cursor tools stay. The model calls them under the names the DeepSeek harness uses for the shared ones (`read`, `write`, `edit`, `grep`, `glob`, `web_search`, `web_fetch`, `bash`). Cursor still executes them.

Covered and checked, in plain terms:

- Agent chat streams live. Stop cuts the real generation. Effort streams when it is on.
- File tools, search, shell, delete, lints, web search, web fetch, notebook edit, todos, plan, question, MCP, patch, directory listing, shell stdin, and wait-for-shell.
- Ask and Plan block tools that would change files. Debug and Agent can change files.
- A live chat cannot restart or stop the engine that is serving it, swap the proxy, reload the window, or turn the switch off. The attempt comes back as a refused tool result, so the reply survives. The owner restarts from a plain PowerShell window or the Flash panel.
- Revert and unrevert, including a second chat editing the same files after a revert.
- Rewinding the chat starts a fresh the engine memory so it does not keep talking about the cut branch.
- Cmd-K inline edit goes through the same route.
- Design Mode can send the selected element through. The pen button itself is not on the empty Agents home screen.
- Generate Image draws a picture of the description (color, shape, short caption). There is no diffusion model on this route.
- Voice transcription uses the Windows speech recognizer on the audio you send.
- Git blame runs git blame. Set Active Branch does not check out a branch. Apply Agent Diff returns an error and does not write files. Fetch Cloud Agent Data returns an error because this route has no cloud agents.
- Tab completion stays Cursor's own tab service. It is not Flash.

The day-by-day list of each of those, with the proof next to it, is `docs/FULL-CURSOR-PORT.md`. The reason for each change is `docs/CHANGES.md`.

## What we changed so the model works better

These are changes to what the model reads back, taken from the DeepSeek harness source that is checked out in `deepseek-harness` (commit `687f282`). The route did not switch over to the `dsh` program. Cursor's tools were not replaced by the harness's three-tool preset. On 2026-11-12 the published `dsh` CLI was run headless in a controlled A/B; both it and Flash passed the fixture, and the live route remains the engine because replacing Cursor's tool execution is a separate port (see `docs/AB-DSH-VS-FLASH.md`).

- Instructions for how to use tools sit in the system prompt. They are not pasted again on every message. They do not tell the model what name to call itself.
- A file has to be read before it is overwritten or edited.
- A read comes back with line numbers. The `N: ` prefix is not part of the file. A read stops at 2000 lines, 2000 characters on one line, or 50 KiB, and the footer names the next line to read. A short file still says how many lines it has.
- A successful edit comes back as one sentence, not a diff that can be cut off in the middle. An empty search string, or a search string that matches the replacement, is refused before the edit runs.
- A shell result drops the Visual Studio PowerShell login banner. A long result keeps the last 16,000 characters. A command that exits with a code other than zero is marked failed and ends with `[exit code: N]`.

the engine's own extensions still load. The DeepSeek cache extension was already installed. It records cache numbers. It is not what writes the tool rules, and it is not what creates DeepSeek's cache.

## What we left alone on purpose

- Default thinking stays off. Turning it on is the effort control, not a hidden change.
- No sentence was added to make the model announce a name.
- Harness request headers, session-log upload, and the DeepSeek Files API were not copied onto the Go request. Traffic goes to OpenCode Go.
- Tool order was not shuffled. Mid-chat hiding of tools was not turned on. A fake exit code is not invented when the result has none.
- `enable()` is not used. That path closes Cursor. The proxy binary is swapped by stopping only `cursor-byok-desktop`, copying the new exe, and letting the switch start it again.
