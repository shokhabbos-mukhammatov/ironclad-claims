# Stops the UI, orchestrator and graph process trees (found by listening port and command line, then walked
# up to their launcher; the user's own shell is never killed). Docker/Nasiko stay up unless -All.
# Takes the backend lease (or uses the caller's when -LeaseOwner already holds it).
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File ops\stop-all.ps1 [-All] [-LeaseOwner ops]
param([switch]$All, [string]$LeaseOwner = 'ops')
. "$PSScriptRoot\lib.ps1"
$t0 = Get-Date

function Stop-Svc([string]$Name) {
    $procs = Get-ProcTable
    $tops = @(Get-SvcPids $Name $procs | ForEach-Object { Get-LauncherPid $_ $procs } | Select-Object -Unique)
    if (-not $tops.Count) { Write-Host "  $Name not running"; return }
    foreach ($t in $tops) {
        Write-Host "  $Name : taskkill /T /F $t ($($procs[$t].Name))"
        $null = & taskkill.exe /T /F /PID $t 2>$null
    }
}

$own = Enter-Lease $LeaseOwner 'stop-all: stopping graph, orchestrator, UI'
try {
    Write-Host 'UI'
    Stop-Svc 'ui'

    Write-Host 'Orchestrator'
    # Kill the real interpreter first, like a crash: the diagrid dev session then exits with its app
    # and closes its session itself. Whatever is left after 30 s is killed as a tree.
    $l = Get-ListenerPid $Svc.orchestrator.port
    if ($l) {
        Write-Host "  killing worker pid $l"; $null = & taskkill.exe /F /PID $l 2>$null
        $k0 = Get-Date; $end = $k0.AddSeconds(30)
        while ((Get-Date) -lt $end -and @(Get-DevSessions (Get-ProcTable)).Count) { Start-Sleep -Milliseconds 500 }
        Write-Host ("  dev sessions left after {0:N1} s: {1}" -f ((Get-Date) - $k0).TotalSeconds, @(Get-DevSessions (Get-ProcTable)).Count)
    }
    Stop-Svc 'orchestrator'

    Write-Host 'Graph'
    Stop-Svc 'graph'

    if ($All) {
        Write-Host 'Nasiko + agent containers'
        $agents = @(& docker ps --format '{{.Names}}' | Where-Object { $_ -like 'nasiko-agent-*' })
        if ($agents.Count) { & docker stop @agents | Out-Null }
        $r = Invoke-Timed (Get-Command docker).Source @('compose', 'stop') 180000 $NasikoDir
        ($r.err + $r.out) -split "`n" | Where-Object { $_.Trim() } | ForEach-Object { Write-Host "  $_" }
    }
} finally { if ($own) { Exit-Lease $LeaseOwner } }

Start-Sleep -Seconds 1
$procs = Get-ProcTable; $left = @()
foreach ($n in $Svc.Keys) { if (@(Get-SvcPids $n $procs).Count) { $left += $n } }
if ($left.Count) { Write-Host "STILL RUNNING: $($left -join ', ')" -ForegroundColor Red; exit 1 }
Write-Host "stop-all done in $([int]((Get-Date) - $t0).TotalSeconds) s: graph, orchestrator, UI stopped$(if ($All) { '; Nasiko stopped' })" -ForegroundColor Green
exit 0
