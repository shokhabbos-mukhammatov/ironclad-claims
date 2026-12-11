# Ironclad Claims

AI agents investigate insurance claims for fraud and settle them. Any worker can die at any moment, and every claim must still finish with each piece of paid work done once.

## Claims and fraud

**Claim**:
A request for payment on one insured loss, with an amount, a type, and the people, phones, addresses, shops and accounts it names.
_Avoid_: Case, ticket

**Resolved identity**:
A link asserting that two differently spelled records (people, phones, addresses, shops, accounts) are the same real-world thing. It is reversible and never merges the records.
_Avoid_: Merge, dedupe

**Ring**:
The exact set of Claims linked to each other through shared or resolved identities at the moment it is detected. A Ring that later gains a member is a different Ring.
_Avoid_: Network, cluster, gang

**Referral**:
The single fraud case filed with the special investigations unit for one Ring.
_Avoid_: SIU case, escalation

**Adjuster decision**:
A human's approve or deny on a Claim, delivered to a waiting Run.
_Avoid_: Approval (when a denial is also meant), review

**Escalation**:
What happens when no Adjuster decision arrives in time: the Claim goes to a senior adjuster and nothing is paid.
_Avoid_: Timeout (the cause, not the outcome)

**Payout**:
The one payment ever made on a Claim. A second attempt to pay the same Claim is absorbed and counted, never paid. A legitimate further payment would be a new Claim.
_Avoid_: Settlement (that is the Step), transfer

## Durable execution

**Run**:
One durable workflow instance working one Claim from intake to notification, named by its run id. One Claim can have many Runs.
_Avoid_: Investigation (that is one Step), workflow (that is the definition), job

**Sweep**:
A Run over a whole Ring that starts one child Run per member and ends in one Referral.
_Avoid_: Batch, fan-out run

**Step**:
One named unit of a Run (ingest, intake, ring detection, investigation, adjuster gate, settlement, notification).
_Avoid_: Activity, task, stage

**Attempt**:
One execution of a Step by one worker process. A Step that was interrupted has more than one Attempt.
_Avoid_: Try, retry (a Retry is a cause of an Attempt, not the Attempt)

**Worker**:
The process that executes Steps. Killing it is the interruption the system is built to survive.
_Avoid_: Orchestrator (the program), server

**Replayed**:
A Step that finished before the Worker died: after the restart its recorded result is returned and it never runs again.
_Avoid_: Skipped, cached

**Re-executed**:
A Step that was in flight when the Worker died, so the new Worker runs it again as a new Attempt.
_Avoid_: Retried, resumed

**Ledger**:
The record of finished agent work, one entry per Run and Step, written by the agent itself so it survives the Worker.
_Avoid_: Cache, memo

**Ledger hit**:
A Re-executed Step that finds its agent work already in the Ledger and reuses it instead of paying for it again.
_Avoid_: Cache hit, replay

**Effectively once**:
The outcome guarantee: a Claim is never lost, finished agent work is never paid for twice, and a Claim is never paid twice, even though Steps run at least once.
_Avoid_: Exactly once (Steps themselves are not)

**Witness**:
An independent record of what a Run did, kept by a system the Run does not control: the workflow history, the agent turn record, and the graph's Attempts and Ledger.
_Avoid_: Log, audit trail
