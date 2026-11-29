$ErrorActionPreference = "Stop"
$root = "C:\Users\armad\Documents\reversecursor\cursor-byok\server\src\store"
$lock = "let mut write = self.writes.lock().await?;"
Get-ChildItem $root -Filter *.rs | Where-Object { $_.Name -ne "writer.rs" } | ForEach-Object {
    $path = $_.FullName
    $lines = [System.IO.File]::ReadAllLines($path)
    $output = New-Object System.Collections.Generic.List[string]
    $seen = $false
    $index = 0
    while ($index -lt $lines.Count) {
        $line = $lines[$index]
        $trimmed = $line.Trim()
        if ($trimmed -eq $lock) {
            # Collapse any run of consecutive lock lines into one.
            $indent = $line.Substring(0, $line.Length - $trimmed.Length)
            while ($index -lt $lines.Count -and $lines[$index].Trim() -eq $lock) {
                $index++
            }
            $output.Add($indent + $lock)
            continue
        }
        $index++
        $output.Add($line)
    }
    # Drop a lock line that never precedes a transaction open.
    $cleaned = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt $output.Count; $i++) {
        if ($output[$i].Trim() -eq $lock) {
            $next = if ($i + 1 -lt $output.Count) { $output[$i + 1].Trim() } else { "" }
            if ($next -notmatch '^let mut (tx|transaction) = write\.transaction\(\)\.await\?;$') {
                continue
            }
        }
        $cleaned.Add($output[$i])
    }
    $updated = ($cleaned -join "`r`n") + "`r`n"
    $original = [System.IO.File]::ReadAllText($path)
    if ($updated -ne $original) {
        [System.IO.File]::WriteAllText($path, $updated)
        Write-Output "rewrote $($_.Name)"
    }
}
