# Starts the Ironclad graph service on http://127.0.0.1:7400 (the only process that writes the Relate store).
# If the execution policy blocks this script: powershell -ExecutionPolicy Bypass -File .\run.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not $env:IRONCLAD_RELATE_PATH) { $env:IRONCLAD_RELATE_PATH = "C:\Users\muham\dev\durable-hack\ironclad-data\relate" }
uv run --python 3.13 uvicorn app:app --host 127.0.0.1 --port 7400
