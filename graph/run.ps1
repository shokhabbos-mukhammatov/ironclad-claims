# Starts the Ironclad graph service on http://127.0.0.1:7400 (the only process that writes the Relate store).
# If the execution policy blocks this script: powershell -ExecutionPolicy Bypass -File .\run.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
# Default store: ..\..\ironclad-data\relate, next to the repo (keep it out of synced folders such as OneDrive).
if (-not $env:IRONCLAD_RELATE_PATH) { $env:IRONCLAD_RELATE_PATH = Join-Path $PSScriptRoot "..\..\ironclad-data\relate" }
uv run --python 3.13 uvicorn app:app --host 127.0.0.1 --port 7400
