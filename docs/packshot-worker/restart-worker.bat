@echo off
rem Stops the running packshot worker (node worker.mjs). run.bat restarts it with the new code within 30 seconds.
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*worker.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; 'stopped ' + $_.ProcessId }" > "%~dp0restart.txt" 2>&1
