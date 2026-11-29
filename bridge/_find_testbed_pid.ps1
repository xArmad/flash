$alive = Get-Process -Id 43376 -ErrorAction SilentlyContinue
if ($alive) {
    Write-Output ("bridgePid=43376 alive hwnd=" + $alive.MainWindowHandle.ToString() + " title=" + $alive.MainWindowTitle)
} else {
    Write-Output "bridgePid=43376 dead"
}
Get-CimInstance Win32_Process -Filter "Name = 'Cursor.exe'" | ForEach-Object {
    $cmd = [string]$_.CommandLine
    if ($cmd -match "flash-testbed") {
        Write-Output ("pid=" + $_.ProcessId + " parent=" + $_.ParentProcessId + " cmdHasTestbed=yes")
    }
}
