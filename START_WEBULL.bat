@echo off
cd /d "%~dp0"
if not exist "server\.env" (
  copy "server\.env.example" "server\.env" >nul
  echo [1] server\.env file created. Paste your Webull API key and save, then close Notepad.
  notepad "server\.env"
)
python -c "import webull" 2>nul
if errorlevel 1 (
  echo Installing Webull OpenAPI SDK...
  python -m pip install webull-openapi-python-sdk
)
echo Starting 0DTE Dashboard (Real Webull data)...
python server\server.py --open
pause
