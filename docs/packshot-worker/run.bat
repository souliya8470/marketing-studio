@echo off
cd /d "%~dp0"
:loop
node worker.mjs
echo Worker stopped, restarting in 30 seconds...
timeout /t 30 /nobreak >nul
goto loop
