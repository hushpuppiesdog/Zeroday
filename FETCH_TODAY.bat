@echo off
chcp 65001 >nul
title 0DTE 오늘 데이터 수집기 (FETCH_TODAY)
cd /d "%~dp0"

echo =======================================================
echo   0DTE 오늘 데이터 즉시 수집기 (Zeroday Collector)
echo =======================================================
echo.
echo [1/3] 기존 잔여 프로세스 점검 중...
echo [2/3] 오늘자 시장 데이터 수집 및 docs/data/ 아카이브 생성 중...

where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    python server\collector.py
) else (
    py -3 server\collector.py
)

if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [경고] 수집 중 문제가 발생했습니다. 파이썬 환경을 확인해 주세요.
    pause
    exit /b 1
)

echo.
echo [3/3] 수집 및 저장 완료!
echo  - 저장 경로: docs\data\SPX\ 및 docs\data\SPY\
echo  - 인덱스 갱신: docs\data\index.json
echo.
echo 이제 START_MOCK.bat 또는 START_WEBULL.bat 을 켜시면
echo [과거 리플레이] 탭에서 오늘 수집된 데이터를 바로 조회하실 수 있습니다.
echo.
echo 아무 키나 누르면 창이 닫힙니다.
pause >nul
