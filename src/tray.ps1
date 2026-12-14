param([int]$Port = 3939, [string]$Root = (Split-Path $PSScriptRoot -Parent))
# 작업 표시줄 오른쪽 아래(알림 영역) 상태 아이콘
#  초록 = 실행 중 / 주황 = 처리 대기 문의 있음 / 노랑 = 확인 중 오류 / 빨강 = 프로그램 꺼짐
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# 아이콘은 하나만
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\LawtalkInquiryHelperTray', [ref]$created)
if (-not $created) { exit }

$base = "http://127.0.0.1:$Port"

function New-DotIcon([System.Drawing.Color]$color) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush $color), 3, 3, 26, 26)
  $g.DrawEllipse((New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 2), 3, 3, 26, 26)
  $g.Dispose()
  [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
$icons = @{
  ok      = New-DotIcon ([System.Drawing.Color]::FromArgb(34, 160, 70))
  pending = New-DotIcon ([System.Drawing.Color]::FromArgb(240, 90, 40))
  warn    = New-DotIcon ([System.Drawing.Color]::FromArgb(230, 180, 0))
  down    = New-DotIcon ([System.Drawing.Color]::FromArgb(200, 30, 40))
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icons.warn
$tray.Text = '로톡 빠른문의 도우미 - 시작 중'
$tray.Visible = $true

function Invoke-Api([string]$path, [string]$method = 'GET') {
  try {
    $r = Invoke-WebRequest -Uri "$base$path" -Method $method -UseBasicParsing -TimeoutSec 4
    $bytes = $r.RawContentStream.ToArray()
    return ([System.Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json)
  } catch { return $null }
}
function Open-App {
  if (-not (Invoke-Api '/api/focus' 'POST')) { Start-Process "$base/" }
}
function Start-Helper { Start-Process -FilePath (Join-Path $Root '실행.bat') -WorkingDirectory $Root -WindowStyle Hidden }

# 우클릭 메뉴
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miStatus = $menu.Items.Add('상태 확인 중…'); $miStatus.Enabled = $false
[void]$menu.Items.Add('-')
$miOpen = $menu.Items.Add('승인 화면 열기'); $miOpen.add_Click({ Open-App })
$miScan = $menu.Items.Add('지금 새 문의 확인'); $miScan.add_Click({ [void](Invoke-Api '/api/scan' 'POST'); $tray.ShowBalloonTip(3000, '로톡 빠른문의 도우미', '새 문의를 확인하고 있습니다.', 'Info') })
$miStart = $menu.Items.Add('프로그램 다시 시작'); $miStart.add_Click({ Start-Helper; $tray.ShowBalloonTip(3000, '로톡 빠른문의 도우미', '프로그램을 다시 시작합니다.', 'Info') })
[void]$menu.Items.Add('-')
$miQuit = $menu.Items.Add('프로그램 종료')
$miQuit.add_Click({
  $ans = [System.Windows.Forms.MessageBox]::Show('로톡 빠른문의 도우미를 종료할까요?' + "`n" + '종료하면 새 문의 확인이 멈춥니다.', '프로그램 종료', 'YesNo', 'Question')
  if ($ans -eq 'Yes') {
    [void](Invoke-Api '/api/shutdown' 'POST')
    $tray.Visible = $false
    [System.Windows.Forms.Application]::Exit()
  }
})
$tray.ContextMenuStrip = $menu
$tray.add_MouseDoubleClick({ Open-App })
$tray.add_BalloonTipClicked({ Open-App })

$script:lastPending = -1
$script:wasUp = $null
$script:lastErr = ''

function Update-Status {
  $s = Invoke-Api '/api/state'
  if (-not $s) {
    $tray.Icon = $icons.down
    $tray.Text = '로톡 빠른문의 도우미 - 꺼져 있음 (우클릭→다시 시작)'
    $miStatus.Text = '● 꺼져 있음'
    $miStart.Visible = $true; $miOpen.Enabled = $false; $miScan.Enabled = $false
    if ($script:wasUp -eq $true) {
      $tray.ShowBalloonTip(10000, '로톡 빠른문의 도우미가 꺼졌습니다', '아이콘을 우클릭해서 [프로그램 다시 시작]을 눌러 주세요.', 'Warning')
    }
    $script:wasUp = $false
    return
  }
  $miStart.Visible = $false; $miOpen.Enabled = $true; $miScan.Enabled = $true
  $pending = @($s.items | Where-Object { $_.state -in @('ready', 'error') }).Count
  $last = if ($s.lastScan) { ([datetime]$s.lastScan).ToLocalTime().ToString('HH:mm') } else { '-' }

  if ($script:wasUp -eq $false -or $script:wasUp -eq $null) {
    $tray.ShowBalloonTip(4000, '로톡 빠른문의 도우미 실행 중', '오른쪽 아래 초록 아이콘을 더블클릭하면 승인 화면이 열립니다.', 'Info')
  }
  $script:wasUp = $true

  if ($s.lastError) {
    $tray.Icon = $icons.warn
    $tray.Text = ('로톡 도우미 - 확인 오류: ' + $s.lastError).Substring(0, [Math]::Min(63, ('로톡 도우미 - 확인 오류: ' + $s.lastError).Length))
    $miStatus.Text = '● 오류: ' + $s.lastError
    if ($s.lastError -ne $script:lastErr) { $tray.ShowBalloonTip(10000, '로톡 빠른문의 도우미 - 확인 오류', $s.lastError, 'Warning') }
  } elseif ($pending -gt 0) {
    $tray.Icon = $icons.pending
    $tray.Text = "로톡 도우미 - 처리 대기 $pending 건 (마지막 확인 $last)"
    $miStatus.Text = "● 처리 대기 $pending 건 · 마지막 확인 $last"
  } else {
    $tray.Icon = $icons.ok
    $tray.Text = "로톡 도우미 - 실행 중 (마지막 확인 $last)"
    $miStatus.Text = "● 실행 중 · 마지막 확인 $last"
  }
  $script:lastErr = [string]$s.lastError

  if ($script:lastPending -ge 0 -and $pending -gt $script:lastPending) {
    $names = (@($s.items | Where-Object { $_.state -in @('ready', 'error') }) | ForEach-Object { $_.client }) -join ', '
    $tray.ShowBalloonTip(15000, "새 로톡 문의 $pending 건 처리 대기", "$names`n클릭하면 승인 화면이 열립니다.", 'Info')
    [System.Media.SystemSounds]::Asterisk.Play()
  }
  $script:lastPending = $pending
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.add_Tick({ Update-Status })
$timer.Start()
Update-Status

[System.Windows.Forms.Application]::Run()
$tray.Dispose()
$mutex.ReleaseMutex()
