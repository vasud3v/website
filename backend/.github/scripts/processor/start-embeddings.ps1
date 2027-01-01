param(
  [int]$Limit = 50,
  [int]$SleepSeconds = 600
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path 'D:/videos' | Out-Null
$runId = if ($env:GITHUB_RUN_ID) { $env:GITHUB_RUN_ID } else { Get-Date -Format 'yyyyMMddHHmmss' }
$loop = Join-Path (Get-Location).Path '.github/scripts/processor/embed-loop.ps1'
if (-not (Test-Path $loop)) {
  Write-Host "::warning::embed loop script not found at $loop"
  exit 0
}
$outLog = "D:/videos/embed-worker-$runId.out.log"
$errLog = "D:/videos/embed-worker-$runId.err.log"
$argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $loop, '-Limit', "$Limit", '-SleepSeconds', "$SleepSeconds")
Start-Process -FilePath 'pwsh' -ArgumentList $argList -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
Start-Sleep -Seconds 3
Write-Host "Started phase-3 embedding loop in background (limit=$Limit, sleep=${SleepSeconds}s)"
