@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Starting GenStudio at http://127.0.0.1:7860
node server.js
pause
