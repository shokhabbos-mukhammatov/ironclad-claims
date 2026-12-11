# Resets the demo: fresh sample data with identities UNresolved (so the fraud ring appears live during
# detect_ring), and re-registers the recorded naive baseline run so the cost comparison can find it.
# Usage: powershell -ExecutionPolicy Bypass -File demo-reset.ps1 [-BaselineWf claim-CLM-1017-n1]
# Default baseline: a naive (no-ledger) crash run recorded with the CURRENT agent deploy (Relate tools via
# Nasiko's MCP gateway), so the with/without-ledger comparison is like for like.
param([string]$BaselineWf = "claim-CLM-1017-257297", [string]$Graph = "http://127.0.0.1:7400")
$ErrorActionPreference = "Stop"
$seed = Invoke-RestMethod -Method Post -Uri "$Graph/admin/seed?reset=true&resolve=false"
Write-Host "seeded: $($seed | ConvertTo-Json -Compress)"
# The baseline's turns and tokens live in Nasiko; only the run record needs to exist again in Relate.
$body = @{ wf = $BaselineWf; claimId = "CLM-1017"; mode = "naive" } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "$Graph/runs" -ContentType "application/json" -Body $body | Out-Null
$ring = Invoke-RestMethod -Method Post -Uri "$Graph/claims/CLM-1017/ring"
Write-Host "CLM-1017 before resolution: $($ring.unresolvedMembers.Count) claims, score $($ring.unresolvedScore)"
Write-Host "baseline $BaselineWf registered; open http://localhost:3000"
