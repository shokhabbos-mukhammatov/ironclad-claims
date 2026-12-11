# Read-only demo readiness checklist. Exit 0 only when every gating check is green.
# WARN lines (keep-awake) are advice and do not gate.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File ops\preflight.ps1 [-LeaseOwner <name>]
#   -LeaseOwner: a lease held by this owner counts as green (start-all/demo-prep pass their own).
param([string]$LeaseOwner = '')
. "$PSScriptRoot\lib.ps1"

$script:fails = 0
function Check([string]$Name, [bool]$Ok, [string]$Detail, [switch]$Warn) {
    $tag = 'PASS'; $color = 'Green'
    if (-not $Ok) { if ($Warn) { $tag = 'WARN'; $color = 'Yellow' } else { $tag = 'FAIL'; $color = 'Red'; $script:fails++ } }
    Write-Host ('[{0}] {1,-20} {2}' -f $tag, $Name, $Detail) -ForegroundColor $color
}

Write-Host "Ironclad preflight  $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
$procs = Get-ProcTable

# 1. Docker engine
$engine = Test-DockerEngine
if ($engine.ok) { Check 'Docker engine' $true "up (server $($engine.version))" } else { Check 'Docker engine' $false $engine.why }

# 2. Nasiko containers + dashboard
$nas = $null
if ($engine.ok) {
    $nas = Get-NasikoState
    $dash = Get-Http $Dashboard 10
    $why = @($nas.bad)
    if ($nas.services.Count -eq 0) { $why += 'docker compose config listed no services' }
    if ($dash.status -ne 200) { $why += "dashboard :8080 not 200 ($($dash.err))" }
    Check 'Nasiko containers' ($why.Count -eq 0) $(if ($why.Count) { $why -join '; ' } else {
        "$($nas.services.Count)/$($nas.services.Count) services + $($nas.agents.Count) agent/MCP containers running; dashboard 200" })
} else { Check 'Nasiko containers' $false 'skipped: Docker engine down' }

# 3. Agents 3/3 (Nasiko's view via the graph; Nasiko keeps 'running' in its DB, so also check the container)
$an = Get-Http "$Graph/health/nasiko" 20
if (-not $an.ok) { Check 'Nasiko agents' $false "GET :7400/health/nasiko failed: $($an.err)" }
elseif (-not $an.body.available) { Check 'Nasiko agents' $false "Nasiko unavailable: $($an.body.error)" }
else {
    $why = @()
    foreach ($a in $an.body.agents) {
        if ($a.status -ne 'running') { $why += "$($a.role) is $($a.status)" }
        elseif ($nas -and -not $nas.running["nasiko-agent-$($a.id)"]) { $why += "$($a.role) container not running" }
    }
    if (@($an.body.agents).Count -ne 3) { $why += "$(@($an.body.agents).Count) agents listed, want 3" }
    Check 'Nasiko agents' ($why.Count -eq 0) $(if ($why.Count) { $why -join '; ' } else {
        "3/3 running ($((@($an.body.agents) | ForEach-Object { $_.role }) -join ', '))" })
}

# 4. Graph service
$g = Get-Http "$Graph/health" 10
if ($g.ok -and $g.body.ok -and $g.body.nodeCount -gt 0) { Check 'Graph :7400' $true "ok, $($g.body.nodeCount) nodes" }
elseif ($g.ok) { Check 'Graph :7400' $false "unhealthy: $($g.body | ConvertTo-Json -Compress)" }
else { Check 'Graph :7400' $false "down: $($g.err)" }

# 5. Orchestrator: health, agents mode, exactly one dev session on dev.yaml
$o = Get-Http "$Orch/health" 10
$sessions = @(Get-DevSessions $procs)   # @(): a function returning one item unrolls it
$why = @()
if (-not $o.ok) { $why += "down: $($o.err)" }
elseif ($o.body.agents -ne 'nasiko') { $why += "agents=$($o.body.agents), want nasiko" }
if ($sessions.Count -ne 1) { $why += "$($sessions.Count) diagrid dev sessions, want exactly 1" }
elseif ($sessions[0].CommandLine -notmatch '-f dev\.yaml') { $why += "dev session runs '$($sessions[0].CommandLine -replace '.*-f (\S+).*', '$1')', want dev.yaml" }
Check 'Orchestrator :8002' ($why.Count -eq 0) $(if ($why.Count) { $why -join '; ' } else {
    "pid $($o.body.pid), agents=nasiko, approvalTimeoutS=$($o.body.approvalTimeoutS), 1 dev session (dev.yaml)" })

# 6. Worker heartbeat (seen by the graph)
$w = Get-Http "$Graph/worker/status" 10
if (-not $w.ok) { Check 'Worker' $false "GET :7400/worker/status failed: $($w.err)" }
elseif (-not $w.body.alive) { Check 'Worker' $false "not alive (last pid $($w.body.pid))" }
elseif ($o.ok -and $w.body.pid -ne $o.body.pid) { Check 'Worker' $false "heartbeat pid $($w.body.pid) != orchestrator pid $($o.body.pid)" }
else {
    $ago = [math]::Round(([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [int64]$w.body.lastBeat) / 1000, 1)
    Check 'Worker' $true "alive, pid $($w.body.pid), last heartbeat $ago s ago"
}

# 7. UI (the first request after a start compiles the page: allow 60 s)
$u = Get-Http $Ui 60
Check 'UI :3000' ($u.status -eq 200) $(if ($u.status -eq 200) { 'HTTP 200' } else { "not 200: $($u.err)" })

# 8. Diagrid CLI login. whoami opens a browser login when logged out, so it is killed after 15 s.
if (-not (Test-Path "$env:USERPROFILE\.diagrid\creds")) { Check 'Diagrid login' $false "no $env:USERPROFILE\.diagrid\creds: run 'diagrid login' yourself" }
elseif (-not (Test-Path $DiagridExe)) { Check 'Diagrid login' $false "diagrid.exe not found at the npm global path" }
else {
    $r = Invoke-Timed $DiagridExe @('whoami') 15000
    if ($r.done -and $r.code -eq 0) { Check 'Diagrid login' $true 'logged in (whoami exit 0)' }
    elseif (-not $r.done) { Check 'Diagrid login' $false "whoami still running after 15 s (killed): login expired? run 'diagrid login' yourself" }
    else { Check 'Diagrid login' $false "whoami exit $($r.code): run 'diagrid login' yourself" }
}

# 9. Backend lease (someone holding it is changing live state right now)
$held = [string](Get-Content $LeaseFile -Raw -ErrorAction SilentlyContinue)
if (-not $held) { Check 'Backend lease' $true 'free' }
else {
    $age = [int]((Get-Date) - (Get-Item $LeaseFile).LastWriteTime).TotalMinutes
    $stale = ''; if ($age -gt 20) { $stale = ' (STALE: >20 min, may be taken over)' }
    $mine = $LeaseOwner -and $held.StartsWith("$LeaseOwner |")
    Check 'Backend lease' $mine "held for $age min: $($held.Trim())$stale"
}

# 10. Keep-awake (advice only). powercfg /requests needs admin, so look for known keepers + the sleep timeout.
$keepers = @($procs.Values | Where-Object { ($_.Name -eq 'powershell.exe' -and $_.CommandLine -match 'keep-awake\.ps1' -and $_.CommandLine -notmatch '-Stop') -or $_.Name -eq 'PowerToys.Awake.exe' })
$onAc = $true; $bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue
if ($bat) { $onAc = $bat.BatteryStatus -ne 1 }   # 1 = discharging
$q = powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
$line = $q | Where-Object { $_ -match $(if ($onAc) { 'Current AC Power Setting Index' } else { 'Current DC Power Setting Index' }) }
$sleepSec = if ($line) { [Convert]::ToInt32(($line -split ':')[1].Trim(), 16) } else { -1 }
$src = if ($onAc) { 'on AC' } else { 'on battery' }
if ($keepers.Count) { Check 'Keep-awake' $true "held by $($keepers[0].Name) pid $($keepers[0].ProcessId) (closing the lid can still sleep)" }
elseif ($sleepSec -eq 0) { Check 'Keep-awake' $true "sleep disabled $src" }
else { Check 'Keep-awake' $false "sleeps after $([int]($sleepSec / 60)) min idle $src; start ops\keep-awake.ps1 (demo-prep does)" -Warn }

if ($script:fails) { Write-Host "PREFLIGHT: $($script:fails) red" -ForegroundColor Red; exit 1 }
Write-Host 'PREFLIGHT: ALL GREEN' -ForegroundColor Green; exit 0
