@echo off
rem Start the voice-inference web panel (port 8000). ASCII-only on purpose.
setlocal

set "VOICE=%~dp0.."
cd /d "%VOICE%"

set "PY=py -3.11"
%PY% -c "import fastapi" >nul 2>&1
if errorlevel 1 set "PY=python"
%PY% -c "import fastapi" >nul 2>&1
if errorlevel 1 (
  echo [ERR] fastapi not importable. Install: pip install -r requirements-dev.txt
  exit /b 1
)

echo Panel: http://127.0.0.1:8000   (config drawer is at the top-right gear)
%PY% -m uvicorn server:app --host 127.0.0.1 --port 8000

endlocal
