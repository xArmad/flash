@echo off
rem Double-click this when Flash is stuck or broken. It never closes Cursor.
rem See RECOVER-FLASH.ps1 for what it does, step by step.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0RECOVER-FLASH.ps1" %*
echo.
pause
