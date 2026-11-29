$ErrorActionPreference = "Stop"
Set-Location "C:\Users\armad\Documents\reversecursor\cursor-byok\server\src\store"
Get-ChildItem *.rs | ForEach-Object {
    $path = $_.FullName
    $content = [System.IO.File]::ReadAllText($path)
    $updated = $content.Replace("&mut *tx", "&mut **tx")
    $updated = $updated.Replace("self.writes.lock().await?.transaction().await?", "write.transaction().await?")
    if ($updated -ne $content) {
        [System.IO.File]::WriteAllText($path, $updated)
        Write-Output "rewrote $($_.Name)"
    }
}
