# Flash

Flash runs Cursor's agent on your own model accounts (Claude, OpenCode Go / DeepSeek, Google) through a local engine. Cursor stays the window you use; the Flash pill in the status bar is the switch and the control panel.

This repository is the whole of Flash: `bridge/` (the provider host, the Cursor extension, the updater), `cursor-byok/` (the engine's full Rust and web source), the proofs that check them, and the change log (`docs/CHANGES.md`). Every line was written by AI agents. Nothing is hidden or built from source that is not here.

## Install (Windows)

You need [Cursor](https://cursor.com) and [Node.js](https://nodejs.org) 22.5 or newer (`winget install OpenJS.NodeJS.LTS`). Then, in PowerShell:

```powershell
irm https://github.com/xArmad/flash/releases/latest/download/install.ps1 | iex
```

Restart Cursor, click **Flash** in the status bar, sign in to your accounts and turn Flash on.

## Updates

Every change pushed here is built by GitHub Actions (`.github/workflows/release.yml`): the engine is compiled from `cursor-byok/`, the shipped files are gated (credential scan, undefined names, the update proof) and published as a release. Every installed Flash checks for the latest release at startup and every 6 hours, verifies every file against the release's SHA-256 manifest, and only then replaces anything. A running chat is never cut: the engine reloads once no chat is mid-turn. **Flash: Check for Updates** in the command palette checks now.

- Your accounts, logs and settings are never touched by an update.
- One bad download changes nothing; the previous version is kept for `node %LOCALAPPDATA%\Flash\bridge\flash-update.mjs --rollback`.

## Google accounts

Google sign-in uses a Google desktop OAuth client, and its secret is not published here. Bring your own (the one the Antigravity desktop app uses works) as `bridge/google-client.json`:

```json
{ "client_id": "....apps.googleusercontent.com", "client_secret": "GOCSPX-..." }
```

or set `FLASH_GOOGLE_CLIENT_ID` and `FLASH_GOOGLE_CLIENT_SECRET`. Updates never touch that file.

## Credits

The engine is built on [cursor-byok](https://github.com/leookun/cursor-byok) by leookun (MIT, `cursor-byok/LICENSE`).
