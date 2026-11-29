param([long]$Hwnd)
Add-Type -AssemblyName UIAutomationClient
$el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
$cond = [System.Windows.Automation.Condition]::TrueCondition
$all = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
$names = New-Object System.Collections.Generic.List[string]
foreach ($item in $all) {
  $name = $item.Current.Name
  if ($name -and $name.Length -lt 80) { $names.Add($name) }
}
$names | Sort-Object -Unique
