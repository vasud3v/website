param(
  [int]$Limit = 50,
  [int]$SleepSeconds = 600
)
$ErrorActionPreference = 'Continue'
$runId = if ($env:GITHUB_RUN_ID) { $env:GITHUB_RUN_ID } else { Get-Date -Format 'yyyyMMddHHmmss' }
$log = "D:/videos/embed-worker-$runId.log"
New-Item -ItemType Directory -Force -Path 'D:/videos' | Out-Null

$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
  Add-Content -Path $log -Value "$(Get-Date -Format o) embed-loop: python not found; disabled"
  exit 0
}
$hasNumpy = $false
try {
  & python -c "import numpy" 2>$null
  $hasNumpy = ($LASTEXITCODE -eq 0)
} catch {
  $hasNumpy = $false
}
if (-not $hasNumpy) {
  Add-Content -Path $log -Value "$(Get-Date -Format o) embed-loop: numpy missing; attempting install"
  try {
    & python -m pip install --quiet --disable-pip-version-check numpy 2>$null
    & python -c "import numpy" 2>$null
    $hasNumpy = ($LASTEXITCODE -eq 0)
  } catch {
    $hasNumpy = $false
  }
}
if (-not $hasNumpy) {
  Add-Content -Path $log -Value "$(Get-Date -Format o) embed-loop: numpy unavailable; skipping embeddings"
  exit 0
}

while ($true) {
  Add-Content -Path $log -Value "$(Get-Date -Format o) embed-loop: pass start (limit=$Limit)"
  try {
    & python ml/embed_worker.py --from-db --limit $Limit --order asc --skip-existing --upload *>> $log
    Add-Content -Path $log -Value "$(Get-Date -Format o) embed-loop: pass exit $LASTEXITCODE"
  } catch {
    Add-Content -Path $log -Value "$(Get-Date -Format o) embed-loop: error $($_.Exception.Message)"
  }
  Start-Sleep -Seconds $SleepSeconds
}
