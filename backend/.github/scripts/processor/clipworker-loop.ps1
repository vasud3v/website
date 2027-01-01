param(
  [string]$WorkerId = 'clipworker-leader',
  [string]$RunId = 'local'
)
$ErrorActionPreference = 'Continue'
$env:CLIP_WORKER_ID = $WorkerId
$log = "D:/videos/clipworker-$WorkerId-$RunId.events.log"
while ($true) {
  Add-Content -Path $log -Value "$(Get-Date -Format o) clipworker-loop: launching $WorkerId"
  try {
    & .\clipworker.exe *>> $log
    $code = $LASTEXITCODE
  } catch {
    $code = -1
    Add-Content -Path $log -Value "$(Get-Date -Format o) clipworker-loop: launch error: $($_.Exception.Message)"
  }
  Add-Content -Path $log -Value "$(Get-Date -Format o) clipworker-loop: $WorkerId exited code $code; restarting in 5s"
  Start-Sleep -Seconds 5
}
