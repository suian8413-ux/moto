@echo off
setlocal
cd /d "%~dp0"

set "PY=C:\Users\岁安\AppData\Local\Programs\Python\Python311\python.exe"
if not exist "%PY%" set "PY=python"
if "%HOST%"=="" set "HOST=127.0.0.1"
if "%PORT%"=="" set "PORT=8000"

echo ============================================
echo  Voice Agent - config check
echo ============================================
"%PY%" tools\check_env.py
echo.

echo Starting server at http://127.0.0.1:%PORT%
echo Press Ctrl+C to stop.
"%PY%" -m uvicorn server:app --host %HOST% --port %PORT%
pause
