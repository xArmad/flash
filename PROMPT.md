Build the bridge. Do not summarize PLAN.md, CHAT-LEADS.md, or the old chats. That reading is done. A recap is a failed turn.

Already on disk. Finish it. Do not rewrite it from scratch.

- bridge/the old slot (removed) drops Cursor's system prompt and tool list and sends the user text to the engine. the engine calls OpenCode Go, deepseek-v4.1-flash, thinking off.
- cursor-byok/server/src/cursor/compile/context.rs copies the Design Mode pin into that text. Rebuild the binary so the running app has it.
- bridge/RUN.md is the start order. Takeover is still off.

Turn takeover on and prove one Cursor agent turn reaches the engine. You may kill Cursor. Write one resume line in docs/CHANGES.md before a kill. I will relaunch and say continue.

Do not print keys. Do not delete state.vscdb. Do not send Cursor's tool list to OpenCode Go. Do not call any Go model except deepseek-v4.1-flash. Stay in Agent mode.
