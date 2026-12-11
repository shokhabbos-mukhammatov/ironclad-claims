# One command before going on stage: start-all, the soft demo reset (re-hides the fraud ring, keeps every
# evidence run), keep-awake, preflight, then opens the UI. Holds the backend lease for start + reset only.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File ops\demo-prep.ps1
param([string]$LeaseOwner = 'ops-demo-prep')
. "$PSScriptRoot\lib.ps1"

$own = Enter-Lease $LeaseOwner 'demo-prep: start-all + soft demo reset'
try {
    & "$PSScriptRoot\start-all.ps1" -LeaseOwner $LeaseOwner -NoPreflight
    if ($LASTEXITCODE) { Write-Host 'start-all reported a problem (see above); running the reset anyway' -ForegroundColor Yellow }
    Write-Host 'Soft demo reset'
    try { & "$Root\demo-reset.ps1" } catch { Write-Host "demo-reset FAILED: $($_.Exception.Message)" -ForegroundColor Red }
} finally { if ($own) { Exit-Lease $LeaseOwner } }

$procs = Get-ProcTable
if (-not @($procs.Values | Where-Object { $_.Name -eq 'powershell.exe' -and $_.CommandLine -match 'keep-awake\.ps1' -and $_.CommandLine -notmatch '-Stop' }).Count) {
    Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSScriptRoot\keep-awake.ps1`""
    Start-Sleep -Seconds 2
}

& "$PSScriptRoot\preflight.ps1"
$code = $LASTEXITCODE
Start-Process $Ui
exit $code
