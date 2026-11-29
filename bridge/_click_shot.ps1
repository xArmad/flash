param([int]$X, [int]$Y, [string]$Shot, [long]$Hwnd)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ClickShot {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
Add-Type -AssemblyName System.Drawing
[ClickShot]::SetForegroundWindow([IntPtr]$Hwnd) | Out-Null
Start-Sleep -Milliseconds 300
[ClickShot]::SetCursorPos($X, $Y) | Out-Null
Start-Sleep -Milliseconds 80
[ClickShot]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
[ClickShot]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 500
$r = New-Object ClickShot+RECT
[ClickShot]::GetWindowRect([IntPtr]$Hwnd, [ref]$r) | Out-Null
$w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
$bmp = New-Object System.Drawing.Bitmap $w, $ht
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$bmp.Save($Shot, [System.Drawing.Imaging.ImageFormat]::Png)
"SHOT $Shot at $X,$Y window $($r.Left),$($r.Top) ${w}x${ht}"
