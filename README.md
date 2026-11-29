# Flash

Flash runs Cursor's agent on your own model accounts (Claude, OpenCode Go / DeepSeek, Google) through a local engine. Cursor stays the window you use; the Flash pill in the status bar is the switch and the control panel.

## Install (Windows)

You need [Cursor](https://cursor.com) and [Node.js](https://nodejs.org) 22.5 or newer (`winget install OpenJS.NodeJS.LTS`). Then, in PowerShell:

```powershell
irm https://github.com/xArmad/flash/releases/latest/download/install.ps1 | iex
```

Restart Cursor, click **Flash** in the status bar, sign in to your accounts and turn Flash on.

## Updates

Flash updates itself. The extension checks this repository's latest release at startup and every 6 hours, verifies every file against the release's SHA-256 manifest, and only then replaces anything. A running chat is never cut: the engine reloads once no chat is mid-turn. Run **Flash: Check for Updates** from the command palette to check now.

- Your accounts, logs and settings are never touched by an update.
- One bad download changes nothing; the previous version is kept for `node %LOCALAPPDATA%\Flash\bridge\flash-update.mjs --rollback`.

## What is in here

`bridge/` is the shipped code, published from the development repository on every change. The engine (`cursor-byok-desktop.exe`) is built from [cursor-byok](https://github.com/leookun/cursor-byok) (MIT, `bridge/licenses/cursor-byok.txt`) and attached to the releases.
