# Chạy 3_Phat_Hanh_Ban_Moi.bat không cần người ngồi trước máy, rồi nhắn kết quả về Telegram.
# Được bot gọi (services/telegram-bot.js, lệnh /phathanh). Chạy tách khỏi tiến trình máy chủ vì file .bat
# khởi động lại pm2 ở giữa chừng: nếu chạy ngay trong máy chủ thì bị tắt theo và không bao giờ build xong.
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$ChatId
)
$ErrorActionPreference = "Continue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$logDir = Join-Path $Root "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$lock = Join-Path $logDir "phathanh.lock"
$log = Join-Path $logDir ("phathanh-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".log")
$bat = Join-Path $Root "3_Phat_Hanh_Ban_Moi.bat"

function Send-Telegram([string]$Text) {
  try {
    $cfg = Get-Content (Join-Path $Root "lan-config.json") -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
    if (-not $cfg.telegram.token) { return }
    if ($Text.Length -gt 3800) { $Text = $Text.Substring(0, 3800) }
    $json = @{ chat_id = $ChatId; text = $Text; disable_web_page_preview = $true } | ConvertTo-Json -Compress
    Invoke-RestMethod -Uri ("https://api.telegram.org/bot" + $cfg.telegram.token + "/sendMessage") -Method Post `
      -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 30 | Out-Null
  } catch { }
}

$code = 1
try {
  # stdin = NUL: lệnh "pause" cuối file không đứng chờ phím
  $p = Start-Process -FilePath "cmd.exe" -ArgumentList ('/c ""' + $bat + '" < nul > "' + $log + '" 2>&1"') `
    -WorkingDirectory $Root -WindowStyle Hidden -Wait -PassThru
  $code = $p.ExitCode
} catch {
  Add-Content -Path $log -Value ("LOI KHONG CHAY DUOC: " + $_.Exception.Message)
} finally {
  Remove-Item $lock -Force -ErrorAction SilentlyContinue
}

$ver = ""
try { $ver = (Get-Content (Join-Path $Root "package.json") -Raw | ConvertFrom-Json).version } catch { }
if ($code -eq 0) {
  Send-Telegram ("✅ PHÁT HÀNH XONG" + $(if ($ver) { " - phiên bản " + $ver } else { "" }) + "`nBản mới đã copy sang XAMPP, máy nhân viên có thể nhận cập nhật.")
} else {
  $tail = ""
  try { $tail = (Get-Content $log -Tail 14 -Encoding UTF8 | Where-Object { $_.Trim() -and $_ -notmatch "^=+$" }) -join "`n" } catch { }
  Send-Telegram ("❌ PHÁT HÀNH LỖI (mã " + $code + ")`nQuy trình dừng, chưa copy bản cập nhật.`n`n" + $tail + "`n`nNhật ký: " + $log)
}
exit $code
