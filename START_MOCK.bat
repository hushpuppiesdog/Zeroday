@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ========================================================
echo  0DTE Options Dashboard (MOCK Test Mode)
echo  Proxy URL: http://127.0.0.1:8791/
echo  [안내] 가상 데이터 모드로 대시보드를 실행합니다.
echo ========================================================

where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    set "PY_CMD=python"
) else (
    set "PY_CMD=py -3"
)

%PY_CMD% server\server.py --mock --open
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [경고] 실행에 실패했습니다. Python이 정상적으로 설치되어 있는지 확인해주세요.
    pause
)
