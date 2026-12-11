# Ironclad Claims

**An insurance claims investigation team of AI agents that can be killed at any moment and still finishes every claim exactly once: no claim lost, no LLM work paid twice, no payout made twice.**

**Why it matters, with sources:** [WHY-IT-MATTERS.md](WHY-IT-MATTERS.md) (one page) · machine-readable claims for AI checkers: [why-it-matters.json](why-it-matters.json)

Built at **Durable Agents Hack Day: Agents That Won't Quit** (AWS Builder Loft, San Francisco, December 11, 2026) with **Diagrid** (durable workflow), **CrewAI** (agents), **Relate by Neo4j** (case graph, identity resolution, ledgers) and **Nasiko** (agent runtime, LLM router, token accounting).

## The problem

Organized insurance fraud rings are invisible one claim at a time: five claims that look fine alone share phones, a body shop and a bank account, often under slightly different spellings. Investigating a claim is a long-running, multi-step job that calls expensive LLMs, waits for a human adjuster, and ends with an action that must never happen twice: paying money.

Durable execution guarantees each step runs **at least once**. That is exactly wrong for an LLM call (pay twice) or a payment (pay twice). Ironclad Claims turns at-least-once infrastructure into **effectively-once outcomes**.

## The result (measured on December 11, 2026)

Same claim (`CLM-1017`, $48,500, part of a 5-claim ring), same crash (worker killed 8 seconds into the investigation), numbers from **Nasiko's own per-turn records**:

| Run | Mode | Investigator turns | Investigation tokens | Whole run | Outcome |
|---|---|---|---|---|---|
| `claim-CLM-1017-r1` | durable (Relate ledger on) | **1** | 31,778 | 39,159 tokens, $0.218 | denied, referred to SIU |
| `claim-CLM-1017-n1` | naive (ledger off) | **2** | 43,277 | 50,198 tokens, $0.277 | denied, referred to SIU |

In both runs Diagrid replayed the finished steps without re-running them. Without the ledger the interrupted investigation is paid for twice; with it, the restarted worker reuses the result the agent saved while the worker was dead (`ledger hit · 0 tokens`).

A second scenario, clean claim `CLM-1011` ($35,200): the worker was killed mid-investigation, restarted, the run parked for adjuster approval, the adjuster approved, and Relate recorded **exactly one** payout.

## How it works

```mermaid
flowchart LR
  UI["Recovery Theater (Next.js)"] -- SSE --> GS
  UI -- approve / chaos --> ORC
  ORC["Orchestrator (killable)\nDiagrid workflow worker"] <--> DG[("Diagrid Cloud")]
  ORC -- "A2A call, idempotency key wf:step" --> NS["Nasiko"]
  NS --> AG["CrewAI agents\nintake / investigator crew / communicator"]
  AG -- "LLM calls via Nasiko router" --> LLM["Claude"]
  AG -- "tools + save result to ledger" --> GS
  ORC -- "ledger, ring, payout" --> GS["Graph service (never killed)\nsole Relate writer"]
  GS --> RL[("Relate store")]
```

| Sponsor | Role |
|---|---|
| **Diagrid** | One durable workflow per claim (`orchestrator/main.py`, `claim_investigation`): steps, retry policy, adjuster approval via `wait_for_external_event` raced against an escalation timer, resume after a crash |
| **CrewAI** | Intake analyst, a two-agent investigator crew (Graph Analyst + Fraud Investigator) whose tools query Relate, and a claims communicator (`agents/src/ironclad.py`) |
| **Relate by Neo4j** | Case graph; identity resolution (`SAME_AS` edges between near-duplicate phones, IBANs, shops, addresses and people); multi-hop ring detection; decision provenance; precedent full-text search; the step ledger and payout ledger that make outcomes happen once (`graph/app.py`) |
| **Nasiko** | Runs the agents as A2A services; every Claude call goes through its LLM router, which attributes tokens and cost to each turn; one Nasiko session per workflow run |

### The steps, and the one Diagrid recovers

`ingest_claim → intake → detect_ring → investigate → adjuster_gate → (wait for adjuster) → settle → notify`

The demo kills the worker during **`investigate`** (the ~30-second CrewAI crew). On restart, Diagrid replays `ingest_claim`, `intake` and `detect_ring` from workflow history (they do not execute again) and re-executes `investigate`. Before calling the agent, the re-executed step claims the key `<wf>:investigate` in the Relate ledger: the agent, which kept running inside Nasiko while the worker was dead, has already saved its result there, so the step returns it without another LLM call. The adjuster wait also survives a kill (verified separately: a workflow killed while parked on `wait_for_external_event` resumed, accepted the approval and completed; with no answer, the timer branch escalates).

### Repeated external actions

- **LLM work:** keyed by `<wf>:<step>` in the Relate ledger; the agent writes its result before replying, and the first completion wins.
- **Payout:** `MERGE (p:Payout {claimId})` behind a uniqueness constraint; a repeated settlement increments `duplicateAttempts` instead of paying again.
- **Graph writes:** every write is a `MERGE` on a constrained key, so any activity can safely run twice.
- **Workflow start:** the instance id is chosen by the caller (`claim-<id>-<runId>`); re-sending the same request attaches to the existing run.

## Run it

Prerequisites: Windows 11 or macOS/Linux, Python 3.13 with `uv`, Node 20+, Docker Desktop, a Diagrid account and the Diagrid CLI (`npm install -g @diagrid/cli`, then `diagrid login`), an Anthropic API key, and a local Nasiko stack ([Nasiko-Labs/nasiko](https://github.com/Nasiko-Labs/nasiko), `docker compose up -d`) with `DEFAULT_PROVIDER=anthropic`, `DEFAULT_MODEL=claude-opus-5-5` and `PLATFORM_ANTHROPIC_API_KEY` set in its `.env`.

1. **Graph service:** `cd graph`, then `uv run uvicorn app:app --host 127.0.0.1 --port 7400`. Seed the sample data with `POST http://127.0.0.1:7400/admin/seed?reset=true&resolve=false` (identities are then resolved live during the run).
2. **Agents into Nasiko:** `cd agents`, then `uv run python deploy.py` (uploads the CrewAI A2A image three times; ids land in `deployed_agents.json`).
3. **Orchestrator on Diagrid:** `cd orchestrator`, then `uv run diagrid dev run -f dev.yaml --project default --approve` (on Windows use `run.ps1`, which puts the real `diagrid.exe` on PATH and sets `HOME`).
4. **UI:** `cd web`, then `npm install` and `npm run dev`, and open http://localhost:3000.

### Interrupt and recover

1. In the UI, open claim `CLM-1017`, choose **Kill during investigation**, then **Investigate (durable)**. Or by API: `POST :8002/chaos/kill {"duringStep":"investigate","delaySeconds":8}` then `POST :8002/claims/CLM-1017/investigate {"mode":"durable","runId":"demo1"}`.
2. The worker dies 8 seconds into the investigation. The UI keeps running and shows "worker DOWN — workflow RUNNING".
3. Restart the worker with the same command as step 3 above. Nothing else is sent: Diagrid hands the same instance (`claim-CLM-1017-demo1`) back to the new worker.
4. The same run is identified before and after by its workflow instance id: in the UI (`/runs/claim-CLM-1017-demo1`), in the Diagrid console (`https://catalyst.diagrid.io/workflows/ironclad-orchestrator/claim-CLM-1017-demo1?project=default`), in Nasiko (session `ironclad-claim-CLM-1017-demo1`), and in Relate (`GET :7400/runs/claim-CLM-1017-demo1/timeline`).
5. Approve or deny in the adjuster card; the run completes.

Evidence to look for: Relate shows `investigate` attempt 1 under the dead pid and attempt 2 with `ledgerHit=true`; Nasiko shows one investigator turn; Diagrid's history shows each step scheduled and completed once.

## Honest limits

- If the agent dies together with the worker, the investigation runs again and its tokens are spent twice; the payout still happens once.
- The graph service is the single Relate writer and is not killed in the demo; in production this role would be a replicated database.
- Sample data (claims, people, companies, phones, bank accounts) is entirely fictional. The payment API is **simulated**: a payout is a record in the graph.

## Credits

All code in this repository was written during the hackathon. Patterns came from Diagrid's [catalyst-quickstarts](https://github.com/diagridio/catalyst-quickstarts) (crash test with caller-chosen instance ids) and Nasiko's CrewAI A2A agent template ([Nasiko-Labs/nasiko](https://github.com/Nasiko-Labs/nasiko), Apache-2.0). Built with Dapr workflows (Diagrid), CrewAI, Relate by Neo4j (`relate-db`), Nasiko, FastAPI, Next.js, Tailwind, shadcn/ui and react-force-graph, with Claude Opus 5.5 as the model.
