$ErrorActionPreference = "Stop"
$root = "C:\Users\armad\Documents\reversecursor\cursor-byok\server\src\store"
# Cas.rs lost its lock line; every write path needs it.
Get-ChildItem $root -Filter *.rs | Where-Object { $_.Name -ne "writer.rs" } | ForEach-Object {
    $path = $_.FullName
    $lines = [System.IO.File]::ReadAllLines($path)
    $output = New-Object System.Collections.Generic.List[string]
    foreach ($line in $lines) {
        if ($line -match '^(\s*)let mut (tx|transaction) = write\.transaction\(\)\.await\?;$') {
            $indent = $Matches[1]
            $output.Add("$indent" + "let mut write = self.writes.lock().await?;")
            $output.Add($line)
        } else {
            $output.Add($line)
        }
    }
    $updated = ($output -join "`r`n") + "`r`n"
    $original = ([System.IO.File]::ReadAllText($path))
    if ($updated -ne $original) {
        [System.IO.File]::WriteAllText($path, $updated)
        Write-Output "rewrote $($_.Name)"
    }
}
