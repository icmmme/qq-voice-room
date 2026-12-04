param(
  [string]$SshHost = "root@<SHANGHAI_IP>",
  [int]$LocalPort = 3011,
  [int]$RemotePort = 3011
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($SshHost) -or $SshHost -match '[<>]' -or $SshHost -match '[\s"''`$|;&]') {
  throw "Invalid or placeholder -SshHost ('$SshHost'). Pass e.g. -SshHost root@203.0.113.10"
}

$listener = Get-NetTCPConnection -LocalAddress "127.0.0.1" -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue
if ($listener) {
  $pids = ($listener | Select-Object -ExpandProperty OwningProcess -Unique) -join ", "
  Write-Error "127.0.0.1:$LocalPort is already in use (PID: $pids). Stop the existing process before starting the tunnel."
  exit 1
}

Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Starting auto-reconnect SSH tunnel: 127.0.0.1:$LocalPort -> ${SshHost}:127.0.0.1:$RemotePort"

while ($true) {
  $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  Write-Host "[$ts] Connecting SSH tunnel..."
  & ssh -N `
    -L "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}" `
    -o "ServerAliveInterval=15" `
    -o "ServerAliveCountMax=3" `
    -o "ExitOnForwardFailure=yes" `
    -o "ConnectTimeout=10" `
    -o "BatchMode=yes" `
    $SshHost
  $code = $LASTEXITCODE
  $tsDone = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  Write-Host "[$tsDone] SSH tunnel exited (code=$code); reconnecting in 3s..."
  Start-Sleep -Seconds 3
}
