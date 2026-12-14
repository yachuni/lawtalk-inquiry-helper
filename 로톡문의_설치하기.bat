@echo off
REM Lawtalk helper installer for the Beopseung hub. Runs the .ps1 with the same name.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dpn0.ps1"
pause
