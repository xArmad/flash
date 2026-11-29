Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class FlashWin {
  public delegate bool Proc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Proc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
}
"@
$found = New-Object System.Collections.Generic.List[string]
$cb = [FlashWin+Proc]{
  param($h, $l)
  if (-not [FlashWin]::IsWindowVisible($h)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][FlashWin]::GetWindowText($h, $sb, $sb.Capacity)
  $title = $sb.ToString()
  if ($title -like "*flash-testbed*") { $found.Add(("{0} {1}" -f $h, $title)) }
  return $true
}
[void][FlashWin]::EnumWindows($cb, [IntPtr]::Zero)
if ($found.Count -eq 0) { throw "flash-testbed window is not open" }
$found | ForEach-Object { Write-Output $_ }
