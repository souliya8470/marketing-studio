@echo off
set "SU=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
(
echo @echo off
echo start "packshot-worker" /min "%~dp0run.bat"
) > "%SU%\packshot-worker.bat"
if exist "%SU%\packshot-worker.bat" (echo OK %SU%\packshot-worker.bat> "%~dp0startup.txt") else (echo FAILED> "%~dp0startup.txt")
type "%SU%\packshot-worker.bat" >> "%~dp0startup.txt"
