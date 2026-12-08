param(
  [string]$SshHost = "root@<SHANGHAI_IP>",
  [int]$LocalPort = 3011,
  [int]$RemotePort = 3011,
  [string]$LogFile = ""
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($SshHost) -or $SshHost -match '[<>]' -or $SshHost -match '[\s"''`$|;&]') {
  throw "Invalid or placeholder -SshHost ('$SshHost'). Pass e.g. -SshHost root@203.0.113.10"
}

if ([string]::IsNullOrWhiteSpace($LogFile)) {
  $localAppData = [Environment]::GetFolderPath("LocalApplicationData")
  $LogFile = Join-Path (Join-Path $localAppData "VoiceRoom") "tunnel.log"
}

$logDir = Split-Path -Path $LogFile -Parent
if ($logDir -and -not (Test-Path $logDir)) {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}
if ((Test-Path $LogFile -PathType Leaf) -and ((Get-Item $LogFile).Length -gt 1048576)) {
  $oldLog = "$LogFile.old"
  if (Test-Path $oldLog -PathType Leaf) { Remove-Item $oldLog -Force -ErrorAction SilentlyContinue }
  Move-Item -Path $LogFile -Destination $oldLog -Force -ErrorAction SilentlyContinue
}

function Write-TunnelLog {
  param([string]$Message)
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  try {
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
  } catch {}
}

$listener = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue
if ($listener) {
  $pids = ($listener | Select-Object -ExpandProperty OwningProcess -Unique) -join ", "
  $errMsg = "127.0.0.1:$LocalPort is already in use (PID: $pids). Stop the existing process before starting the tunnel."
  Write-TunnelLog "ERROR: $errMsg"
  Write-Error $errMsg
  exit 1
}

Write-TunnelLog "Starting auto-reconnect SSH tunnel: 127.0.0.1:$LocalPort -> ${SshHost}:127.0.0.1:$RemotePort"

while ($true) {
  Write-TunnelLog "Connecting SSH tunnel..."
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & ssh -N `
      -L "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}" `
      -o "ServerAliveInterval=15" `
      -o "ServerAliveCountMax=3" `
      -o "ExitOnForwardFailure=yes" `
      -o "ConnectTimeout=10" `
      -o "BatchMode=yes" `
      $SshHost 2>&1 | ForEach-Object {
        $text = $_.ToString().TrimEnd()
        if ($text) { Write-TunnelLog "ssh: $text" }
      }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  Write-TunnelLog "SSH tunnel exited (code=$code); reconnecting in 3s..."
  Start-Sleep -Seconds 3
}
