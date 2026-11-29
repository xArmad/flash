$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
$hwnd = [IntPtr]5377966
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
foreach ($item in $all) {
  $name = [string]$item.Current.Name
  if ($name -ne "Opus 5.5 Medium" -and $name -ne "Opus 5.5 " -and $name -ne "Pi Flash") { continue }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $parent = $walker.GetParent($item)
  $parentName = ""
  if ($parent) { $parentName = [string]$parent.Current.Name }
  $patterns = @()
  foreach ($p in $item.GetSupportedPatterns()) { $patterns += $p.ProgrammaticName }
  $parentPatterns = @()
  if ($parent) { foreach ($p in $parent.GetSupportedPatterns()) { $parentPatterns += $p.ProgrammaticName } }
  Write-Output ("name=[" + $name + "] type=" + $item.Current.ControlType.ProgrammaticName + " patterns=" + ($patterns -join ","))
  Write-Output ("parent=[" + $parentName + "] type=" + $(if ($parent) { $parent.Current.ControlType.ProgrammaticName } else { "" }) + " patterns=" + ($parentPatterns -join ","))
}
