# Read the foreground window. It does not activate, focus, or type.
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class FlashForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
}
"@
$h = [FlashForeground]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][FlashForeground]::GetWindowText($h, $sb, $sb.Capacity)
"{0}|{1}" -f $h.ToInt64(), $sb.ToString()
