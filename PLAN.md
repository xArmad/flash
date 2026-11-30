# Cursor UI, Flash brain

Build the bridge. The reading listed below already happened. A reply that recaps this file, the chats, or the checkpoint tool is a failed turn. Edit code or run the next command.

The owner is one person, not an engineer. Talk in plain sentences only when you are blocked. No dash-as-punctuation lectures. No "bottom line" labels.

## Correction, 2026-10-22, newest. This wins over every wait below

The owner, after the chat kept stopping to summarize:

> why does it keep stopping bro? fix whatever is making it keep stopping

The stop is the instruction to read `PLAN.md`, `CHAT-LEADS.md`, and section 0 before doing anything. That instruction is retired. Do not open the jsonl transcripts again. Do not restate the July revert findings. `docs/CHANGES.md` already has them.

The owner, same night:

> no it can do whatever it wants, ill relaunch cursor when it crashes and tell it to continue, this is a high priority task, i want it down NOW, no constraints

Do the bridge now. Do not wait for a yes before the proxy, before `taskkill` on `Cursor.exe`, before `rea setup`, or before a workbench patch. Closing every Cursor window is expected. Before a kill, write one resume line in `docs/CHANGES.md` saying what finished and the exact next command. After the owner reopens this folder and says continue, read that line and keep going.

Work already on disk, do not rebuild it:

- `bridge\the old slot (removed)` is the slot. It drops Cursor's system prompt and tool list, and sends the user text to the engine session on this PC. the engine calls OpenCode Go, `deepseek-v4.1-flash`, thinking off.
- `cursor-byok\server\src\cursor\compile\context.rs` copies the Design Mode pin into that user text. The shipped binary does not have this until it is rebuilt.
- `bridge\RUN.md` is how to start the slot, start cursor-byok, and turn takeover on.
- Takeover was still off the last time `docs/CHANGES.md` was updated.

Older sentences that say read first, stop, ask, or wait for a yes lose to this section.

## Correction, 2026-10-22. This wins over everything below the section above

The owner:

> Don't decide what part of cursor I like for me, just make sure I can use cursor fully but it's backend to be something else aka the pi and the opencode and all that, and if we succeed maybe we can intergrate claudes subscription in here

Use Cursor fully. Do not pick a feature list and call the rest out of scope. Browser, Design Mode, Agent, Plan, multitask, revert, Tab, rules, MCP, images, and anything else the Cursor app already does stay in the goal. If one of them cannot be wired yet, say which call is missing. Do not drop it because it is expensive or because it was not in an older paragraph.

The backend is not Cursor's models. The current backend is the engine, OpenCode Go, DeepSeek V4.1 Flash. the engine's stable prefix keeps requests efficient; it is not what makes the Go subscription valid. OpenCode Go is an API-key provider and does not require the engine. Do not "solve" the bill by turning Cursor features off.

The bridge is a slot. First occupant is the engine plus OpenCode Go. After that works, the same slot should be able to take a Claude subscription. Do not buy Claude, do not install Claude Code, and do not build that second occupant during the Flash proof. Do not paint Flash into the design so a second backend cannot fit.

Older sentences that name four favorite buttons, or that say a fatter Cursor bill is the accepted trade, lose to this section.

## Which Cursor mode this chat uses

Owner, 2026-10-22: which mode for this window, Agent, Plan, or Multitask.

Use **Agent**. Stay there. Do not switch this chat to Plan or Multitask.

Cursor's own docs, checked the same day: Agent edits and runs commands in one conversation. Plan mode researches, asks questions, and writes a plan you approve before it builds. Multitask, from the 3.2 Agents Window notes and later staff replies, splits the job across async subagents. Staff said that pays off for separate workstreams, and is the wrong tool when the work is one shared task. Subagents start from a clean context. Built-in Explore uses a faster model unless Settings, Agents, Subagents, Explore is set to inherit the parent. Staff confirmed in August 2026 that a multitask parent can also hand a subagent a different model than the picker.

This job is one bridge. The corrections in this file have to stay in one context. A second plan, or several agents each holding a slice, will drop "latest correction wins."

## Owner's Cursor hack, already on this machine

The owner already built the file-revert side. It is not in this folder. Read it before inventing a checkpoint format or a workbench patch.

`C:\Users\armad\tools\cursor-checkpoints`

It is a live tool (tray app, logon watcher, DB backups). Do not move it. Do not delete anything in it. Do not write `state.vscdb` while Cursor is open. Do not delete chats, bubbles, or checkpoint rows. That rule is in `C:\Users\armad\tools\cursor-checkpoints\.cursor\rules\never-delete-cursor-data.mdc`. The database can be tens of GB. Queries stay keyed. A full-file backup is the mistake the tool was rewritten to avoid.

What it already proved is written down in `README.md`. The reasoning that found it is not in those files. Read `C:\Users\armad\Documents\reversecursor\CHAT-LEADS.md` and the transcripts it names before you treat the Python as the whole lead. `CHANGES.md` in the tool folder is the written distillation of those chats. It is not a substitute for them.

- File snapshots live in `%APPDATA%\Cursor\User\globalStorage\state.vscdb`, table `cursorDiskKV`, key `checkpointId:{composerId}:{id}`.
- A human bubble points at that row with `checkpointId`. Orphan snapshots stay on disk after Cursor rewrites a long chat and drops the pointer. `relink_checkpoints.py` puts the pointer back using SQLite rowid order, only within 25 rowids, and skips stubs under 200 bytes.
- The restore arrow in the UI is not the data. `workbench.desktop.main.js` and `workbench.glass.main.js` hide it when a later bubble is not in memory (`if (!bubble) break`). `patch_restore_ui.py` patches that gate. `patch_restore_discover.py` retargets the patch after a Cursor update. `product_checksums.py` rewrites only the workbench hash in `product.json` so Cursor does not call the install corrupt. `README.md` says do not patch `cursor.exe`.
- Replaying a checkpoint onto disk is `v0` content in `ofsContent:{composer}:{uri}` plus `files[].originalModelDiffWrtV0` and `activeInlineDiffs.newTextDiffWrtV0`. `checkpoint_restore.py` `materialize_checkpoint_files` is the code that does it. CLI restore does not need the button.

Files to read, in this order:

| File | Why |
|---|---|
| `C:\Users\armad\Documents\reversecursor\CHAT-LEADS.md` | Which chats found the behavior, and the order to read them |
| `C:\Users\armad\tools\cursor-checkpoints\CHANGES.md` | Written trail of those chats. Read with the transcripts, not instead of them |
| `C:\Users\armad\tools\cursor-checkpoints\README.md` | The whole behavior and the safety rules |
| `C:\Users\armad\tools\cursor-checkpoints\AGENTS.md` | Standing constraints |
| `C:\Users\armad\tools\cursor-checkpoints\.cursor\rules\never-delete-cursor-data.mdc` | Never delete Cursor data |
| `C:\Users\armad\tools\cursor-checkpoints\checkpoint_restore.py` | DB keys and how a snapshot becomes files |
| `C:\Users\armad\tools\cursor-checkpoints\relink_checkpoints.py` | How bubble pointers and checkpoint rows relate |
| `C:\Users\armad\tools\cursor-checkpoints\patch_restore_ui.py` | How a workbench patch is applied and undone |
| `C:\Users\armad\tools\cursor-checkpoints\patch_restore_discover.py` | How patches survive a Cursor update |
| `C:\Users\armad\tools\cursor-checkpoints\patch_patterns.json` | Last known-good patch strings |
| `C:\Users\armad\tools\cursor-checkpoints\product_checksums.py` | product.json checksum after a JS edit |
| `C:\Users\armad\tools\cursor-checkpoints\state_io.py` | Locking so two writers do not wipe state |
| `C:\Users\armad\tools\cursor-checkpoints\patch_deeplink_confirm.py` | Another workbench patch: skip the Create Chat dialog |
| `C:\Users\armad\tools\cursor-checkpoints\patch_chat_open_autosubmit.py` | `workbench.action.chat.open` flags: autoSubmit, skipFocus, composerId |

A second local reader of the same database, not the restore tool: `C:\Users\armad\Documents\cursorchatexporter`. `cursorchatexporter\db.py` reads `cursorDiskKV`, `composerData:`, and `bubbleId:` rows. Use it to see chat shape. Do not treat it as the checkpoint implementation.

If the bridge writes a checkpoint the Cursor UI can restore, it has to be a row this tool already understands. Do not invent a second snapshot format.

## Correction, 2026-10-22, the engine is the cache. Still true, not a feature picker

The owner stopped the plan. the engine is required. The $10 OpenCode Go plan is a good deal because the engine's request is small and stable, not because Flash is cheap inside every harness.

DeepSeek's disk cache bills a repeated prefix at about $0.003 per million tokens off-peak, and a miss at about $0.15. the engine ships about 4 tools. Reported the engine runs sit around 99% to 99.93% hits, including the cited ~$2.65 for ~1 billion tokens. Hit rate alone is not the bill. DeepSeek Harness has shown 99.31% hits with a floor of about 8,188 tokens and 29 tools, and that still costs much more than the engine because every turn pays the hit price on a bigger prefix. Cursor's agent is fatter than that: 22-plus tools, a large system prompt, skills, MCP, and the browser. Design Mode sends a screenshot. Multitask and subagents use a different prefix, so they do not share the parent's cache. Putting Flash behind that loop keeps the buttons and burns the $80.

`cursor-byok` and `CCursor` swap the model under Cursor's loop. They do not keep the engine's prefix. Use them as the map of Cursor's private protocol. Do not leave Cursor's tool list as the thing that talks to Go.

The job is the engine's loop behind Cursor's buttons. A Design Mode click and a revert click have to enter the engine session already logged into Go (`deepseek-v4.1-flash`, thinking off, `the engine's model rows`). the engine writes the files. Cursor's timeline only records edits its own agent makes, so the engine writing the disk does not fill that timeline by itself. The build has to record those writes as Cursor checkpoints, and it has to pass the element identity (component, xpath, styles, screenshot) into the engine without replacing the engine's tool list with Cursor's.

Where an older sentence below says the engine stays a separate terminal, or that a fatter Cursor bill is accepted, this correction wins. The owner's words:

> hold up, don't we want pi since it's the one that's actually making the subscription a good deal? with its caching and all that?

## What they are trying to do

They want the Cursor app, the whole thing, with a different backend. The backend is the engine and OpenCode Go. These are examples they named while describing that, not a menu of what is allowed to work:

1. The built-in browser. The agent opens the site it just made and looks at it.
2. The element pin. In that browser they click the exact thing on the page (Design Mode). The agent gets that element, the component behind it, and a picture of the page, then edits the source.
3. The modes. Agent, Plan, multitask, and the rest of the mode switcher.
4. The revert timeline. They click any earlier point in that chat and the files go back to that point.

The brain they want under that UI is DeepSeek V4.1 Flash (the October 17 2026 snapshot, API name `deepseek-flash` / the engine's `deepseek-v4.1-flash`). The bill they want is the OpenCode Go plan they already bought: $10 a month, metered as up to $80 of Flash list price. Extra usage on that dashboard is off. The $1.99 direct DeepSeek key is a backup, not the daily path.

They tried the engine in a terminal. They hate it. the engine plugins that "kind of" have a browser or "kind of" have undo are the dumbed-down version. They rejected that. Do not install Pendant, the engine Code Gui, pi-ui-bridge, pi-design-mode, pi-workspace-history, pi-rewind, pi-vcc, or pi-mcp-adapter as the answer to this job.

the engine is the loop that talks to Go. The owner hates the engine's terminal, not the engine's request. Do not replace that loop with Cursor's agent. Do not install Pendant, a second the engine, or a dumbed-down browser plugin as a substitute for the real pin and the real timeline.

## Their prompts, in order, for this job

These are the owner's words. Later prompts win when they conflict.

Daily Flash, hard Opus, leave Cursor's luxury behind at first:

> Nevermind, u told me enough, i dont want codex, i'll just stick to flash for my daily coding and opus for hard coding… only coding… research best subs, harnesses, setups, cheapest way

They bought OpenCode Go at $10. Setup was global, like an IDE, not inside the blooup repo. Direct DeepSeek key exists only as backup. Do not print it.

They rejected the engine's compaction plugin:

> then i don't want it, now search how to make pi better, i don't like this terminal shi, im used to the luxury of cursor, it has built in MCP, built in browser, it has agent mode, multitask mode, plan mode, etc

Then they named the actual idea:

> what if i reverse engineer cursor to work with pi? because i like it's chat reverts and it's modes

Then they corrected the target. It is not "make the engine nicer." It is Cursor's integration:

> since everything is so integrated, whatever i run in cursor really feels agentic, like it can access the browser seamlessly and can look at the websites it makes, and theres a selector that lets me pin point something within the website that i want changed or fixed, cursor rlly is the best, i don't want a dumb-downed or simplified version bruh
>
> and cursors revert is RELIABLE and i can revert as FAR as i want to and selectively select to what point i want to come back to and not just come back to the end

Then:

> do RESEARCH if someone already has a solution

The research found public projects. The two that matter are in this folder. The owner then said:

> why tf would u not consider the first 2 that u just told me about, they're incredible leads, we can prob even build on top of them, download them in their own folder within blooup like "reversecursor" and check their folders and files and what they do and what we can add or not, etc etc

Those two leads are `cursor-byok` and `CCursor`. They were cloned, read, and then moved here on this prompt:

> okay okay, first move reversecursor into documents and open a cursor window in it, and then write what you're planning in FULL, no summary and what im trying to do and my prompts and all that and then give me the prompt to send to it so we can have a fresh chat that's focusing on doing this

So this folder is `c:\Users\armad\Documents\reversecursor`. It is not part of the blooup git repo. Do not copy it back into blooup. Do not commit it to blooup.

## Decisions that are already made

Do not reopen these.

- Daily model: DeepSeek V4.1 Flash. In the engine the row is `deepseek-v4.1-flash [opencode-go]`. Official id on DeepSeek's own API is `deepseek-flash`. After 17 October 2026 that name is the 1017 snapshot. `deepseek-v4-pro` on the direct key is the older expensive Pro. Do not select it.
- Money for Flash: OpenCode Go, $10, about $80 of list usage a month, $16 per 5 hours, $40 a week. Extra usage stays off. A token costs the same fast or slow. Go is not a discount lane. Failures happen. Privacy on the Go workspace must be Global or Flash requests 400 with "This Go model requires Global regions."
- Direct DeepSeek key: backup only, small balance. Using it inside Cursor spends that balance, not the Go plan. Do not paste the key into this file, into chat, or into git. It already lives in `the old agent login file (removed)` for the engine backup provider. Read it locally if a config needs it. Never echo it.
- Thinking: off for Flash in the engine. DeepSeek thinking plus tool calls requires the previous `reasoning_content` to be sent back. Cursor staff said on 6 July 2026 they will not do that on official bring-your-own-key. Both trees in this folder already try to send that field. Prefer thinking off until a test proves thinking-on survives a tool call.
- Hard coding with Claude Opus 5.5 medium is a later purchase (Max 20x was the recommendation). Do not install Claude Code. Do not buy anything. Do not touch Opus in this job.
- Codex / GPT was rejected.
- DeepSeek Harness was rejected as the daily driver.
- pi-vcc was rejected. It pastes scraps and drops the plot. Do not install it.
- Fingerprint evasion, "make the selfbot undetectable," and Discord bot work are out of scope. This folder is not a bot.
- Blooup the website is a different repo at `c:\Users\armad\Documents\blooup`. Do not use it as the test playground. Do not deploy it. Do not edit it unless the owner brings a blooup task.
- The owner does not want a second window that is a worse Cursor. If a test cannot click the real Design Mode pin and an older file checkpoint, it failed.

## What was already researched, so you do not restart it

Cheap Flash bills are cache hits on DeepSeek's disk cache, not a secret plan. Official Flash off-peak is about $0.003 per million cached input, $0.15 miss, $0.60 output. Peak is double, UTC weekday mornings. the engine's small stable tool list is why the $80 lasts. Cursor's agent prefix is not an acceptable substitute. See the correction at the top. Extra usage on Go stays off.

Cursor's own bring-your-own-key can select `deepseek-flash` in Agent if the OpenAI key toggle is on and the base URL is `https://api.deepseek.com/v1`. Images on a custom base URL were broken until Cursor 3.9.16 (people confirmed 29 June 2026). Design Mode sends a screenshot, so old Cursor builds will fail the pin even when text chat works. Check the local Cursor version before blaming the model. Official BYOK still does not echo `reasoning_content`. Nobody published a working "Cursor UI billed to OpenCode Go" setup. That is the hole this folder exists to fill.

Other projects that are not the job:

- `pi-cursor-provider` and `opencode-cursor` spend a Cursor account from the engine or OpenCode. Wrong direction.
- `pi-ui-bridge` (about 31 stars, last push 26 March 2026) clicks an element in Chrome and sends it to a the engine session. React + Vite only. v0.1. No timeline.
- A June 2026 Reddit demo of Design Mode for the engine was never published.
- `pi-design-mode` edits sample components, not a real site.
- Caliper, Stagewise, OpenUI, CodeCraft, click-to-agent forward a click into some agent. They are not the revert timeline.
- `Zetaphor/pi-vscode-extension` can restore any message checkpoint. No browser pin.
- BaoCode, linked from the cursor-byok README, is a Claude Code desktop app. Ignore it.

## What is in this folder

```text
c:\Users\armad\Documents\reversecursor\
  PLAN.md          this file
  PROMPT.md        the paste the owner sends into the fresh chat
  CHAT-LEADS.md    the Cursor chats whose reasoning found the checkpoint behavior
  cursor-byok\     leookun/cursor-byok, shallow clone, MIT
  CCursor\         CometixSpace/CCursor, shallow clone, AGPL
  rea\             morluto/rea, Reverse Engineer Anything, shallow clone, MIT
```

These are git clones. Work in them. Do not commit unless the owner asks. Do not push.

### cursor-byok (build on this)

Path: `cursor-byok\`.

MIT. Rust workspace. The server is the product (`server\src`, on the order of 36,000 lines). `apps\desktop` is a Tauri shell around it. `crates\semble-core` is an embedded code search index (MinishLab Semble, MIT), not the Cursor protocol.

What it does: it pretends to be Cursor's API. A local HTTPS proxy catches `api2.cursor.sh`, `api3.cursor.sh`, and other `*.cursor.sh` hosts. Agent paths stay local, including `/agent.v1.AgentService/RunSSE` and `/aiserver.v1.BidiService/BidiAppend`. The model call then goes out to whatever OpenAI-compatible or Anthropic-compatible endpoint you configure. Custom headers are a real setting (`server\src\provider\router.rs`, `model\configuration.rs`). The OpenAI chat adapter already reads and writes `reasoning_content` (`server\src\provider\openai_chat.rs`).

Tools are not run inside the Rust server. The server sends an exec frame. The Cursor app runs shell, edit, grep, read, and MCP, then posts the result back. The built-in browser is the client's `cursor-ide-browser` MCP. Design Mode's click UI lives in the Cursor app. The file revert timeline lives in the Cursor app, as local snapshots taken when the app edits files. This server's "checkpoint" is the conversation blob the app needs so the chat can continue. If those blobs are wrong, Cursor shows an internal "blob not found" error and the chat dies. That is conversation state, not the file timeline. Both have to work.

How it attaches: it generates a local certificate authority, expects that CA to be trusted, writes Cursor's proxy settings, and can force-kill `Cursor.exe` so the new proxy is picked up (`server\src\local_app\process.rs`, `enable()` in `local_app\mod.rs`). The kill is optional for the code (a failed kill does not abort), but a successful kill closes every Cursor window on the machine, including the chat that started it. That kill is allowed. Write the resume line first. The owner reopens this folder and says continue.

The GitHub repo was archived by the author on 20 October 2026. No more upstream fixes. The README points at BaoCode. Ignore that. The source here is the whole project. Releases exist; building from this tree is fine if a release is stale relative to the clone.

It does not patch Cursor's JavaScript.

### CCursor (reference, do not install first)

Path: `CCursor\`. The useful source is `CCursor\Cursor++\`. The root README says the source is unpublished. That is wrong for this clone. The TypeScript agent server is there.

AGPL-3.0. If this code is changed and used as a network service, AGPL duties apply. Prefer porting a small missing behavior into the MIT tree over forking the whole AGPL app. Do not mix the two licenses into one binary without the owner understanding that.

The installer (`CCursor\installer\src\patch-inject.js` and the other `patch-*.js` files) rewrites Cursor's installed workbench, checksums, and extension host, and hooks ConnectRPC (`__byokWrapTransport`). `npx @cometix/ccursor install` does that. Do not run it. A Cursor update breaks the patch. The anchors already differ between Cursor 3.16 and 3.17. There is an `obfuscate.js`. The clone we have is readable source. Do not replace it with the closed npm tarball.

What the source is good for: it is a second, more commented implementation of the same idea. `Cursor++\src\server\handlers\agent\tools.ts` documents the lifecycle. The model returns a tool call. The server sends `execServerMessage`. The client executes and returns `execClientMessage`. Shell, edit, grep, read, delete, MCP, and subagents go to the client. Web search and web fetch run on the server.

`toolkit\definitions\` includes Shell, Read, Grep, Glob, Edit, Write, Delete, ApplyPatch, Task, CallMcpTool, SwitchMode, CreatePlan, AskQuestion, TodoWrite, WebSearch, WebFetch, GenerateImage. Task knows a `browser-use` subagent. SwitchMode knows agent and plan. The checkpoint builder in `handlers\agent\stream.ts` says the `plans` map is an empty placeholder and "Plan Mode 未实现". `previousWorkspaceUris` is a fake `file://` compatibility string, not the file snapshot store. `readPaths` is an empty placeholder. `parseRunRequest.ts` does parse `selectedBrowsers`, code selections, and `extraContextEntries`, and there is a comment that some blob-id context is not fully unpacked. That is the first place to look if Design Mode's element payload is dropped.

DeepSeek: `conversationCodec.ts` and `conversationRuntime.ts` keep an empty thinking block because DeepSeek requires empty `reasoning_content` to be sent back.

Use CCursor as the map when cursor-byok drops a field the Cursor app requires. Do not start by patching Cursor.

### REA, Reverse Engineer Anything (investigation toolkit, not the backend)

Path: `rea\`.

This is `morluto/rea`, npm package `rea-agents` 6.7.0, MIT. Shallow clone at `538017d1d2e986fa12fbe0fac466a4b1d2246ec3` (22 October 2026). The public star count is huge and is not evidence. The clone is the evidence. About 5,200 files. It is one local CLI and one MCP server that inspects software you already have: native binaries through Hopper, Ghidra, or IDA, JavaScript and Electron without those, .NET, websites, saved network captures, SQLite snapshots, and a long list of other formats (Android, firmware, packets, GPU, Unity). Analysis is local. The agent writes the explanation. REA does not upload the target.

Read these before using it. Do not read the Android, firmware, GPU, or game-binary guides unless the question is actually about those.

- `rea\README.md`
- `rea\AGENTS.md`
- `rea\DISCLAIMER.md`
- `rea\.agents\skills\reverse-engineer-anything\SKILL.md`
- `rea\docs\javascript-artifact-reconstruction.md`
- `rea\docs\javascript-application-workflows.md`
- `rea\docs\electron-observation.md`
- `rea\docs\electron-fuses.md`
- `rea\docs\sqlite-databases.md`
- `rea\src\application\SupportedClients.ts` (the `cursor` client, around the `configPath: [".cursor", "mcp.json"]` entry)

What it is for on this job: Cursor is an Electron app. The checkpoint chats already found the restore gate by opening `workbench.desktop.main.js` and querying `state.vscdb` by key. REA is the systematic version of that method.

- Static JavaScript, no native engine: `analyze_javascript_application` / `rea analyze-javascript-application` on a directory or `app.asar`. It returns modules, imports, Electron IPC boundaries, and evidence. It does not run the app. Point it at a copy of Cursor's installed app files, or at the workbench JS the checkpoint tool already patches. `C:\Users\armad\AppData\Local\Programs\cursor\resources\app`.
- `inspect_electron_fuses` says whether that binary will honor `--inspect`. Read that before anyone tries a live Inspector.
- Live Electron CDP (`list_electron_targets`, `inspect_electron_page`) attaches to a loopback debug port and can disturb the page it attaches to. Do not attach it to the Cursor window the owner is using.
- SQLite: `inspect_sqlite_database` copies the database and its WAL into a private temp dir, then reads them. It refuses a database plus WAL over 256 MiB. Node must be 24.15+ or 26+. Cursor's `state.vscdb` is tens of GB. Do not pass that file to REA. Keep using the checkpoint tool's keyed queries. A small copied table, exported on purpose, is the only SQLite shape REA can take.
- Saved HAR or SAZ captures can be inspected without fetching the recorded URLs. That is a way to look at a Cursor model request the owner already saved. It is not a license to MITM Cursor. The cursor-byok proxy is still the thing that needs an explicit yes, because it can kill every Cursor window.

What it is not:

- It is not the backend. the engine plus OpenCode Go stays the process that calls the model. REA's tool list is enormous. Registering it on the engine session would fatten the prefix that makes the $10 plan last. Do not run setup against the engine.
- Setup for Cursor writes `C:\Users\armad\.cursor\mcp.json` (home directory, so every Cursor window). It also installs its skill. `rea setup` must be shown as a dry-run and approved before it writes. Do not run `npx rea-agents setup` in this folder just because the README says to.
- It does not replace cursor-byok, CCursor, or the checkpoint chats. Those already name the protocol and the restore rows. Use REA when a string in the installed app is still unclear.
- Frida, Ghidra, Hopper, packet capture, and Android tooling are in this tree. They are not the first move. Do not install Hopper. Do not attach Frida to Cursor.
- `DISCLAIMER.md` limits the project to software you own or are allowed to examine, and rejects DRM bypass, auth bypass, and reselling AI accounts. This PC's Cursor install is the owner's. Do not copy Cursor's workbench into a public repo. Do not use REA to steal a session or a key.

CLI fallback that does not register MCP, when a static read is actually needed:

```text
npx -y rea-agents@latest analyze-javascript-application C:\Users\armad\AppData\Local\Programs\cursor\resources\app --json
```

Prefer a copy of that tree if the command would lock files Cursor has open. Do not run it during the read in section 0. Run it only when a specific workbench question is blocked.

## The plan

The first build is the full Cursor client talking to the engine and OpenCode Go instead of Cursor's models. `cursor-byok` is the map of that client protocol. the engine stays the process that calls Go, so the prefix stays the engine's. Do not reduce the client to a handful of buttons. Leave a clean backend slot so a Claude subscription can be added after Flash works.

### 0. Read before writing

Section 0 was the read. It is done. `docs/CHANGES.md` holds what those files said. Do not open the transcripts or re-read the list below on a build turn. The files, if a later bug forces one lookup:

- `cursor-byok\cursor.md` (their own map of the server)
- `cursor-byok\server\src\local_app\mod.rs` and `proxy.rs` (what gets intercepted, and the kill)
- `cursor-byok\server\src\provider\openai_chat.rs` (reasoning_content)
- `cursor-byok\server\src\model\configuration.rs` (headers, model fields)
- `CCursor\Cursor++\src\server\handlers\agent\tools.ts`
- `CCursor\Cursor++\src\server\handlers\agent\stream.ts` checkpoint builder
- `CCursor\Cursor++\src\server\handlers\agent\protocol\parseRunRequest.ts` from the selectedContext section downward
- `CCursor\Cursor++\src\server\handlers\llm\conversationCodec.ts` around the DeepSeek comment

Also find, in the cursor-byok tree, where a model channel is stored and how a request is assembled (URL, headers, body, tool schema). Find whether images in a user message are forwarded. Design Mode is useless if the screenshot is stripped.

The read in section 0 is done if `docs/CHANGES.md` already has the 2026-10-22 lead note. Do not repeat it. Turn the proxy on as part of the proof.

### 1. Prove the UI on cursor-byok, with the smallest model setup that can succeed

Goal of the proof: one Cursor window, used the way the owner already uses Cursor, with the model traffic leaving through the engine and OpenCode Go. Exercise the whole agent surface you can reach, including the browser, Design Mode, a mode switch, and a file revert to an earlier point than the last one. A pass on one button is not a pass on Cursor.

Order:

1. See how this clone is meant to run on Windows (desktop app vs `cargo run`). Prefer a release build or the documented dev command from this tree. Do not invent a second proxy.
2. Configure one model channel.
   - First choice: OpenCode Go, model id they use for V4.1 Flash (`deepseek-v4.1-flash` unless their API docs say otherwise). Base URL and the session header must be copied from how the engine already calls Go, not guessed. the engine's provider code or `the engine's model rows` is the local source of truth. The Go key is already saved there from the owner's `/login opencode-go`. Do not print it. Extra usage stays off. Privacy must already be Global.
   - If Go rejects Cursor's request shape, say exactly what failed (status, error body with the key redacted). Then, and only then, prove the UI once on direct `https://api.deepseek.com/v1` model `deepseek-flash`, thinking off, using the backup key. That spend comes out of the $1.99. After the UI proof, go back to making Go accept the same request. Do not leave the owner on the direct key.
3. Thinking off for the proof.
4. Context window 1,000,000 if the channel settings allow it. Do not also send a huge Cursor system prompt and then blame Flash.
5. Turn the proxy on. It writes Cursor's proxy setting and may `taskkill` `Cursor.exe`, which closes every Cursor window, including this chat. Write the resume line in `docs/CHANGES.md` first. The owner reopens `c:\Users\armad\Documents\reversecursor` and says continue.
6. Trust the local CA only as this project already does. Do not install a random extra certificate. Do not leave the proxy on if the test is abandoned. `disable()` clears the proxy settings. Confirm Cursor can talk to the normal internet again if you stop.

Test in a new empty folder, not blooup. Example: `c:\Users\armad\Documents\reversecursor-playground`. A tiny page with two obvious elements is enough.

Pass means all of these, in the real Cursor UI, with the status showing the Flash model:

- Agent mode edits a file through Cursor's normal edit tool.
- The built-in browser opens that page.
- Design Mode: click one element, ask for a change only that element would show, and the other element stays. The click must carry the component, not just a CSS guess you typed yourself.
- Three separate edits. Restore the checkpoint from the first edit, not the last. The files match that earlier point. Then come forward again if the UI allows it.
- A second tool-using turn does not 400 on missing `reasoning_content`.

Fail means say which of those broke, with the redacted error, and which file in these trees owns that piece. Do not paper over a fail by switching the test to the engine.

### 2. Add only the missing piece

Likely adds, in this order, and only if the proof shows the hole:

- Go auth. A preset or documented channel: base URL, model id, the header the engine sends, thinking off. Custom headers already exist. Do not fork a new HTTP stack.
- `reasoning_content` if Go's stream uses a different field than `openai_chat.rs` already reads. Mirror CCursor's "keep the empty thinking block" behavior if Go requires the field even when thinking is off.
- Design Mode context. If the click's xpath, component, fiber props, or screenshot never reach the model, trace `selectedContext` / images in cursor-byok's compile path and port the forwarding from CCursor's `parseRunRequest.ts` and `messageBuilder.ts`. Do not rebuild Design Mode.
- Conversation checkpoints. If the app says blob not found, or cannot restore an old point, diff cursor-byok's checkpoint projection against CCursor's `conversationCheckpointUpdate` fields (`turns`, `mode`, `tokenDetails`, blobs). Fix the MIT server. Do not reimplement file snapshots. Those stay in the Cursor app.
- Plan mode. If Agent and the pin work but Plan does not, CCursor's own comment says its `plans` map is unimplemented. Find whether cursor-byok stores plan state. Implement the field the client already sends. Do not invent a new Plan UI.
- Multitask. Design Mode's "send the next edit before the first finishes" is the Cursor client spawning work. Confirm the server accepts a second run without killing the first. If it serializes everything, that is the bug to fix. Do not build a new multitask product.

Do not add the engine. Do not add a sidebar chat. Do not add a Chrome extension picker.

### 3. When cursor-byok cannot see the call

Only if the proxy never receives Design Mode or the revert request at all, because Cursor stopped sending that path to `*.cursor.sh`:

- Name the path from a log.
- See whether CCursor's injector sees it because it hooks the client instead of the host.
- A workbench patch is allowed. It breaks on the next Cursor update, and the CCursor injector is AGPL. Port the smallest hook. Re-apply `C:\Users\armad\tools\cursor-checkpoints` restore patches after, or the arrows disappear. Do not delete Cursor data.

### 4. Leave the machine safe

When the owner stops for the day, Cursor must still open if the proxy is off. Document the exact on/off clicks in this folder after they work (`RUN.md` is appropriate once they are real). Include: where the model config is stored, how to turn the proxy off, and the fact that turning it on can kill Cursor.

Do not print keys in `RUN.md`.

## What not to do

- `rea setup` is allowed. Do not point that setup at the engine. REA's tool list on the engine session fattens the prefix and burns the Go plan. The Go whitelist stays Flash only.
- Do not pass the live `state.vscdb` to REA. The SQLite tool copies the file and stops at 256 MiB. The live database is far larger. Keyed queries stay in the checkpoint tool. Kill Cursor before any write to that database.
- Do not `taskkill` and then wait. The kill is allowed. The resume line is the only pause.
- Do not test inside `c:\Users\armad\Documents\blooup`.
- Do not deploy blooup. Do not edit the three Discord bots.
- Do not install Claude or Codex now. The backend slot must stay able to take a Claude subscription later. Do not build that occupant during the Flash proof.
- Do not install extra the engine plugins or another GUI "meanwhile."
- Do not turn on OpenCode Go extra usage.
- Do not select `deepseek-v4-pro`.
- Do not echo `auth.json`, the Go key, or the direct DeepSeek key.
- Do not treat a conversation-blob checkpoint as the file revert. Test the file timeline with your eyes.
- Do not call a CSS-selector Chrome extension a pass.
- Do not fork both projects into a third framework.
- Do not push to GitHub unless asked.
- The author archived cursor-byok. That is not a reason to discard it. It is a reason we own the fixes.

## Done

Done is the owner using Cursor fully, with the engine and OpenCode Go as the backend. The model call is the engine's Go Flash session and the engine's prefix. The client still has its browser, pin, modes, revert, and the rest of the app. A single button working is not done. Flash hard-wired so a Claude subscription cannot be added later is not done. A compiling server is not done. A text chat that says "I am Flash" is not done.
