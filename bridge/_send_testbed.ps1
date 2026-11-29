$ErrorActionPreference = "Stop"
$settings = Join-Path $env:APPDATA "Cursor\User\settings.json"
$proxy = ""
if (Test-Path -LiteralPath $settings) {
    $j = Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
    $proxy = [string]$j.'http.proxy'
}
Write-Output ("proxy=" + $proxy)
if ($proxy -ne "http://127.0.0.1:54370") { throw "Flash proxy is not the loopback the window started with" }

$inbox = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-prompt-inbox-v3.jsonl"
$claims = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-prompt-claims"

function Send-One([string]$text) {
    $id = [guid]::NewGuid().ToString("n")
    $row = @{
        id = $id
        projectRoot = "C:\Users\armad\Documents\flash-testbed"
        text = $text
        autoSubmit = $true
        openInNewTab = $true
    } | ConvertTo-Json -Compress
    Add-Content -LiteralPath $inbox -Value $row -Encoding utf8
    $claim = Join-Path $claims ($id + ".json")
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $claim) { break }
        Start-Sleep -Milliseconds 400
    }
    if (-not (Test-Path -LiteralPath $claim)) { throw "window did not claim $id" }
    $c = Get-Content -LiteralPath $claim -Raw | ConvertFrom-Json
    $folders = @($c.workspaceFolders) -join ","
    Write-Output ("claimed id=" + $id + " pid=" + $c.pid + " folders=" + $folders)
    if ($folders -notmatch "flash-testbed") { throw "claimed by the wrong folder: $folders" }
    if ($folders -match "reversecursor") { throw "claimed by the reversecursor window" }
    return $id
}

$a = @"
In this folder, use tools. Do not answer from memory.

1. Read src/no-such-flash-file.mjs. If that read fails, the next line of your reply must be READ_FAILED. If it returns file text, quote that text.
2. Read src/greet.mjs.
3. Add this function and do not remove the functions already in the file:

export function flashMark() {
  return "FLASHMARK-20261025-A";
}

4. Run this exact command as one command: node --check src/greet.mjs
5. End with CHECK_OK if the check exited 0, otherwise CHECK_FAIL.
"@
$idA = Send-One $a
Write-Output ("first=" + $idA)
Start-Sleep -Seconds 8
$b = @"
In this folder, use tools. Read public/about.html. Add a paragraph whose only text is FLASHMARK-20261025-B. Do not remove the existing paragraphs. Then say ABOUT_OK.
"@
$idB = Send-One $b
Write-Output ("second=" + $idB)
