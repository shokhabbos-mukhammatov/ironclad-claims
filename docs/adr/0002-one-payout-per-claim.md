# A Claim is paid at most once, ever

The Payout is made unique on the Claim, not on the Run, so a settlement Step re-executed after a crash, or a later Run of the same Claim, can never pay again: the repeat is absorbed and counted. We chose this over a per-Run or per-decision key because it is the simplest guarantee to state and verify; the trade-off is that a legitimate second payment (a supplement after re-inspection) must be filed as a new Claim.
