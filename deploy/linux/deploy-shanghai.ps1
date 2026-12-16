param(
  [string]$SshHost = "root@<SHANGHAI_IP>",
  [string]$RemoteBase = "/opt/voiceroom",
  [switch]$SkillsOnly,
  [switch]$SkipTests,
  [switch]$Rollback,
  [string]$RollbackTarget = "",
  [int]$KeepReleases = 5
)

$ErrorActionPreference = "Stop"

if ([string]::IsNullOrWhiteSpace($SshHost) -or $SshHost -match '[<>]' -or $SshHost -match '[\s"''`$|;&]') {
  throw "Invalid or placeholder -SshHost ('$SshHost'). Pass e.g. -SshHost root@203.0.113.10"
}
if ($RemoteBase -notmatch '^/[^\s"''`$|;&<>]+$') {
  throw "Invalid -RemoteBase ('$RemoteBase'). Expected an absolute POSIX path without spaces."
}
if ($KeepReleases -lt 2) {
  throw "-KeepReleases must be >= 2 so the previous release remains available for rollback."
}
if ($RollbackTarget -and $RollbackTarget -notmatch '^[A-Za-z0-9._-]+$') {
  throw "Invalid -RollbackTarget ('$RollbackTarget'). Allowed characters: A-Z, a-z, 0-9, ., _, -"
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$RemoteScriptPath = Join-Path $PSScriptRoot "remote-deploy.sh"
if (-not (Test-Path $RemoteScriptPath -PathType Leaf)) {
  throw "Missing remote deploy script: $RemoteScriptPath"
}

function Invoke-RemoteBash {
  param([string[]]$ScriptArgs)

  $raw = [System.IO.File]::ReadAllText($RemoteScriptPath, [System.Text.UTF8Encoding]::new($false))
  $lfScript = $raw.Replace("`r`n", "`n").Replace("`r", "`n")

  $remoteCmd = "bash -s -- " + ($ScriptArgs -join " ")
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "ssh"
  $psi.Arguments = "-o BatchMode=yes -o ConnectTimeout=15 $SshHost `"$remoteCmd`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true

  $proc = [System.Diagnostics.Process]::Start($psi)
  try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $bytes = $utf8NoBom.GetBytes($lfScript)
    $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $proc.StandardInput.BaseStream.Flush()
    $proc.StandardInput.Close()
    $proc.WaitForExit()
    if ($proc.ExitCode -ne 0) {
      throw "Remote command failed with exit code $($proc.ExitCode)."
    }
  } finally {
    $proc.Dispose()
  }
}

Push-Location $RepoRoot
try {
  if ($Rollback) {
    Write-Host "[1/1] Rolling back remote release on $SshHost ($RemoteBase)..."
    $argsList = @("rollback", $RemoteBase)
    if ($RollbackTarget) { $argsList += $RollbackTarget }
    Invoke-RemoteBash -ScriptArgs $argsList
    return
  }

  if ($SkillsOnly) {
    Write-Host "[1/2] Streaming skills/ to active release on $SshHost (zero downtime)..."
    $tarPsi = New-Object System.Diagnostics.ProcessStartInfo
    $tarPsi.FileName = "tar"
    $tarPsi.Arguments = "-cf - skills"
    $tarPsi.WorkingDirectory = $RepoRoot
    $tarPsi.UseShellExecute = $false
    $tarPsi.RedirectStandardOutput = $true

    $remoteExtract = "set -e; TARGET=`$(readlink -f '$RemoteBase/app' 2>/dev/null || echo '$RemoteBase/app'); tar -xf - -C `"`$TARGET`""
    $sshPsi = New-Object System.Diagnostics.ProcessStartInfo
    $sshPsi.FileName = "ssh"
    $sshPsi.Arguments = "-o BatchMode=yes -o ConnectTimeout=15 $SshHost `"$($remoteExtract.Replace('"', '\"'))`""
    $sshPsi.UseShellExecute = $false
    $sshPsi.RedirectStandardInput = $true

    $tarProc = [System.Diagnostics.Process]::Start($tarPsi)
    $sshProc = [System.Diagnostics.Process]::Start($sshPsi)
    try {
      $tarProc.StandardOutput.BaseStream.CopyTo($sshProc.StandardInput.BaseStream)
      $sshProc.StandardInput.BaseStream.Flush()
      $sshProc.StandardInput.Close()
      $tarProc.WaitForExit()
      $sshProc.WaitForExit()
      if ($tarProc.ExitCode -ne 0) { throw "tar failed with exit code $($tarProc.ExitCode)" }
      if ($sshProc.ExitCode -ne 0) { throw "ssh skills sync failed with exit code $($sshProc.ExitCode)" }
    } finally {
      $tarProc.Dispose()
      $sshProc.Dispose()
    }
    Write-Host "[2/2] Done. Skills will hot-reload by file mtime on next QQ turn."
    return
  }

  if (-not $SkipTests) {
    Write-Host "[1/5] Running local hygiene, typecheck, and full test suite..."
    npm.cmd run ci:hygiene
    if ($LASTEXITCODE -ne 0) { throw "ci:hygiene failed" }
    npm.cmd run test:ci-scripts
    if ($LASTEXITCODE -ne 0) { throw "test:ci-scripts failed" }
    npm.cmd run typecheck
    if ($LASTEXITCODE -ne 0) { throw "typecheck failed" }
    npm.cmd test
    if ($LASTEXITCODE -ne 0) { throw "npm test failed" }
  } else {
    Write-Host "[1/5] Building locally (-SkipTests enabled)..."
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "npm build failed" }
  }

  $shortSha = "nogit"
  try {
    $gitOut = git rev-parse --short HEAD 2>$null
    if ($LASTEXITCODE -eq 0 -and $gitOut) {
      $shortSha = $gitOut.Trim()
    }
  } catch {}
  $timestamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
  $releaseId = "${timestamp}-${shortSha}"
  $ManifestPath = Join-Path $RepoRoot "release-manifest.json"

  $recentCommits = @()
  try {
    $gitLogs = git log -n 8 --date=short --pretty=format:"%ad`t%h`t%s" 2>$null
    if ($LASTEXITCODE -eq 0 -and $gitLogs) {
      foreach ($line in ($gitLogs -split "`r?`n")) {
        if (-not $line) { continue }
        $cols = $line -split "`t", 3
        if ($cols.Length -eq 3) {
          $subject = ($cols[2] -replace '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '' -replace '[A-Za-z]:\\[^\s]+', '').Trim()
          if ($subject) {
            $recentCommits += [ordered]@{ date = $cols[0].Trim(); sha = $cols[1].Trim(); subject = $subject }
          }
        }
      }
    }
  } catch {}
  $manifestObj = [ordered]@{
    releaseId = $releaseId
    commitShort = $shortSha
    deployedAt = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ssK")
    recentCommits = $recentCommits
  }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($ManifestPath, ($manifestObj | ConvertTo-Json -Depth 4), $utf8NoBom)

  Write-Host "[2/5] Packing release ${releaseId}..."
  $StageTar = Join-Path $env:TEMP "voiceroom-release-${releaseId}.tar.gz"
  if (Test-Path $StageTar) { Remove-Item $StageTar -Force }

  try {
    tar -czf $StageTar dist skills migrations package.json package-lock.json release-manifest.json
    if ($LASTEXITCODE -ne 0) { throw "tar pack failed" }

    $remoteTar = "${RemoteBase}/voiceroom-release-${releaseId}.tar.gz"
    Write-Host "[3/5] Uploading tarball to ${SshHost}:${remoteTar}..."
    scp -o BatchMode=yes -o ConnectTimeout=15 $StageTar "${SshHost}:${remoteTar}"
    if ($LASTEXITCODE -ne 0) { throw "scp upload failed" }

    Write-Host "[4/5] Deploying ${releaseId} atomically with health verification & auto-rollback..."
    Invoke-RemoteBash -ScriptArgs @("deploy", $RemoteBase, $releaseId, $remoteTar, "$KeepReleases")
    Write-Host "[5/5] Release ${releaseId} is live and verified."
  } finally {
    if (Test-Path $StageTar) { Remove-Item $StageTar -Force -ErrorAction SilentlyContinue }
    if (Test-Path $ManifestPath) { Remove-Item $ManifestPath -Force -ErrorAction SilentlyContinue }
  }
} finally {
  Pop-Location
}
