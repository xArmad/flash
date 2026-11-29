Get-Process -Name Cursor -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
    Write-Output ($_.Id.ToString() + " hwnd=" + $_.MainWindowHandle.ToString() + " title=" + $_.MainWindowTitle)
}
