# Testing and results

## Checks that cost nothing

| What | Command | Needs |
|---|---|---|
| Web app logic | `cd web && npm run selfcheck` | Nothing |
| Web app code | `cd web && npm run lint && npm run build` | Nothing |
| Graph service: 43 checks on matching, rings, ledger, payouts and events | See below | A scratch database |
| Agent wiring | `cd agents && uv run python verify.py offline` | A running graph service |

The graph check **erases the database it runs against**, so give it a scratch one:

```bash
cd graph
IRONCLAD_RELATE_PATH=/tmp/ironclad-scratch uv run uvicorn app:app --port 7401
# in another terminal
uv run python selfcheck.py http://127.0.0.1:7401
```

## Failure scenarios

These use the [full setup](setup.md), call real models and cost money. Each one drives the web app in a browser, causes a real failure, records a video, and then checks the outcome in the records of Diagrid, Nasiko and Relate.

```bash
cd e2e
npm install
node scenarios.mjs --list
node scenarios.mjs --scenario=<name>
```

They need Windows and Microsoft Edge.

## Recorded results

Run on December 11, 2026. Every check, with its actual value, is in [`e2e/RESULTS.json`](../e2e/RESULTS.json).

| Scenario | What was done | Outcome | Checks |
|---|---|---|---|
| `durable-crash-investigate` | Orchestrator killed during the investigation | Same run resumed. The agent's answer was reused: 1 investigator turn | 11/11 |
| `naive-crash-investigate` | The same crash, with the ledger turned off | The investigation was paid for twice: 2 turns. This is the comparison case | 11/11 |
| `crash-during-settle` | Killed during the payout step, after the payout was written | The step ran again. Still one payout, with one duplicate absorbed | 10/10 |
| `rate-limit-retries` | Two rate-limit errors injected | Retried after 2.3 and 4.3 seconds, then succeeded | 5/5 |
| `crash-waiting-for-adjuster` | Killed while waiting for a human | The run stayed alive, and the approval reached the new process | 9/9 |
| `approval-timeout-escalation` | Nobody answered (timeout shortened to 45 seconds) | Escalated. Nothing was paid | 8/8 |
| `ring-sweep-crash` | Killed while investigating five claims in parallel | All five finished. 1 investigator turn each and one referral | 11/11 |

Approaches that did not work are kept in the same file under `failedApproaches`.

## How to read these results

- Each scenario was recorded once. They show that recovery works; they do not measure how often.
- In the ring sweep, no investigation had finished before the crash, so the check that finished investigations stay untouched had nothing to test. Ten individual steps had finished, and none ran again.
- The run ids refer to the author's own Diagrid and Nasiko accounts, so others cannot open them. Run the scenarios to produce your own.
