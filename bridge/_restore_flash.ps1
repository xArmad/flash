$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
$hwnd = [IntPtr]5377966
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$button = $null
foreach ($item in $all) {
  $name = [string]$item.Current.Name
  if ($item.Current.ControlType.ProgrammaticName -ne "ControlType.Button") { continue }
  if ($name -match "Sonnet 5\.5|Opus 5\.5|Pi Flash") { $button = $item; break }
}
if (-not $button) { Write-Output "NO_BUTTON"; exit 2 }
Write-Output ("current=" + $button.Current.Name)
if ($button.Current.Name -match "^Pi Flash") { Write-Output "ALREADY_FLASH"; exit 0 }
$expand = $button.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
$state = $expand.Current.ExpandCollapseState
Write-Output ("state=" + $state)
if ($state -eq [System.Windows.Automation.ExpandCollapseState]::Collapsed) {
  $expand.Expand()
  Start-Sleep -Milliseconds 800
}
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$item = $null
foreach ($candidate in $all) {
  if ([string]$candidate.Current.Name -eq "Pi Flash High PI") { $item = $candidate; break }
}
if (-not $item) { try { $expand.Collapse() } catch {}; Write-Output "NO_FLASH_ITEM"; exit 4 }
$item.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
Write-Output "restored=Pi Flash High PI"
try { $expand.Collapse() } catch {}
