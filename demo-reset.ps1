# Prepares the live demo.
#   Default (soft): forget identity resolution only, so the fraud ring is revealed live again during
#   detect_ring, while every recorded run, ledger entry, decision and payout stays (the desk's proof
#   cards and the no-ledger baseline keep working).
#   -Hard: wipe and re-seed the whole store (identities unresolved) and re-register the baseline run record.
# Usage: powershell -ExecutionPolicy Bypass -File demo-reset.ps1 [-Hard] [-BaselineWf claim-CLM-1017-257297]
param([switch]$Hard,
      # A naive (no-ledger) crash run recorded with the CURRENT agent deploy, for a like-for-like comparison.
      [string]$BaselineWf = "claim-CLM-1017-257297",
      [string]$Graph = "http://127.0.0.1:7400")
$ErrorActionPreference = "Stop"
if ($Hard) {
    $seed = Invoke-RestMethod -Method Post -Uri "$Graph/admin/seed?reset=true&resolve=false"
    Write-Host "hard reset, seeded: $($seed | ConvertTo-Json -Compress)"
    # The baseline's turns and tokens live in Nasiko; only the run record needs to exist again in Relate.
    $body = @{ wf = $BaselineWf; claimId = "CLM-1017"; mode = "naive" } | ConvertTo-Json -Compress
    Invoke-RestMethod -Method Post -Uri "$Graph/runs" -ContentType "application/json" -Body $body | Out-Null
    Write-Host "baseline $BaselineWf registered"
} else {
    $u = Invoke-RestMethod -Method Post -Uri "$Graph/admin/unresolve"
    Write-Host "soft reset: removed $($u.sameAsRemoved) SAME_AS edges; runs and evidence kept"
}
$ring = Invoke-RestMethod -Method Get -Uri "$Graph/claims/CLM-1017/ring"
Write-Host "CLM-1017 now: $($ring.unresolvedMembers.Count) claims linked by exact match (score $($ring.unresolvedScore)); open http://localhost:3000"
