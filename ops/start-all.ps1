# Idempotent: starts only what is down, in dependency order (Docker Desktop, Nasiko, graph, orchestrator, UI),
# waits for each to be healthy, then runs preflight. Never starts a second graph or orchestrator next to a
# healthy or still-starting one (two Relate writers = "storage locked"; two dev sessions fight over one app id).
# Takes the backend lease only when it has to start something. Logs: ironclad-data\logs\<service>-<time>.*.log
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File ops\start-all.ps1 [-LeaseOwner ops] [-NoPreflight]
param([string]$LeaseOwner = 'ops', [int]$TimeoutSec = 180, [switch]$NoPreflight)
. "$PSScriptRoot\lib.ps1"
New-Item -ItemType Directory -Force $Logs | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$t0 = Get-Date
$script:ownLease = $false
function Wait-Until([string]$What, [scriptblock]$Test, [int]$Sec) {
    $start = Get-Date; $end = $start.AddSeconds($Sec)
    while ((Get-Date) -lt $end) {
        if (& $Test) { Write-Host "  $What after $([int]((Get-Date) - $start).TotalSeconds) s" -ForegroundColor Green; return $true }
        Start-Sleep -Seconds 2
    }
    Write-Host "  TIMEOUT: no $What after $Sec s" -ForegroundColor Red; $false
}
function Start-Logged([string]$Name, [string]$Exe, [string[]]$ArgList, [string]$Dir) {
    $out = Join-Path $Logs "$Name-$stamp.out.log"; $err = Join-Path $Logs "$Name-$stamp.err.log"
    $p = Start-Process -FilePath $Exe -ArgumentList $ArgList -WorkingDirectory $Dir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $out -RedirectStandardError $err
    Write-Host "  started $Name (launcher pid $($p.Id)), log $out"
}
# Start the orchestrator as a run.ps1 under Start-Process (a detached node child dies silently on Windows).
function Start-RunPs1([string]$Name) {
    Start-Logged $Name 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$($Svc[$Name].run)`"") (Split-Path $Svc[$Name].run)
}
$graphUp = { $h = Get-Http "$Graph/health" 5; $h.ok -and $h.body.ok }
$orchUp  = { $h = Get-Http "$Orch/health" 5; $w = Get-Http "$Graph/worker/status" 5; $h.ok -and $w.ok -and $w.body.alive -and $w.body.pid -eq $h.body.pid }
$uiUp    = { (Get-Http $Ui 60).status -eq 200 }
$agentsUp = { $a = Get-Http "$Graph/health/nasiko" 20; $a.ok -and $a.body.available -and @($a.body.agents | Where-Object { $_.status -eq 'running' }).Count -eq 3 }

$failed = @()
try {
    # Take the lease before any check that decides to start something: a holder may be restarting a service
    # right now, and its restart must not be mistaken for "down" (that would start a second one).
    $nasQuick = { $e = Test-DockerEngine; $e.ok -and (Get-NasikoState).bad.Count -eq 0 }
    $allUp = (& $nasQuick) -and (& $graphUp) -and (& $agentsUp) -and (& $orchUp) -and (Get-Http $Ui 10).status -eq 200
    if ($allUp) { Write-Host 'everything already up; nothing to start (lease not taken)' }
    else { $script:ownLease = Enter-Lease $LeaseOwner 'start-all: starting services that are down' }

    if (-not $allUp) {
        # 1. Docker Desktop
        Write-Host '[1/5] Docker'
        if ((Test-DockerEngine).ok) { Write-Host '  engine already up' }
        else {
            if (-not (Get-Process 'Docker Desktop' -ErrorAction SilentlyContinue)) {
                $exe = Join-Path (Split-Path (Split-Path (Split-Path (Get-Command docker).Source))) 'Docker Desktop.exe'
                Start-Process -FilePath $exe; Write-Host "  started $exe"
            } else { Write-Host '  Docker Desktop is running; waiting for its engine' }
            if (-not (Wait-Until 'Docker engine up' { (Test-DockerEngine).ok } 300)) { throw 'Docker engine did not come up (first-run prompt or WSL update waiting in the Docker Desktop window?)' }
        }

        # 2. Nasiko (compose services; Nasiko's server redeploys its agent containers itself at startup)
        Write-Host '[2/5] Nasiko'
        $nas = Get-NasikoState
        if ($nas.bad.Count -eq 0 -and (Get-Http $Dashboard 10).status -eq 200) { Write-Host '  all containers already running' }
        else {
            Write-Host "  down: $($nas.bad -join '; ')"
            $r = Invoke-Timed (Get-Command docker).Source @('compose', 'up', '-d') 300000 $NasikoDir
            ($r.err + $r.out) -split "`n" | Where-Object { $_.Trim() } | ForEach-Object { Write-Host "  $_" }
            if (-not (Wait-Until 'Nasiko dashboard 200' { (Get-Http $Dashboard 5).status -eq 200 } $TimeoutSec)) { $failed += 'nasiko' }
        }

        # 3. Graph (the only Relate writer)
        Write-Host '[3/5] Graph :7400'
        if (& $graphUp) { Write-Host '  already healthy' }
        elseif (@(Get-SvcPids 'graph' (Get-ProcTable)).Count) {
            Write-Host '  a graph process exists but is not healthy yet; waiting for it instead of starting a second writer'
            if (-not (Wait-Until 'graph healthy' $graphUp $TimeoutSec)) { throw 'graph process exists but never got healthy: run ops\stop-all.ps1, then start-all again' }
        } else {
            Start-RunPs1 'graph'
            if (-not (Wait-Until 'graph healthy' $graphUp $TimeoutSec)) { throw "graph did not get healthy: see $Logs\graph-$stamp.err.log" }
        }

        # Agents: after a reboot Nasiko's server redeploys them at its startup. If that did not happen, start
        # the existing containers (the same thing Nasiko's resume does).
        if (-not (Wait-Until 'Nasiko agents 3/3 running' { (& $agentsUp) -and (Get-NasikoState).bad.Count -eq 0 } 120)) {
            $stopped = @((Get-NasikoState).agents | Where-Object { $_.State -ne 'running' } | ForEach-Object { $_.Names })
            if ($stopped.Count) {
                Write-Host "  docker start $($stopped -join ' ')"; & docker start @stopped | Out-Null
                if (-not (Wait-Until 'Nasiko agents 3/3 running' { (& $agentsUp) -and (Get-NasikoState).bad.Count -eq 0 } 90)) { $failed += 'agents' }
            } else { $failed += 'agents' }
        }

        # 4. Orchestrator (one diagrid dev session per app id)
        Write-Host '[4/5] Orchestrator :8002'
        if (& $orchUp) { Write-Host '  already healthy' }
        else {
            $sessions = @(Get-DevSessions (Get-ProcTable))
            if ($sessions.Count) {
                # Either still starting, or a dev session that exits with its dead app: wait for one of the two.
                Write-Host "  $($sessions.Count) dev session(s) exist; waiting up to 60 s for health or for them to exit"
                $null = Wait-Until 'orchestrator healthy or old session gone' { (& $orchUp) -or @(Get-DevSessions (Get-ProcTable)).Count -eq 0 } 60
            }
            if (& $orchUp) { Write-Host '  healthy (it was starting)' }
            elseif (@(Get-DevSessions (Get-ProcTable)).Count) { throw 'a dev session exists but the orchestrator never got healthy: run ops\stop-all.ps1, then start-all again' }
            else {
                Start-RunPs1 'orchestrator'
                if (-not (Wait-Until 'orchestrator healthy + worker heartbeat' $orchUp $TimeoutSec)) { $failed += 'orchestrator' }
            }
        }

        # 5. UI
        Write-Host '[5/5] UI :3000'
        if ((Get-Http $Ui 10).status -eq 200) { Write-Host '  already up' }
        elseif (@(Get-SvcPids 'ui' (Get-ProcTable)).Count) {
            Write-Host '  a Next.js process exists; waiting for it'
            if (-not (Wait-Until 'UI 200' $uiUp $TimeoutSec)) { $failed += 'ui' }
        } else {
            Start-Logged 'ui' 'cmd.exe' @('/d', '/c', 'npm.cmd run dev -- -p 3000') "$Root\web"
            if (-not (Wait-Until 'UI 200' $uiUp $TimeoutSec)) { $failed += 'ui' }
        }
    }
} catch {
    Write-Host "START-ALL STOPPED: $($_.Exception.Message)" -ForegroundColor Red; $failed += 'aborted'
} finally {
    if ($script:ownLease) { Exit-Lease $LeaseOwner }
}

Write-Host ("start-all finished in {0} s{1}" -f [int]((Get-Date) - $t0).TotalSeconds, $(if ($failed.Count) { "; not up: $($failed -join ', ')" } else { '' }))
if ($NoPreflight) { exit [int]($failed.Count -gt 0) }
& "$PSScriptRoot\preflight.ps1" -LeaseOwner $LeaseOwner
exit $LASTEXITCODE
