@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist "server\.env" (
    copy "server\.env.example" "server\.env" >nul
    echo [1] server\.env 파일이 생성되었습니다. Webull API 키를 입력하고 저장한 뒤 메모장을 닫으세요.
    notepad "server\.env"
)

echo ========================================================
echo  0DTE Options Dashboard (Webull OPRA Real-time)
echo  Proxy URL: http://127.0.0.1:8791/
echo  [안내] 실시간 Webull 연동 모드로 실행합니다.
echo ========================================================

where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    set "PY_CMD=python"
) else (
    set "PY_CMD=py -3"
)

%PY_CMD% server\server.py --open
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [경고] 실행에 실패했습니다. Python 및 의존성 패키지를 확인해주세요.
    pause
)
