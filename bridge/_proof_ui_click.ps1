# Live Cursor UI.
# Cmd-K: Ctrl+K on the focused editor, then Esc so the inline prompt closes.
# Design Mode: the composer control whose accessible name is "Design Mode"
# (workbench id open_design_mode). Invoke it. Do not type into the chat.
$ErrorActionPreference = "Continue"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class RcWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, System.UIntPtr dwExtraInfo);
  public static bool ForceForeground(IntPtr hWnd) {
    keybd_event(0x12, 0, 0, System.UIntPtr.Zero);
    keybd_event(0x12, 0, 2, System.UIntPtr.Zero);
    ShowWindow(hWnd, 9);
    return SetForegroundWindow(hWnd);
  }
}
"@
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$procs = @(Get-Process -Name Cursor -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })
$report = [ordered]@{
  cursorWindows = $procs.Count
  focused = $false
  cmdkSent = $false
  designClicked = $false
  designName = ""
}
if ($procs.Count -gt 0) {
  $hwnd = $procs[0].MainWindowHandle
  $report.focused = [RcWin]::ForceForeground($hwnd) -and ([RcWin]::GetForegroundWindow() -eq $hwnd)
  Start-Sleep -Milliseconds 600
  if ($report.focused) {
    Add-Type -AssemblyName System.Windows.Forms
    # Open the agent composer so the design-mode control is in the tree.
    [System.Windows.Forms.SendKeys]::SendWait("^i")
    Start-Sleep -Milliseconds 800
    [System.Windows.Forms.SendKeys]::SendWait("^k")
    $report.cmdkSent = $true
    Start-Sleep -Milliseconds 400
    [System.Windows.Forms.SendKeys]::SendWait("{ESC}")
  }

  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $name = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::NameProperty, "Enter design mode")
  foreach ($proc in $procs) {
    $byPid = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $proc.Id)
    $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $byPid)
    if (-not $win) { continue }
    $el = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $name)
    if (-not $el) { continue }
    $report.designName = [string]$el.Current.Name
    $invoke = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ($invoke) {
      $invoke.Invoke()
      $report.designClicked = $true
      break
    }
  }
}
$out = Join-Path $PSScriptRoot "_proof_ui_click.json"
$report | ConvertTo-Json | Set-Content -Path $out -Encoding utf8
$report | ConvertTo-Json
if (-not $report.cmdkSent) { exit 2 }
