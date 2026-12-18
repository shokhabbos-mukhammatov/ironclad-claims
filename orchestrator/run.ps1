# Starts the orchestrator under `diagrid dev run` as app id ironclad-orchestrator in project default.
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File run.ps1 [-File dev.yaml]
param([string]$File = "dev.yaml")
# The npm shim is not an .exe, so `uv run` needs the real diagrid.exe on PATH (Windows only).
$env:PATH = "$env:APPDATA\npm\node_modules\@diagrid\cli\node_modules\@diagrid\cli-win32-x64\bin;" + $env:PATH
# Windows does not set HOME by default; without it the Diagrid CLI keeps its login in .\.diagrid of the current folder.
$env:HOME = $env:USERPROFILE
$env:PYTHONUNBUFFERED = "1"
Set-Location $PSScriptRoot
uv run diagrid dev run -f $File --project default --approve
