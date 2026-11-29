# Starts a process that is NOT under Cursor.exe.
# cursor-byok enable() runs: taskkill /F /T /IM Cursor.exe
# /T kills every child of Cursor, including agent shells and Start-Process
# children launched from those shells. Win32_Process.Create parents the
# new process under WMI, so it survives the kill and can reopen Cursor.
param(
    [Parameter(Mandatory = $true)]
    [string]$CommandLine
)

$ErrorActionPreference = "Stop"
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $CommandLine
}
if ($null -eq $created -or $created.ReturnValue -ne 0) {
    throw "Win32_Process.Create failed: ReturnValue=$($created.ReturnValue)"
}
Write-Output "pid=$($created.ProcessId)"
