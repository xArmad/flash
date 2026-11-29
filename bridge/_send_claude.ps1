$ErrorActionPreference = "Stop"
$inbox = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-prompt-inbox-v3.jsonl"
$claims = Join-Path $env:LOCALAPPDATA "StudioMirror\cursor-prompt-claims"
$id = [guid]::NewGuid().ToString("n")
$text = @"
In this folder, use tools. Do not answer from memory. Read public/index.html. Add a paragraph whose only text is FLASHMARK-20261025-C. Do not remove the existing paragraphs. Then say HOME_OK.
"@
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
if (-not (Test-Path -LiteralPath $claim)) { throw "window did not claim" }
$c = Get-Content -LiteralPath $claim -Raw | ConvertFrom-Json
$folders = @($c.workspaceFolders) -join ","
Write-Output ("claimed pid=" + $c.pid + " folders=" + $folders)
if ($folders -notmatch "flash-testbed") { throw "wrong folder" }
if ($folders -match "reversecursor") { throw "wrong window" }
