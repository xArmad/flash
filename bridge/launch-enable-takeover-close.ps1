# Starts the intentional-close window, then enables takeover.
# Use this instead of hand-building Start-Process -ArgumentList with a long Prompt.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root "intentional-close.ps1") `
  -Task (Join-Path $root "enable-takeover.ps1") `
  -Prompt @"
Takeover was enabled on purpose via bridge\intentional-close.ps1. Continue the bridge without recapping. Prove THIS agent turn reached Pi: the newest file under bridge\pi-sessions must show provider opencode-go and model deepseek-v4.1-flash. Confirm http.proxy is set in Cursor settings and bridge\enable-takeover-result.txt is ok. Do not curl 56374. Do not turn takeover off. Do not call any Go model except deepseek-v4.1-flash. Stay in Agent mode.
"@
