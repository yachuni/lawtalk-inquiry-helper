@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ================================================
echo   로톡 빠른문의 도우미 - 설치
echo ================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [1/4] Node.js 설치 중...
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  echo.
  echo Node.js 설치가 끝났습니다. 이 창을 닫고 설치.bat 을 한 번 더 실행해 주세요.
  pause
  exit /b
)
echo [1/4] Node.js 확인 완료

where git >nul 2>nul
if errorlevel 1 (
  echo  - 자동 업데이트용 Git 설치 중...
  winget install -e --id Git.Git --accept-source-agreements --accept-package-agreements
  echo  - Git 설치가 끝났습니다. 이 창을 닫고 설치.bat 을 한 번 더 실행해 주세요.
  pause
  exit /b
)
echo  - Git 확인 완료 (자동 업데이트 사용)
set GIT_TERMINAL_PROMPT=0
node src\update.mjs 2>nul

echo [2/4] 프로그램 구성요소 설치 중...
call npm install --no-audit --no-fund
if errorlevel 1 (
  echo 구성요소 설치에 실패했습니다. 인터넷 연결을 확인하고 다시 실행해 주세요.
  pause
  exit /b
)

echo.
echo [3/4] GPT(ChatGPT) 로그인
echo  - 곧 브라우저가 열립니다. 회생팀 공용 ChatGPT 계정으로 로그인해 주세요.
echo  - "Sign in with ChatGPT" 를 선택하세요.
node node_modules\@openai\codex\bin\codex.js login status >nul 2>nul
if errorlevel 1 (
  node node_modules\@openai\codex\bin\codex.js login
) else (
  echo  이미 로그인되어 있습니다.
)

echo.
echo [4/4] 전용 크롬 첫 로그인
echo  - 프로그램 전용 크롬 창이 열립니다. 아래 두 곳에 로그인해 주세요.
echo    1) 로톡 매니저 (대표님 로톡 계정)
echo    2) 구글챗 (이 PC 담당자 본인의 사무실 구글 계정)
echo  - 두 곳 모두 로그인했으면 크롬 창을 닫아도 됩니다. 로그인은 저장됩니다.
set "CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"
start "" "%CHROME%" --user-data-dir="%~dp0chrome-profile" --no-first-run --no-default-browser-check https://www.lawtalk.co.kr/manager/inquiry https://chat.google.com/u/0/app/chat/AAQAafxNQfY

echo.
echo 설치가 끝났습니다.
echo  - 법승도우미 안에 설치했다면: 법승도우미 화면의 "로톡 빠른문의" 카드에서 켜고 [화면 보기]로 엽니다.
echo    (카드가 아직 없으면 법승도우미가 업데이트된 뒤 나타납니다. 법승도우미를 껐다 켜도 됩니다.)
echo  - 따로 쓰는 경우: "실행.bat" 을 더블클릭하세요.
pause
