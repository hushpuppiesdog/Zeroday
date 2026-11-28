@echo off
chcp 65001 >nul
cd /d "%~dp0"

rem ---- Console copy/paste: mouse drag select + Enter / Ctrl+C / Ctrl+Shift+C to copy, right-click to paste
rem The cmd.exe-specific key overrides the global HKCU\Console key, so set both.
set "CK=HKCU\Console\%%SystemRoot%%_System32_cmd.exe"
set "NEED_RELAUNCH="
reg query "%CK%" /v QuickEdit 2>nul | find "0x1" >nul || set "NEED_RELAUNCH=1"
for %%K in ("HKCU\Console" "%CK%") do (
  reg add %%K /v QuickEdit /t REG_DWORD /d 1 /f >nul 2>&1
  reg add %%K /v InterceptCopyPaste /t REG_DWORD /d 1 /f >nul 2>&1
  reg add %%K /v CtrlKeyShortcutsDisabled /t REG_DWORD /d 0 /f >nul 2>&1
)
rem Console settings are read when a window opens -> reopen once so they apply right now.
if defined NEED_RELAUNCH if not "%~1"=="--child" (
  start "" cmd /c ""%~f0" --child"
  exit /b
)

rem Webull SDK supports Python <=3.14 -> prefer 3.14
set "PY_EXE=%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=python"

if not exist "server\.env" (
  copy "server\.env.example" "server\.env" >nul
  echo [1] server\.env file created. Paste your Webull API key and save, then close Notepad.
  notepad "server\.env"
)

echo ========================================================
echo  0DTE Options Dashboard (Webull OPRA Real-time)
echo  Open: http://127.0.0.1:8791/
echo  Copy : drag with mouse, then press Enter (or Ctrl+Shift+C)
echo  Paste: right-click (or Ctrl+Shift+V)
echo  * Plain Ctrl+C with nothing selected STOPS the server.
echo  * If the window looks frozen, press Esc (selection mode pauses output).
echo ========================================================
"%PY_EXE%" server\server.py
pause
