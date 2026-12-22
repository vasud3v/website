# Best-effort install of the Uploadg Cloudflare/proxy fallback helper deps.
# Never fails the processor job: the Go downloader keeps its direct/root-page
# path when Python or the helper packages are unavailable.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
  $py = Get-Command py -ErrorAction SilentlyContinue
  if (-not $py) {
    Write-Host "  Python not found - Uploadg CF/proxy fallback disabled" -ForegroundColor Yellow
    exit 0
  }
  $pyExe = 'py'
  $pyArgs = @('-3')
} else {
  $pyExe = $py.Source
  $pyArgs = @()
}

$req = 'backend/requirements-uploadg.txt'
if (-not (Test-Path $req)) {
  Write-Host "  $req missing - Uploadg CF fallback disabled" -ForegroundColor Yellow
  exit 0
}
$t0 = Get-Date
$ok = $false
for ($i = 1; $i -le 2 -and -not $ok; $i++) {
  & $pyExe @pyArgs -m pip install --quiet --disable-pip-version-check -r $req 2>&1 | Out-Host
  if ($LASTEXITCODE -eq 0) { $ok = $true } else { Start-Sleep -Seconds 5 }
}
if (-not $ok) {
  Write-Host "  pip install failed - Uploadg CF/proxy fallback disabled" -ForegroundColor Yellow
  exit 0
}
$check = & $pyExe @pyArgs -c "import curl_cffi; from scrapling.fetchers import StealthyFetcher; print('uploadg CF deps ready')" 2>&1
Write-Host ("  " + ($check -join " ") + (" ({0:N0}s)" -f ((Get-Date) - $t0).TotalSeconds)) -ForegroundColor DarkGray
exit 0
