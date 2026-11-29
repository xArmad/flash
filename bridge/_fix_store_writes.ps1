$ErrorActionPreference = "Stop"
Set-Location "C:\Users\armad\Documents\reversecursor\cursor-byok\server\src\store"
$pattern = '(?m)^(\s*)let mut write = self\.writes\.lock\(\)\.await\?;\r?\n\s*let mut (?<name>tx|transaction) = self\.writes\.lock\(\)\.await\?\.transaction\(\)\.await\?;'
Get-ChildItem *.rs | Where-Object { $_.Name -ne "writer.rs" } | ForEach-Object {
    $path = $_.FullName
    $content = [System.IO.File]::ReadAllText($path)
    $updated = [regex]::Replace($content, $pattern, {
        param($match)
        $indent = $match.Groups[1].Value
        $name = $match.Groups['name'].Value
        "$indent" + "let mut write = self.writes.lock().await?;`r`n$indent" + "let mut $name = write.transaction().await?;"
    })
    if ($updated -ne $content) {
        [System.IO.File]::WriteAllText($path, $updated)
        Write-Output "rewrote $($_.Name)"
    }
}
