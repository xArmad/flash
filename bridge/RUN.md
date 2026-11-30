# Run the bridge

The Cursor app stays. The model call goes to the the engine slot on this machine. the engine calls OpenCode Go with DeepSeek V4.1 Flash and thinking high. The Go key stays in `the old agent login file (removed)`. It is not in this folder.

## If Cursor must close

Start `bridge\intentional-close.ps1` first, with the task and the prompt for this same chat. The window says cursor was closed on purpose. When the task finishes it opens this folder and sends that prompt. Do not use that script when the owner says "Continue after the crash". That phrase means something died unplanned. Find the cause. Do not repeat the last call.

## On and off

Open Flash from the status-bar pill, or run Flash: Open Controls. That panel is the only switch. It turns the engine on or off, picks the Claude account, and replaces the OpenCode Go key.

Turning it off does not close Cursor. The window you already have keeps the route it started with. The next time you open Cursor, it uses the normal connection. If you leave Flash on, the extension starts the engine when Cursor opens.

Do not use the byok app's takeover button. That button used to close Cursor.

## On (old manual steps, do not use)

1. Slot, if it is not already listening:

```powershell
$env:NODE_PATH = "$env:APPDATA\npm\node_modules"
node C:\Users\armad\Documents\reversecursor\bridge\the old slot (removed)
```

Health: `http://127.0.0.1:8766/health`

2. cursor-byok desktop, if it is not already open:

```powershell
C:\Users\armad\Documents\reversecursor\bridge\vendor\cursor-byok\cursor-byok-desktop.exe
```

3. Trust the local certificate authority if Cursor harness status says the CA is untrusted. The exact `certutil` line is in the harness status. It installs the certificate this app generated. It needs an administrator.

4. Turn takeover on. This writes Cursor's proxy setting and runs `taskkill /F /T /IM Cursor.exe`. Every Cursor window closes.

```powershell
Invoke-RestMethod -Method PUT -Uri "http://127.0.0.1:SERVICE_PORT/__byok-api__/api/harness/cursor/enabled" -ContentType "application/json" -Body '{"enabled":true}'
```

`SERVICE_PORT` is `service_port` inside `network_ports` in `%USERPROFILE%\.cursor-byok-v3\cursor-byok.db`.

The model channel is display name `the engine Flash`, id `deepseek-v4.1-flash`, base URL `http://127.0.0.1:8766`, chat completions, local token `the old slot-local`, header `x-reversecursor-session: {{SessionId}}`.

Test in `C:\Users\armad\Documents\reversecursor-playground`, not in blooup.

## Off

```powershell
Invoke-RestMethod -Method PUT -Uri "http://127.0.0.1:SERVICE_PORT/__byok-api__/api/harness/cursor/enabled" -ContentType "application/json" -Body '{"enabled":false}'
```

That clears Cursor's proxy settings. Quit the desktop app and the slot after that if you want them stopped. Cursor can talk to the normal internet again once the proxy settings are cleared and Cursor is reopened.
