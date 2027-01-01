$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path D:/videos | Out-Null
$t0 = Get-Date
$out = & go build -o chaturbate-dvr.exe . 2>&1
if ($LASTEXITCODE -ne 0) {
  $out | Write-Host
  throw "go build failed with exit code $LASTEXITCODE"
}
if (-not (Test-Path chaturbate-dvr.exe)) { throw "build produced no binary" }
$out2 = & go build -o clipworker.exe ./cmd/clipworker 2>&1
if ($LASTEXITCODE -ne 0) {
  $out2 | Write-Host
  throw "go build clipworker failed with exit code $LASTEXITCODE"
}
if (-not (Test-Path clipworker.exe)) { throw "build produced no clipworker binary" }
$out3 = & go build -o backfillclips.exe ./cmd/backfillclips 2>&1
if ($LASTEXITCODE -ne 0) {
  $out3 | Write-Host
  throw "go build backfillclips failed with exit code $LASTEXITCODE"
}
if (-not (Test-Path backfillclips.exe)) { throw "build produced no backfillclips binary" }
$out4 = & go build -o backfillfeatures.exe ./cmd/backfillfeatures 2>&1
if ($LASTEXITCODE -ne 0) {
  $out4 | Write-Host
  throw "go build backfillfeatures failed with exit code $LASTEXITCODE"
}
if (-not (Test-Path backfillfeatures.exe)) { throw "build produced no backfillfeatures binary" }
$mb = [math]::Round((Get-Item chaturbate-dvr.exe).Length / 1MB, 1)
$mb2 = [math]::Round((Get-Item clipworker.exe).Length / 1MB, 1)
$mb3 = [math]::Round((Get-Item backfillclips.exe).Length / 1MB, 1)
$mb4 = [math]::Round((Get-Item backfillfeatures.exe).Length / 1MB, 1)
$sec = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1)
Write-Host "  OK  built chaturbate-dvr.exe  ($mb MB in ${sec}s)" -ForegroundColor Green
Write-Host "  OK  built clipworker.exe      ($mb2 MB)" -ForegroundColor Green
Write-Host "  OK  built backfillclips.exe   ($mb3 MB)" -ForegroundColor Green
Write-Host "  OK  built backfillfeatures.exe ($mb4 MB)" -ForegroundColor Green
