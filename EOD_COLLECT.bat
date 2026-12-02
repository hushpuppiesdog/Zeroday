@echo off
rem Previous US session 0DTE options -> Markdown, saved only on this PC (local_archive\)
rem Run by Windows Task Scheduler (Tue-Sat 10:00 KST) or by double-click.
rem Extra args are passed through, e.g.  EOD_COLLECT.bat --date 2026-12-01
chcp 65001 >nul
cd /d "%~dp0"
set "PYTHONIOENCODING=utf-8"
set "PY_EXE=%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=python"
if not exist "local_archive" mkdir "local_archive"

echo [%date% %time%] start >> "local_archive\collect.log"
"%PY_EXE%" server\eod_collect.py %* >> "local_archive\collect.log" 2>&1
set "RC=%ERRORLEVEL%"
echo [%date% %time%] exit %RC% >> "local_archive\collect.log"
echo Done (exit %RC%). Result and log: local_archive\collect.log
exit /b %RC%
