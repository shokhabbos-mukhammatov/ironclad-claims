# Keeps the laptop and its display awake while this process lives (a power request, like a video player;
# no power setting is changed). Closing the lid can still sleep the laptop.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File ops\keep-awake.ps1 [-Stop]
#   demo-prep starts it hidden; -Stop ends every running copy.
param([switch]$Stop)
if ($Stop) {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
        Where-Object { $_.CommandLine -match 'keep-awake\.ps1' -and $_.CommandLine -notmatch '-Stop' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host "stopped keep-awake pid $($_.ProcessId)" }
    return
}
Add-Type -Namespace Ops -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
# ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED = 0x80000003, held until this thread ends
if ([Ops.Power]::SetThreadExecutionState([uint32]2147483651) -eq 0) { throw 'SetThreadExecutionState failed' }
Write-Host "keep-awake on (pid $PID)"
while ($true) { Start-Sleep -Seconds 3600 }
