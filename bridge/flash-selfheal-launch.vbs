' Hidden launcher for flash-selfheal.ps1.
'
' Task Scheduler starting powershell.exe directly shows a console window for a
' moment every run (measured 2026-12-04: a flash of PowerShell on screen once a
' minute). wscript.exe is a GUI-subsystem program, so it never creates a console,
' and window style 0 starts PowerShell with no window at all.
Dim fso, shell, here, script
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
script = fso.BuildPath(here, "flash-selfheal.ps1")
shell.Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File """ & script & """", 0, False
