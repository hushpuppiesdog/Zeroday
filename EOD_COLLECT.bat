@echo off
rem Previous US session 0DTE options -> Markdown (local_archive\, this PC only)
rem + web replay data (docs\data\) committed and pushed to GitHub (docs\data only).
rem Run by Windows Task Scheduler (Tue-Sat 10:00 KST) or by double-click.
rem Extra args are passed through, e.g.  EOD_COLLECT.bat --date 2026-12-01
chcp 65001 >nul
cd /d "%~dp0"
set "PYTHONIOENCODING=utf-8"
set "GIT_TERMINAL_PROMPT=0"
set "PY_EXE=%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=python"
if not exist "local_archive" mkdir "local_archive"
set "LOG=local_archive\collect.log"

echo [%date% %time%] start >> "%LOG%"
"%PY_EXE%" server\eod_collect.py --publish %* >> "%LOG%" 2>&1
set "RC=%ERRORLEVEL%"
echo [%date% %time%] collect exit %RC% >> "%LOG%"
if not "%RC%"=="0" goto done

rem Upload only docs\data (other local changes are left alone)
git add -- docs/data >> "%LOG%" 2>&1
git diff --cached --quiet -- docs/data
if not errorlevel 1 (
  echo [%date% %time%] no data change, skip push >> "%LOG%"
  goto done
)
git commit -m "chore(data): previous-session 0DTE real data (Webull 5m bars)" -- docs/data >> "%LOG%" 2>&1
git push origin main >> "%LOG%" 2>&1
if errorlevel 1 (
  git pull --rebase --autostash origin main >> "%LOG%" 2>&1
  git push origin main >> "%LOG%" 2>&1
)
if errorlevel 1 (set "RC=2") else (echo [%date% %time%] pushed >> "%LOG%")

:done
echo [%date% %time%] exit %RC% >> "%LOG%"
echo Done (exit %RC%). Result and log: %LOG%
exit /b %RC%
