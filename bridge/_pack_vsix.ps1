Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = "C:\Users\armad\Documents\reversecursor\bridge"
$stage = Join-Path $root "_vsix_stage"
$ext = Join-Path $stage "extension"
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $ext | Out-Null
Copy-Item (Join-Path $root "flash-switch\*") $ext
$dest = Join-Path $root "flash-switch.vsix"
if (Test-Path $dest) { Remove-Item $dest -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $dest)
$zip = [System.IO.Compression.ZipFile]::OpenRead($dest)
foreach ($entry in $zip.Entries) { Write-Output $entry.FullName }
$zip.Dispose()
Remove-Item $stage -Recurse -Force
