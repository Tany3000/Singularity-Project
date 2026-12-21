@echo off
title Mumbai Emergency Routing App
cd /d "%~dp0"
where node >nul 2>nul
if %errorlevel%==0 (
  echo Starting Node.js backend...
  start "" http://localhost:3000
  node backend\server.js
) else (
  echo Node.js not found - starting built-in PowerShell backend server...
  start "" http://localhost:3000
  powershell -NoProfile -ExecutionPolicy Bypass -File "backend\server.ps1" -Port 3000
)
pause
