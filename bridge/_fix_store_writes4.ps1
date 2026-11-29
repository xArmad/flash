$ErrorActionPreference = "Stop"
$root = "C:\Users\armad\Documents\reversecursor\cursor-byok\server\src\store"
Get-ChildItem $root -Filter *.rs | Where-Object { $_.Name -ne "writer.rs" } | ForEach-Object {
    $path = $_.FullName
    $lines = [System.IO.File]::ReadAllLines($path)
    $output = New-Object System.Collections.Generic.List[string]
    foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if ($trimmed -eq "let mut write = self.writes.lock().await?;") {
            $previous = if ($output.Count -gt 0) { $output[$output.Count - 1].Trim() } else { "" }
            if ($previous -eq $trimmed) {
                continue
            }
        }
        $output.Add($line)
    }
    $updated = ($output -join "`r`n") + "`r`n"
    $original = [System.IO.File]::ReadAllText($path)
    if ($updated -ne $original) {
        [System.IO.File]::WriteAllText($path, $updated)
        Write-Output "rewrote $($_.Name)"
    }
}
