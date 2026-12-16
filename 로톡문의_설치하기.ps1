# 법승도우미\모듈\로톡문의 에 로톡 빠른문의 도우미를 설치 (GitHub에서 받음). 3대(이지선·이승철·성지현) 공통
# -Operator 이지선|이승철|성지현 : 이 PC 담당자 (안 주면 물어봄)
param([string]$Desktop = [Environment]::GetFolderPath('Desktop'), [switch]$NoSetup, [string]$Operator = '')  # -Desktop/-NoSetup: 시험용
$ErrorActionPreference = 'Stop'
Write-Host '================================================'
Write-Host '  법승도우미 - 로톡 빠른문의 설치'
Write-Host '================================================'
# 법승도우미 폴더 찾기: 켜져 있는 법승도우미 프로그램 위치 → 바탕화면\법승도우미 → 바로가기
$isHub = { param($d) $d -and ((Test-Path (Join-Path $d 'BeopseungHub.exe')) -or (Test-Path (Join-Path $d '법승도우미.exe'))) }
$hub = $null
foreach ($p in Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in @('법승도우미', 'BeopseungHub') }) {
  try { $d = Split-Path $p.Path; if (& $isHub $d) { $hub = $d; break } } catch {}
}
if (-not $hub -and (& $isHub (Join-Path $Desktop '법승도우미'))) { $hub = Join-Path $Desktop '법승도우미' }
if (-not $hub) {
  $sh = New-Object -ComObject WScript.Shell
  $lnks = @(Get-ChildItem $Desktop, ([Environment]::GetFolderPath('Programs')) -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue)
  foreach ($l in $lnks) { try { $t = $sh.CreateShortcut($l.FullName).TargetPath; if ($t -and (& $isHub (Split-Path $t))) { $hub = Split-Path $t; break } } catch {} }
}
if (-not $hub) {
  Write-Host "법승도우미 폴더를 찾지 못했습니다. 법승도우미를 켜 둔 상태로 다시 실행해 주세요." -ForegroundColor Red
  exit 1
}
Write-Host "법승도우미 폴더: $hub"
$dest = Join-Path $hub '모듈\로톡문의'

# Git·Node.js 가 없으면 설치하고, 새로 깐 프로그램을 이 창에서 바로 쓰도록 PATH 를 다시 읽음 (다시 실행할 필요 없게)
function Update-PathEnv { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Install-Tool($cmd, $id, $label) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { return }
  Write-Host "$label 설치 중... (처음 한 번, 몇 분 걸려요. 허용 창이 뜨면 [예])"
  $ErrorActionPreference = 'Continue'
  winget install -e --id $id --accept-source-agreements --accept-package-agreements --silent
  $ErrorActionPreference = 'Stop'
  Update-PathEnv
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "$label 설치를 확인하지 못했습니다. 이 창을 닫고 설치 파일을 한 번 더 실행해 주세요." -ForegroundColor Red
    exit 2
  }
  Write-Host "$label 설치 완료" -ForegroundColor Green
}
Install-Tool git 'Git.Git' 'Git'
Install-Tool node 'OpenJS.NodeJS.LTS' 'Node.js'

# 예전에 따로 설치해 쓰던 것이 켜져 있으면 끔
try { Invoke-WebRequest http://127.0.0.1:3939/api/shutdown -Method Post -UseBasicParsing -TimeoutSec 3 | Out-Null; Start-Sleep 2 } catch {}

if (-not (Test-Path (Join-Path $dest '.git'))) {
  Write-Host '프로그램 받는 중...'
  $env:GIT_TERMINAL_PROMPT = '0'
  New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
  # git 은 진행 안내를 오류 출력으로 내보내므로 잠시 '멈춤'을 끔
  $ErrorActionPreference = 'Continue'
  git clone https://github.com/yachuni/lawtalk-inquiry-helper.git "$dest" 2>&1 | Out-Host
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -ne 0) { Write-Host '받기에 실패했습니다. 인터넷 연결을 확인하고 다시 실행해 주세요.' -ForegroundColor Red; exit 1 }
}

# 예전 따로 설치본(바탕화면\로톡간편문의도우미)이 있으면 로그인·기록을 옮겨 옴
$old = Join-Path $Desktop '로톡간편문의도우미'
if ((Test-Path (Join-Path $old 'chrome-profile')) -and -not (Test-Path (Join-Path $dest 'chrome-profile'))) {
  Write-Host '예전 설치본의 로그인 정보와 기록을 옮기는 중...'
  robocopy (Join-Path $old 'chrome-profile') (Join-Path $dest 'chrome-profile') /E /NFL /NDL /NJH /NJS | Out-Null
  if (Test-Path (Join-Path $old 'data')) { robocopy (Join-Path $old 'data') (Join-Path $dest 'data') /E /NFL /NDL /NJH /NJS | Out-Null }
}

# 이 PC 담당자 (구글챗 글이 이 사람 사무실 계정으로 나감. 당번 순서: 이지선 대리 → 이승철 차장 → 성지현 팀장)
$opFile = Join-Path $dest 'data\담당자.json'
$names = @('이지선', '이승철', '성지현')
if (-not $Operator -and (Test-Path $opFile)) { try { $Operator = (Get-Content $opFile -Raw -Encoding UTF8 | ConvertFrom-Json).operator } catch {} ; if ($Operator) { Write-Host "이 PC 담당자: $Operator (이미 정해져 있음)" } }
while ($names -notcontains $Operator) {
  Write-Host ''
  Write-Host '이 PC는 누구 PC인가요?  1) 이지선 대리   2) 이승철 차장   3) 성지현 팀장' -ForegroundColor Yellow
  $a = Read-Host '번호를 입력하고 Enter'
  if ($a -match '^[123]$') { $Operator = $names[[int]$a - 1] }
}
New-Item -ItemType Directory -Force (Join-Path $dest 'data') | Out-Null
$opJson = '{"operator":"' + $Operator + '"}'
if (Test-Path $opFile) { try { $o = Get-Content $opFile -Raw -Encoding UTF8 | ConvertFrom-Json; $o.operator = $Operator; $opJson = $o | ConvertTo-Json -Compress } catch {} }
[IO.File]::WriteAllText($opFile, $opJson, (New-Object Text.UTF8Encoding $false))
Write-Host "이 PC 담당자: $Operator" -ForegroundColor Green

if ($NoSetup) { Write-Host '(시험: 설치.bat 생략)'; exit 0 }
& cmd.exe /c "`"$(Join-Path $dest '설치.bat')`""
# 끝까지 됐는지: 구성요소가 깔려 있으면 성공
if (Test-Path (Join-Path $dest 'node_modules\playwright-core')) { exit 0 } else { exit 3 }
