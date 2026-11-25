@echo off
chcp 65001 >nul
cd /d "%~dp0"

:: 콘솔 빠른 편집 및 Ctrl+C / Ctrl+V 활성화
reg add "HKCU\Console" /v QuickEdit /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKCU\Console" /v EnableColorSelection /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKCU\Console" /v ExtendedEditKey /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKCU\Console" /v FilterOnPaste /t REG_DWORD /d 1 /f >nul 2>&1

if not exist "server\.env" (
    copy "server\.env.example" "server\.env" >nul
    echo [Notice] server\.env file created. Fill your Webull keys and save.
    notepad "server\.env"
)

echo ========================================================
echo   0DTE Options Dashboard (Webull OPRA Real-time)
echo   Local Server: http://127.0.0.1:8791/
echo.
echo   * 브라우저 자동 팝업이 꺼져 있습니다.
echo   * 원하는 브라우저에서 아래 주소로 접속하세요:
echo     http://127.0.0.1:8791/
echo   * CMD 창에서 마우스 드래그 및 Ctrl+C / Ctrl+V 가능합니다.
echo ========================================================
echo.

where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    set "PY_CMD=python"
) else (
    set "PY_CMD=py -3"
)

%PY_CMD% server\server.py
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [ERROR] Failed to start server. Check Python environment.
    pause
)
