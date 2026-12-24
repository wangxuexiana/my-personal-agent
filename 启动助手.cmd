@echo off
cd /d "%~dp0"
powershell.exe -NoProfile -Command "Start-Process -FilePath 'node.exe' -ArgumentList 'src/desktop/main.ts','--desktop' -WindowStyle Hidden"
if errorlevel 1 pause
