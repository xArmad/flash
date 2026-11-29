$proxy = Get-CimInstance Win32_Process -Filter "ProcessId=25084"
$slot = Get-CimInstance Win32_Process -Filter "ProcessId=76212"
$sup = Get-CimInstance Win32_Process -Filter "ProcessId=40248"
function Show-One($label, $proc) {
  if (-not $proc) { Write-Output "$label missing"; return }
  Write-Output "$label pid=$($proc.ProcessId) parent=$($proc.ParentProcessId) start=$($proc.CreationDate)"
  Write-Output $proc.ExecutablePath
  Write-Output $proc.CommandLine
}
Show-One "proxy" $proxy
Show-One "slot" $slot
Show-One "sup" $sup
