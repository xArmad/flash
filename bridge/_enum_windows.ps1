Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class RcEnum {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
"@
$hits = New-Object System.Collections.Generic.List[string]
$proc = [RcEnum+EnumProc]{
  param($h, $l)
  if (-not [RcEnum]::IsWindowVisible($h)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][RcEnum]::GetWindowText($h, $sb, $sb.Capacity)
  $title = $sb.ToString()
  if ($title -notmatch "Cursor|flash-testbed|reversecursor") { return $true }
  $pid = 0
  [void][RcEnum]::GetWindowThreadProcessId($h, [ref]$pid)
  $hits.Add($pid.ToString() + " hwnd=" + $h.ToString() + " title=" + $title)
  return $true
}
[void][RcEnum]::EnumWindows($proc, [IntPtr]::Zero)
$hits | ForEach-Object { Write-Output $_ }
if ($hits.Count -eq 0) { Write-Output "NO_CURSOR_WINDOWS" }
