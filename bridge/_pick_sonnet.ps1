$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
$hwnd = [IntPtr]5377966
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$button = $null
foreach ($item in $all) {
  if ([string]$item.Current.Name -eq "Opus 5.5 Medium" -and $item.Current.ControlType.ProgrammaticName -eq "ControlType.Button") {
    $button = $item
    break
  }
}
if (-not $button) { Write-Output "NO_BUTTON"; exit 2 }
$expand = $button.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
$expand.Expand()
Start-Sleep -Milliseconds 800
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$names = New-Object System.Collections.Generic.List[string]
$sonnet = $null
foreach ($item in $all) {
  $name = [string]$item.Current.Name
  if ($name -match "Sonnet 5\.5|Pi Flash|Haiku 5\.5") {
    if ($name.Length -lt 40) { $names.Add($item.Current.ControlType.ProgrammaticName + ":" + $name) }
  }
  if ($name -eq "Sonnet 5.5 Medium CLAUDE") { $sonnet = $item }
}
$names | Sort-Object -Unique
if (-not $sonnet) {
  try { $expand.Collapse() } catch {}
  Write-Output "NO_SONNET"
  exit 4
}
$picked = $false
foreach ($p in $sonnet.GetSupportedPatterns()) {
  if ($p.ProgrammaticName -eq "InvokePatternIdentifiers.Pattern") {
    $sonnet.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    $picked = $true
  }
  if ($p.ProgrammaticName -eq "SelectionItemPatternIdentifiers.Pattern") {
    $sonnet.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
    $picked = $true
  }
}
Write-Output ("picked=" + $picked + " via=" + $sonnet.Current.Name)
try { $expand.Collapse() } catch {}
