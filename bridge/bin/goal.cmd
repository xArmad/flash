@echo off
rem Flash goal control, callable from ANY directory.
rem
rem The goal tooling used to be reachable only by spelling out its repo path
rem (`node "<flash>/bridge/goal.mjs" ...`), so any chat opened on another project found
rem it, changed nothing, and said "Flash is not installed". This is the global entry
rem point: `goal status`, `goal set-any pending "..."`, etc.
rem
rem Resolution order: FLASH_ROOT, then the install recorded by install-global.ps1,
rem then the default Documents location. FLASH_GOAL_HOME is passed through untouched so
rem a sandboxed run still writes to its own state.

setlocal EnableDelayedExpansion

set "GOALMJS="
set "SIDECAR=%LOCALAPPDATA%\Flash\flash-root.txt"

if defined FLASH_ROOT if exist "%FLASH_ROOT%\bridge\goal.mjs" set "GOALMJS=%FLASH_ROOT%\bridge\goal.mjs"

if not defined GOALMJS if exist "%SIDECAR%" (
  set /p RECORDED=<"%SIDECAR%"
  if exist "!RECORDED!\bridge\goal.mjs" set "GOALMJS=!RECORDED!\bridge\goal.mjs"
)

if not defined GOALMJS if exist "%USERPROFILE%\Documents\reversecursor\bridge\goal.mjs" set "GOALMJS=%USERPROFILE%\Documents\reversecursor\bridge\goal.mjs"

if not defined GOALMJS (
  echo Flash is not installed: no bridge\goal.mjs under FLASH_ROOT, %SIDECAR%, or Documents\reversecursor. 1>&2
  exit /b 3
)

where node >nul 2>nul
if errorlevel 1 (
  echo Flash needs Node on PATH to run the goal tooling. 1>&2
  exit /b 4
)

node "%GOALMJS%" %*
exit /b %ERRORLEVEL%
