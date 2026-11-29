param([long]$Hwnd = 5377966)
Add-Type -AssemblyName UIAutomationClient
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$button = $null
foreach ($item in $all) {
  $name = [string]$item.Current.Name
  if ($name -eq "Sonnet 5.5 Medium") { $button = $item; break }
}
if (-not $button) { Write-Output "no-button"; exit 2 }
$rect = $button.Current.BoundingRectangle
$x = [int]($rect.X + $rect.Width / 2)
$y = [int]($rect.Y + $rect.Height / 2)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RcClick {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, System.UIntPtr dwExtraInfo);
}
"@
[RcClick]::SetCursorPos($x, $y)
Start-Sleep -Milliseconds 100
[RcClick]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
[RcClick]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 800
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$names = New-Object System.Collections.Generic.List[string]
foreach ($item in $all) {
  $name = [string]$item.Current.Name
  if ($name -match "Flash|Sonnet|Opus|Haiku|Fable|Claude") { $names.Add($name) }
}
$names | Sort-Object -Unique
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.SendKeys]::SendWait("{ESC}")
