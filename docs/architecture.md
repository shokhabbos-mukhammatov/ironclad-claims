# Architecture

Terms such as Run, Step, Attempt and Ledger hit have exact meanings, defined in the [glossary](../CONTEXT.md).

## The problem being solved

Durable workflow engines run each step **at least once**. After a crash, finished steps are replayed from history for free, but the step that was in progress runs again. For an LLM call that means paying twice. For a payment it means paying the claimant twice. Ironclad Claims adds what is needed on top so that the *outcome* happens once.

## Services

| Service | Port | Killed in the tests? | Role |
|---|---|---|---|
| Orchestrator (`orchestrator/main.py`) | 8002 | **Yes** | Diagrid workflow worker. Holds no state of its own |
| Graph service (`graph/app.py`) | 7400 | No | The only process that writes to the Relate database; streams live events |
| Nasiko | 8080 | No | Runs the agents in containers; routes their LLM and tool calls |
| Web app (`web/`) | 3000 | No | Reads from the graph service, so it keeps updating while the orchestrator is down |

## The claim workflow

| Step | What happens |
|---|---|
| `ingest_claim` | Loads the claim |
| `intake` | Agent: reads the claim and records red flags |
| `detect_ring` | Matches near-duplicate identities, then looks for a fraud ring |
| `investigate` | Agents: a graph analyst and a fraud investigator query the graph and recommend approve, or deny and refer |
| `adjuster_gate` | Claims of $10,000 or more, or with a ring score of 0.3 or more, wait for a human. If nobody answers in 10 minutes, the claim is escalated and nothing is paid |
| `settle` | Records the decision and, if approved, the payout |
| `notify` | Agent: writes the letter to the claimant |

Failed steps are retried up to five times, starting at 2 seconds and doubling, up to 20 seconds.

`ring_sweep` runs this investigation for every member of a ring as parallel child workflows, then files one referral and asks for one decision.

## What happens in a crash

```mermaid
sequenceDiagram
  participant O1 as Orchestrator (process 1)
  participant D as Diagrid
  participant A as Agent (in Nasiko)
  participant L as Ledger (Relate)
  participant O2 as Orchestrator (process 2)
  O1->>D: intake finished
  O1->>L: claim ledger key run:investigate
  O1->>A: investigate this claim
  Note over O1: killed
  A->>L: save the finished result
  O2->>D: connect
  D->>O2: same run: replay intake, run investigate again
  O2->>L: is run:investigate done?
  L-->>O2: yes, here is the result
  O2->>D: investigate finished, no new LLM call
```

If the agent is still working when the new process starts, the step waits for it. If nobody ever received the call, or the wait runs out, the step calls the agent again.

## Why each outcome happens once

| Outcome | Protection |
|---|---|
| Agent work | A ledger entry per run and step. The first finished result wins |
| Payout | Unique per claim (`MERGE` on the claim id). A repeat only increases `duplicateAttempts` |
| Fraud referral | Unique per ring |
| Starting a run | The caller chooses the run id, so sending the same request again attaches to the existing run |

## Where state lives

| State | Stored in |
|---|---|
| Finished steps, timers, the pending human decision | Diagrid workflow history |
| Claims, identities, rings, ledger, attempts, decisions, payouts, referrals | Relate, on local disk |
| Agent turns, tokens, cost, tool calls | Nasiko, in a session named `ironclad-<run id>` |

Because these are separate systems, one run can be checked in three places that do not depend on each other.

## Agent permissions

Agents reach the graph through Nasiko's tool gateway, and each has its own allow-list. Only the investigator can detect rings, walk the graph and search past cases. The intake and communicator agents can only read a claim. The communicator is never given ring data, so its letters cannot mention it.

## Design decisions

- [Durability per step, with agents outside the worker](adr/0001-step-level-durability-with-agent-ledger.md)
- [A claim is paid at most once, ever](adr/0002-one-payout-per-claim.md)
- [A ring is identified by its exact members](adr/0003-ring-identity-is-its-member-set.md)
