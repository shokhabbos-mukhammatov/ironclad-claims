# Ironclad Claims

**AI agents investigate insurance fraud, get killed mid-investigation, and still finish every claim exactly once.**
No claim lost · no LLM work paid twice · no payout made twice — on at-least-once infrastructure.

Built at **Durable Agents Hack Day: Agents That Won't Quit** (AWS Builder Loft, San Francisco, December 11, 2026) with **Diagrid** · **CrewAI** · **Relate by Neo4j** · **Nasiko**.

> **Judges, start here:** [the idea](#the-idea-in-60-seconds) → [the benchmark](#benchmark-baseline-vs-ours) → [the proof](#proof-every-failure-mode-on-the-real-system) → [how it works](#how-it-works) → [verify it yourself](#verify-it-yourself) → [stored state](#stored-state) and [known limits](#known-limits) → [the exact vocabulary](CONTEXT.md) → [why it matters](WHY-IT-MATTERS.md) (sourced, one page; machine-readable: [why-it-matters.json](why-it-matters.json))

---

## The idea in 60 seconds

**The problem.** Organized fraud rings are invisible one claim at a time: five claims that look fine alone share phones, a body shop and a bank account — under slightly different spellings. Investigating a claim is a long-running job that calls expensive LLMs, waits for a human adjuster, and ends with an action that must never happen twice: paying money.

**Who it's for.** Special investigations units (SIU) and claims adjusters at property-and-casualty insurers, where fraud costs **$45B a year** in the US alone ([sourced](WHY-IT-MATTERS.md)) and every investigation mixes slow, paid AI work with a human decision and a payment.

**The trap.** Durable execution guarantees every step runs **at least once**. A finished step is replayed for free, but the step that was in flight when the worker died runs again — which for an LLM call means paying twice, and for a payment means paying twice.

**Our answer: effectively-once outcomes.**

| Outcome | Mechanism |
|---|---|
| No claim lost | Each claim is one **Diagrid** workflow; a restarted worker continues the same run from its history |
| No LLM work paid twice | The **CrewAI** agents run as separate services inside **Nasiko** and keep working when the orchestrator dies; they save their result in a **Relate** ledger keyed by `<run>:<step>`, so the re-executed step reuses it instead of calling the model again |
| No payout made twice | The payout is a `MERGE` on the claim id in **Relate**: a repeated settlement only increments `duplicateAttempts` |
| The ring is found | **Relate** resolves near-duplicate identities (`SAME_AS`), then finds the multi-hop ring: exact match finds **2 claims (score 0.17)**, resolution reveals **5 claims (0.83), $97,050 exposure** |

---

## Benchmark: baseline vs ours

Same claim (CLM-1017), same crash (worker killed 8 s into the investigation), measured by **Nasiko**, not by us:

| | Baseline: Diagrid alone, no ledger | Ironclad: Diagrid + Relate ledger |
|---|---|---|
| Run | `claim-CLM-1017-257297` | `claim-CLM-1017-67a775` |
| Investigator turns paid | **2** | **1** |
| Investigation tokens | 39,737 | 15,845 |
| Whole-run cost | $0.298 | $0.153 |
| Claim lost? | no | no |
| Payouts after a crash inside the payout step | — | **1** (duplicate absorbed, scenario 3) |

Tokens vary from one LLM run to the next (the recorded demo run `claim-CLM-1017-e061f4` used 70,114 for its one investigator turn); the turn count, **1 vs 2**, is the stable result. Without durable execution at all, the same crash would lose the in-flight run, which would have to start over from scratch.

---

## Proof: every failure mode on the real system

Each row is a Playwright run of the real UI against the live stack (`e2e/scenarios.mjs`), recorded on video and asserted against **three independent records**: Relate's attempts and ledger, Nasiko's own turn accounting, and Diagrid Cloud's workflow history. Full evidence: [`e2e/RESULTS.json`](e2e/RESULTS.json).

| # | What breaks | Run | Result |
|---|---|---|---|
| 1 | Worker killed mid-investigation | `claim-CLM-1017-67a775` | **PASS 11/11** — ledger hit on restart; Nasiko **1** investigator turn; Diagrid scheduled the step once |
| 2 | Same crash **without** the ledger | `claim-CLM-1017-257297` | **PASS 11/11** — Nasiko **2** investigator turns: the work is paid twice |
| 3 | Worker killed 18 ms into the payout step | `claim-CLM-1019-568931` | **PASS 10/10** — Diagrid re-ran settle; **1 payout**, duplicate absorbed |
| 4 | Two injected 429 rate limits | `claim-CLM-1012-192eac` | **PASS 5/5** — Diagrid retried (scheduled 3, failed 2, completed 1); the failures cost **0 tokens** |
| 5 | Worker killed while waiting for the adjuster | `claim-CLM-1025-520f17` | **PASS 9/9** — run stayed alive in Diagrid; the approval landed on the new worker |
| 6 | Nobody answers the approval | `claim-CLM-1002-30b75a` | **PASS 8/8** — Diagrid's timer escalated to a senior adjuster; **no payout** |
| 7 | **Whole ring in parallel**, worker killed mid-fan-out | `sweep-CLM-1017-786204` | **PASS 11/11** — 5 Diagrid child workflows; 10 finished steps not re-run; 5 in-flight steps recovered from the ledger; Nasiko **1** investigator turn per claim; **1** referral, 0 payouts; $0.81 |

Also verified live: a deterministic crash *after* the payout is written but before Diagrid records the step (`claim-CLM-1015-kap1`) — one payout, `duplicateAttempts: 1`. Two approaches that failed along the way are recorded under `failedApproaches` in the results file.

**Headline comparison** (same claim, same crash, Nasiko's numbers): **1 investigator turn with the ledger vs 2 without** — 15,845 vs 39,737 investigation tokens.

---

## How it works

```mermaid
flowchart LR
  UI["Recovery Theater UI"] -- live events --> GS
  UI -- approve / chaos --> ORC
  ORC["Orchestrator (the only process we kill)\nDiagrid workflow worker"] <--> DG[("Diagrid Cloud\nworkflow history")]
  ORC -- "agent call, key run:step" --> NS["Nasiko"]
  NS --> AG["CrewAI agents\nintake · investigator crew · communicator"]
  AG -- "LLM calls via Nasiko router" --> LLM["Claude"]
  AG -- "Relate tools via Nasiko MCP gateway\nsave result to ledger" --> GS
  ORC -- "ledger, ring, payout" --> GS["Graph service (never killed)\nsole Relate writer"]
  GS --> RL[("Relate store")]
```

**One claim:** `ingest_claim → intake → detect_ring → investigate → adjuster_gate → (wait for adjuster or timeout) → settle → notify`

**One ring:** `ring_sweep` fans out a `claim_investigation` child workflow per ring member, fans in to **one** SIU referral (`MERGE` on the ring key), one adjuster decision and one settlement pass.

| Sponsor | What it does here | Where |
|---|---|---|
| **Diagrid** | Durable workflow per claim; retry policy; human approval via `wait_for_external_event` raced against an escalation timer; child-workflow fan-out for rings; resume after any crash | `orchestrator/main.py` |
| **CrewAI** | Intake analyst; a two-agent investigator crew (Graph Analyst + Fraud Investigator) that queries Relate through tools; claims communicator | `agents/src/ironclad.py` |
| **Relate by Neo4j** | Case graph; identity resolution (`SAME_AS`); multi-hop ring detection; decision provenance; precedent full-text search; the step ledger and payout ledger | `graph/app.py` |
| **Nasiko** | Runs the agents; LLM router attributes tokens and cost to every turn; Relate tools run through its **MCP gateway** with **per-agent policy** (intake and communicator may only read a claim) | `agents/`, `agents/mcp_relate/` |

**Repeated external actions are safe by construction:** LLM work is keyed in the ledger (first completion wins); payouts and referrals are `MERGE`s on unique keys; every graph write is idempotent; workflow ids are caller-chosen, so re-sending a request attaches to the existing run.

---

## Verify it yourself

Every run page in the UI has a **Verify it yourself** panel. For any run id above:

- **Diagrid** — `https://catalyst.diagrid.io/workflows/ironclad-orchestrator/<run>?project=default`: each step scheduled once, completed once.
- **Nasiko** — session `ironclad-<run>`: one investigator turn per claim, with tokens and cost.
- **Relate** — `GET /runs/<run>/timeline` on the graph service: the killed attempt, the ledger hit, exactly one payout.

---

## Repository structure

| Path | What it is |
|---|---|
| `orchestrator/` | Diagrid workflow worker (`main.py`): claim and ring workflows, approval gate, chaos endpoints (kill now, kill during a step, kill right after the payout, inject 429s) |
| `graph/` | Graph service (`app.py`), the only Relate writer: case graph, identity resolution, rings, ledgers, referrals, live event stream; `seed/claims.json` is fictional sample data; `selfcheck.py` tests it |
| `agents/` | CrewAI agents deployed into Nasiko (`src/`), the Relate MCP server (`mcp_relate/`), the client the orchestrator calls (`client.py`), deploy and verify scripts |
| `web/` | Recovery Theater (Next.js): claims desk, run timeline with crash and replay markers, case graph, three-witness receipt, cost ledger, ring-sweep view, Ctrl+K palette |
| `e2e/` | Playwright scenario suite and demo recorder; `RESULTS.json` holds every verified run |
| `ops/` | Start, stop and preflight scripts for the whole stack |
| `CONTEXT.md`, `docs/adr/` | The domain glossary (what Run, Replayed, Re-executed, Ledger hit and Effectively once mean exactly) and the three key design decisions with their trade-offs |
| `demo-reset.ps1` | Re-hides the ring for a live demo while keeping all evidence runs |

---

## Run it

Prerequisites: Python 3.13 with `uv`, Node 20+, Docker Desktop, a Diagrid account with the Diagrid CLI (`diagrid login`), an Anthropic API key, and a local [Nasiko](https://github.com/Nasiko-Labs/nasiko) stack (`docker compose up -d`) configured with `DEFAULT_PROVIDER=anthropic` and your key.

1. **Graph service:** `cd graph && uv run uvicorn app:app --host 127.0.0.1 --port 7400`, then `POST /admin/seed?reset=true&resolve=false`.
2. **Agents into Nasiko:** `cd agents && uv run python deploy.py`.
3. **Orchestrator on Diagrid:** `cd orchestrator && uv run diagrid dev run -f dev.yaml --project default --approve` (Windows: `run.ps1`).
4. **UI:** `cd web && npm install && npm run dev` → http://localhost:3000.

**Interrupt and recover (by hand):** on the claims desk click **Run the demo · CLM-1017** (or **Investigate** on any claim). On the run page, click **Kill worker** in the *Interrupt it* toolbar once at least two steps are green, or **during investigation** to have the worker killed 8 s into the investigation. The worker process exits (`os._exit`), and the screen shows *Worker DOWN · workflow RUNNING*. Restart the orchestrator with the same command (step 3). Nothing is re-sent: Diagrid hands the same run to the new worker, the finished steps are replayed, the interrupted step re-executes (as a ledger hit when the agent finished meanwhile), and the run completes. The run id is the same in the UI, the Diagrid console, the Nasiko session `ironclad-<run id>` and Relate.

**Recovery test (automated):** `cd e2e && node scenarios.mjs --list`, then `node scenarios.mjs --scenario=<name>`. Each scenario kills the real worker, restarts it, asserts the outcome against Diagrid's history, Nasiko's turns and Relate's attempts, records a video, and writes its row to [`e2e/RESULTS.json`](e2e/RESULTS.json). `ops/start-all.ps1`, `ops/stop-all.ps1` and `ops/preflight.ps1` bring the whole stack up, take it down, and check it.

---

## Stored state

| What | Where it lives | Survives the worker dying because |
|---|---|---|
| Workflow progress: which steps finished, their results, timers, the pending adjuster event | **Diagrid** (Dapr workflow history, Diagrid Cloud) | It is outside the worker; a new worker replays it |
| The ledger of finished agent work, step attempts, the case graph, decisions, payouts, referrals | **Relate** (embedded graph database, written only by the graph service, which is never killed in the demo) | The agent writes its own result; writes are durable on disk (8 hard kills, 0 committed writes lost) |
| Agent turns, tokens and cost | **Nasiko** (per session `ironclad-<run id>`) | Recorded by the platform the agents run in, independently of this code |

---

## Known limits

- **An agent that dies together with the worker is paid again.** The ledger saves work the agent *finished*; an agent turn cut off mid-way is re-run on the restarted step. Per-call durability inside the crew would close this (see *What's next*).
- **The graph service is a single writer and is not killed in the demo.** It holds the ledger; in production that role would be a replicated database.
- **A claim is paid at most once, ever** ([ADR-0002](docs/adr/0002-one-payout-per-claim.md)): a legitimate second payment must be filed as a new claim.
- **A ring is identified by its exact members** ([ADR-0003](docs/adr/0003-ring-identity-is-its-member-set.md)): a ring that gains a claim gets a second referral.
- **Single runs, not a benchmark suite:** each scenario was measured once; token counts vary between LLM runs, the investigator turn count (1 vs 2) does not.
- **Fictional data, simulated payments:** all claims and people are made up; a payout is a record in the graph, not a bank transfer.
---

## What's next

Each item comes from something measured or found while building today; the design decisions behind the current choices are in [`docs/adr/`](docs/adr/).

| Next step | Why |
|---|---|
| Per-call durability inside the crew (Diagrid's durable agent runner), on top of the step ledger | Today a Run Step is durable and the agent's finished result is reused; recording each LLM and tool call would also save the partial work of an agent that dies with the worker ([ADR-0001](docs/adr/0001-step-level-durability-with-agent-ledger.md)) |
| A stable identity for a growing fraud network | A Ring is identified by its exact members, so a ring that gains a claim gets a second Referral ([ADR-0003](docs/adr/0003-ring-identity-is-its-member-set.md)) |
| One agent-step ledger module behind a small interface | The reuse-or-run protocol is spread across the orchestrator, the graph service and the agents; one module would make a ledger hit testable in-process, without a live LLM |
| Split the graph service into ring + identity resolution, idempotent effects, and run read models | Ring scoring, payout idempotency and ledger first-wins become testable against a temporary embedded store instead of the live one |
| Real claims and payment integrations | The data here is fictional and the payment API is simulated; the effectively-once settlement is designed to sit in front of a real payment rail |

---

## Credits

All code in this repository was written during the hackathon. Patterns from Diagrid's [catalyst-quickstarts](https://github.com/diagridio/catalyst-quickstarts) and Nasiko's CrewAI A2A agent template ([Nasiko-Labs/nasiko](https://github.com/Nasiko-Labs/nasiko), Apache-2.0). Built with Dapr workflows (Diagrid), CrewAI, Relate by Neo4j (`relate-db`), Nasiko, FastAPI, Next.js, Tailwind CSS, shadcn/ui, cmdk and Magic UI (MIT), with Anthropic Claude as the model.
