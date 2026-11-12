@echo off
cd /d "%~dp0"
echo Starting 0DTE Dashboard (MOCK test mode)...
python server\server.py --mock --open
pause
