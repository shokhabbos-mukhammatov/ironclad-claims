# Ironclad Claims

An insurance claims investigation team of AI agents that can be killed at any moment and still finishes every claim **exactly once**: no claim lost, no LLM work paid twice, no payout made twice.

Built at **Durable Agents Hack Day: Agents That Won't Quit** (AWS Builder Loft, San Francisco, December 11, 2026) with **Diagrid** (durable workflow), **CrewAI** (agents), **Relate by Neo4j** (case graph, identity resolution, step and payout ledgers) and **Nasiko** (agent runtime, LLM token accounting, traces).

> Work in progress during the hackathon. The full README (problem, Diagrid integration, run and recovery steps, evidence, dependencies, credits) lands before submission.

## Layout

| Folder | What it is |
|---|---|
| `orchestrator/` | Diagrid (Dapr) workflow worker, app id `ironclad-orchestrator`: one durable workflow per claim, adjuster approval via external event + escalation timer, chaos endpoints |
| `graph/` | Graph service: the only Relate writer; case graph, fraud-ring detection, decision provenance, step ledger, payout ledger, SSE event stream |
| `agents/` | CrewAI agents (intake, investigator crew, communicator) deployed into Nasiko, plus the client the orchestrator calls |
| `web/` | Recovery Theater: Next.js UI that shows the crash, what was replayed, what re-ran and what it cost |
| `CONTRACT.md` | Interfaces between the components |

All claims, people and companies in the sample data are fictional. The payment API is simulated.

## Credits

Patterns from Diagrid's [catalyst-quickstarts](https://github.com/diagridio/catalyst-quickstarts) (crash-test attach-by-instance-id) and Nasiko's CrewAI A2A agent template ([Nasiko-Labs/nasiko](https://github.com/Nasiko-Labs/nasiko)). All code in this repository was written during the hackathon.
