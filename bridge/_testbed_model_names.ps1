param([long]$Hwnd = 5377966)
Add-Type -AssemblyName UIAutomationClient
$root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$names = New-Object System.Collections.Generic.List[string]
foreach ($item in $all) {
  $name = [string]$item.Current.Name
  if ($name -match "Flash|Sonnet|Opus|Haiku|Fable|Claude|Agent") {
    if ($name.Length -lt 80) { $names.Add($name) }
  }
}
$names | Sort-Object -Unique
if ($names.Count -eq 0) { Write-Output "NO_MODEL_NAMES" }
