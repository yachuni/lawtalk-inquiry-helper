@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem 1) GitHub에서 새 버전 받기 (Git 없으면 건너뜀)
set GIT_TERMINAL_PROMPT=0
node src\update.mjs
rem 2) 검은 창 없이 백그라운드로 실행. 상태는 작업 표시줄 오른쪽 아래 동그라미 아이콘으로 확인.
if not exist data mkdir data
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath node -ArgumentList 'src\server.mjs' -WorkingDirectory (Get-Location) -WindowStyle Hidden -RedirectStandardOutput 'data\server.log' -RedirectStandardError 'data\server-error.log'"
