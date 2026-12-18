# Shared helpers for the ops scripts (dot-sourced; Windows PowerShell 5.1). ASCII only: 5.1 misreads BOM-less UTF-8.
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest's progress bar slows every call in 5.1

$Root       = Split-Path -Parent $PSScriptRoot          # ...\durable-hack\ironclad
$Hack       = Split-Path -Parent $Root                  # ...\durable-hack
$Data       = Join-Path $Hack 'ironclad-data'
$Logs       = Join-Path $Data 'logs'
$LeaseFile  = Join-Path $Data 'backend.lease'
$NasikoDir  = Join-Path $Hack 'nasiko'
$DiagridExe = "$env:APPDATA\npm\node_modules\@diagrid\cli\node_modules\@diagrid\cli-win32-x64\bin\diagrid.exe"
$Graph = 'http://127.0.0.1:7400'; $Orch = 'http://127.0.0.1:8002'; $Ui = 'http://localhost:3000'; $Dashboard = 'http://localhost:8080'

# A terminal opened before an install holds a stale PATH; docker, uv and node are on the registry PATH.
$env:PATH = [Environment]::GetEnvironmentVariable('PATH', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('PATH', 'User')
# Windows does not set HOME by default; without it the Diagrid CLI looks for its login in .\.diagrid of the current folder.
$env:HOME = $env:USERPROFILE

# The three host processes. sig = command line of any process of that service, so one that is still
# starting (not listening yet) or a dev session left behind by a dead worker is found too.
$Svc = [ordered]@{
    graph        = @{ port = 7400; run = "$Root\graph\run.ps1";        sig = 'app:app .*--port 7400' }
    orchestrator = @{ port = 8002; run = "$Root\orchestrator\run.ps1"; sig = 'dev run -f \S*dev(-timeout)?\.yaml' }
    ui           = @{ port = 3000; run = $null;                        sig = 'ironclad\\web\\node_modules\\.*next' }
}

function Get-Http([string]$Url, [int]$TimeoutSec = 5) {
    try {
        $r = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec $TimeoutSec
        $body = $r.Content
        try { $body = $r.Content | ConvertFrom-Json } catch { }
        @{ ok = $true; status = [int]$r.StatusCode; body = $body }
    } catch { @{ ok = $false; status = 0; err = $_.Exception.Message } }
}

# Runs a native exe with a hard timeout (kills its tree on timeout). -> @{done; code; out; err}
function Invoke-Timed([string]$Exe, [string[]]$ArgList, [int]$TimeoutMs, [string]$Dir = $PWD.Path) {
    $out = [IO.Path]::GetTempFileName(); $err = [IO.Path]::GetTempFileName()
    $p = Start-Process -FilePath $Exe -ArgumentList $ArgList -WorkingDirectory $Dir -NoNewWindow -PassThru `
        -RedirectStandardOutput $out -RedirectStandardError $err
    $null = $p.Handle   # 5.1: ExitCode stays empty unless the handle was opened before the exit
    $done = $p.WaitForExit($TimeoutMs)
    if (-not $done) { $null = & taskkill.exe /T /F /PID $p.Id 2>$null }
    $code = $null; if ($done) { $code = $p.ExitCode }
    $r = @{ done = $done; code = $code; out = [string](Get-Content $out -Raw); err = [string](Get-Content $err -Raw) }
    Remove-Item $out, $err -ErrorAction SilentlyContinue
    $r
}

function Get-ProcTable { $t = @{}; Get-CimInstance Win32_Process | ForEach-Object { $t[[int]$_.ProcessId] = $_ }; $t }

function Get-ListenerPid([int]$Port) {
    Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -First 1
}

# Our stack's process names and the command lines they must have; anything else (the user's own shell,
# Claude, an editor) ends the walk to the launcher, so it is never killed.
$StackProc = @{
    'python.exe' = 'ironclad|main\.py|uvicorn'; 'uvicorn.exe' = 'app:app'; 'uv.exe' = 'uvicorn|dev run'
    'diagrid.exe' = 'dev run'; 'node.exe' = 'next|npm-cli'; 'cmd.exe' = 'npm|next'; 'powershell.exe' = 'run\.ps1'
}
function Get-LauncherPid([int]$ProcessId, $Procs) {
    $top = $ProcessId
    while ($true) {
        $me = $Procs[$top]; if (-not $me) { break }
        $parent = $Procs[[int]$me.ParentProcessId]; if (-not $parent) { break }
        if ($parent.CreationDate -gt $me.CreationDate) { break }   # pid reused by a younger, unrelated process
        $re = $StackProc[$parent.Name.ToLower()]
        if (-not $re -or $parent.CommandLine -notmatch $re) { break }
        $top = [int]$parent.ProcessId
    }
    $top
}

# Every process of a service: its port listener plus anything with its command line.
function Get-SvcPids([string]$Name, $Procs) {
    $s = $Svc[$Name]; $ids = @()
    $l = Get-ListenerPid $s.port; if ($l) { $ids += [int]$l }
    $ids += @($Procs.Values | Where-Object { $_.CommandLine -match $s.sig } | ForEach-Object { [int]$_.ProcessId })
    @($ids | Select-Object -Unique)
}

# Orchestrator dev sessions: the diagrid.exe processes (uv.exe above each one has the same command line).
function Get-DevSessions($Procs) {
    @($Procs.Values | Where-Object { $_.Name -eq 'diagrid.exe' -and $_.CommandLine -match $Svc.orchestrator.sig })
}

function Test-DockerEngine {
    $docker = (Get-Command docker -ErrorAction SilentlyContinue).Source
    if (-not $docker) { return @{ ok = $false; why = 'docker CLI not on PATH (Docker Desktop not installed?)' } }
    $r = Invoke-Timed $docker @('info', '--format', '{{.ServerVersion}}') 20000
    if (-not $r.done) { return @{ ok = $false; why = 'docker info hung 20 s (engine still starting?)' } }
    if ($r.code -ne 0) { return @{ ok = $false; why = "engine down: $((($r.err + $r.out) -split "`n" | Where-Object { $_.Trim() } | Select-Object -First 1))" } }
    @{ ok = $true; version = $r.out.Trim() }
}

# Nasiko compose services + the agent/MCP containers Nasiko itself runs. -> @{bad=[...]; services; agents; running=@{name=$true}}
function Get-NasikoState {
    Push-Location $NasikoDir
    try { $services = @(& docker compose config --services 2>$null | Where-Object { $_ }) } finally { Pop-Location }
    $all = @(& docker ps -a --format '{{json .}}' 2>$null | ForEach-Object { $_ | ConvertFrom-Json })
    $bad = @(); $running = @{}
    foreach ($c in $all) { if ($c.State -eq 'running' -and $c.Status -notmatch 'unhealthy|health: starting') { $running[$c.Names] = $true } }
    foreach ($s in $services) {
        $c = $all | Where-Object { $_.Names -eq "nasiko-$s-1" }
        if (-not $c) { $bad += "$s missing" } elseif (-not $running[$c.Names]) { $bad += "$s $($c.Status)" }
    }
    $agents = @($all | Where-Object { $_.Names -like 'nasiko-agent-*' })
    foreach ($a in $agents) { if (-not $running[$a.Names]) { $bad += "$($a.Names) $($a.Status)" } }
    @{ bad = $bad; services = $services; agents = $agents; running = $running }
}

# Backend lease (one actor changes live state at a time). Returns $true when this call created the lease (the caller must release it),
# $false when $Owner already holds it (an outer script took it).
function Enter-Lease([string]$Owner, [string]$Purpose) {
    while ($true) {
        try {
            $fs = [IO.File]::Open($LeaseFile, 'CreateNew', 'Write')
            $w = New-Object IO.StreamWriter($fs)
            $w.WriteLine("$Owner | $Purpose | $((Get-Date).ToUniversalTime().ToString('o'))"); $w.Close()
            Write-Host "lease acquired: $Purpose"; return $true
        } catch [System.IO.IOException] {
            $held = [string](Get-Content $LeaseFile -Raw -ErrorAction SilentlyContinue)
            if (-not $held) { continue }                              # released meanwhile: retry now
            if ($held.StartsWith("$Owner |")) { return $false }
            $age = ((Get-Date) - (Get-Item $LeaseFile).LastWriteTime).TotalMinutes
            if ($age -gt 20) {
                Write-Host "taking over a stale lease ($([int]$age) min old): $($held.Trim())" -ForegroundColor Yellow
                Remove-Item $LeaseFile -Force; continue
            }
            Write-Host "lease held ($($held.Trim())); waiting 30 s"; Start-Sleep -Seconds 30
        }
    }
}
function Exit-Lease([string]$Owner) {
    $held = [string](Get-Content $LeaseFile -Raw -ErrorAction SilentlyContinue)
    if ($held.StartsWith("$Owner |")) { Remove-Item $LeaseFile -Force; Write-Host 'lease released' }
}
