@echo off
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel%==0 (
  start "" "http://localhost:8080"
  node server.mjs
  exit /b
)
where python >nul 2>nul
if %errorlevel%==0 (
  start "" "http://localhost:8080"
  python -m http.server 8080 --bind 127.0.0.1
  exit /b
)
echo Neither Node.js nor Python was found. Please install Node.js from https://nodejs.org
pause
