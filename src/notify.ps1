param([string]$Title = '로톡 빠른문의', [string]$Text = '')
# 알림 팝업 한 번 띄우고 끝 (법승도우미 연동 모드용: 아이콘은 법승도우미 것만 쓴다)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.Text = '로톡 빠른문의'
$n.Visible = $true
$n.ShowBalloonTip(15000, $Title, $Text, 'Info')
[System.Media.SystemSounds]::Asterisk.Play()
Start-Sleep -Seconds 16
$n.Visible = $false
$n.Dispose()
