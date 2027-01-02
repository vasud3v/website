param(
  [int]$Workers = 3
)
$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path 'D:/videos' | Out-Null
$runId = if ($env:GITHUB_RUN_ID) { $env:GITHUB_RUN_ID } else { Get-Date -Format 'yyyyMMddHHmmss' }
$loopScript = Join-Path (Get-Location).Path '.github/scripts/processor/clipworker-loop.ps1'
if (-not (Test-Path $loopScript)) {
  Write-Host "::error::clipworker loop script not found at $loopScript"
  exit 1
}
for ($i = 1; $i -le $Workers; $i++) {
  $workerId = "clipworker-leader-$i"
  $outLog = "D:/videos/clipworker-$workerId-$runId.out.log"
  $errLog = "D:/videos/clipworker-$workerId-$runId.err.log"
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $loopScript, '-WorkerId', $workerId, '-RunId', $runId)
  try {
    Start-Process -FilePath 'pwsh' -ArgumentList $argList -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  } catch {
    Write-Host "::warning::failed to start $workerId : $($_.Exception.Message)"
  }
}
Start-Sleep -Seconds 6
$alive = @(Get-Process clipworker -ErrorAction SilentlyContinue).Count
Write-Host "Started $Workers clipworker loop(s) (run $runId); $alive clipworker process(es) alive"
if ($alive -eq 0) {
  Write-Host '::warning::no clipworker process alive after 6s'
  # clipworker-loop.ps1 writes clipworker-<worker>-<run>.events.log (dot before
  # events), so the old clipworker-*-events.log glob never matched anything.
  Get-ChildItem 'D:/videos/clipworker-*.events.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 3 | ForEach-Object {
    Write-Host "--- $($_.Name) ---"
    Get-Content $_.FullName -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
  }
  Get-ChildItem 'D:/videos/clipworker-*.err.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 3 | ForEach-Object {
    Write-Host "--- $($_.Name) (stderr) ---"
    Get-Content $_.FullName -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
  }
}
