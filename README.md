# Ironclad Claims

**AI agents that investigate insurance claims for fraud, and survive being killed halfway through.**

A claim investigation is a long job: expensive LLM calls, a wait for a human, then a payment. If the process dies in the middle, the investigation can be lost, the AI work paid for twice, or the claim paid twice. Ironclad Claims is a working system built so that none of those happens:

1. **No claim is lost.** A restarted worker continues the same run from where it stopped.
2. **No finished agent work is paid for twice.** Results are saved in a ledger and reused.
3. **No payout is made twice.** A repeated payment is absorbed and counted, never paid.

![A run killed mid-investigation and resumed by a new process](docs/images/crash-and-recovery.png)

*A real run. The worker is killed during `investigate`. A new process picks up the same run: the finished steps are replayed at no cost, and the interrupted step reuses the answer the agent finished while the worker was down.*

## Try it in two minutes

The interface has a simulated mode that needs no accounts, keys or backend:

```bash
git clone https://github.com/shokhabbos-mukhammatov/ironclad-claims.git
cd ironclad-claims/web
npm install
npm run dev
```

Open <http://localhost:3000/?mock=1> and click **Run the demo**. You will see a scripted crash and recovery, labelled *Simulated*. For the real system, with real agents and a real process to kill, follow the [setup guide](docs/setup.md).

## How it works

```mermaid
flowchart LR
  UI["Web app"] -- "start, approve, kill" --> ORC["Orchestrator<br/>(the process that gets killed)"]
  ORC <--> DG[("Diagrid<br/>workflow history")]
  ORC -- "call agent" --> AG["CrewAI agents<br/>running in Nasiko"]
  AG -- "graph tools, save result" --> GS["Graph service"]
  ORC -- "attempts, ring, payout" --> GS
  GS --> RL[("Relate<br/>graph + ledger")]
  GS -- "live events" --> UI
```

Each claim is one durable workflow:

`ingest_claim → intake → detect_ring → investigate → adjuster_gate → settle → notify`

The key idea is that **the agents run outside the process that can crash**. When the orchestrator dies, the agent keeps thinking, then saves its answer in the ledger. The restarted step finds the answer there instead of calling the model again.

| Part | Built with | What it does |
|---|---|---|
| Orchestrator | [Diagrid](https://www.diagrid.io) (Dapr Workflows) | Runs the steps, retries failures, waits for the human, resumes after a crash |
| Agents | [CrewAI](https://www.crewai.com), Claude | Read the claim, investigate it, write the letter to the claimant |
| Agent platform | [Nasiko](https://github.com/Nasiko-Labs/nasiko) | Hosts the agents, controls their tools, counts tokens and cost |
| Graph service | [Relate by Neo4j](https://relatedb.com), FastAPI | Links misspelled identities, finds fraud rings, keeps the ledger and payouts |
| Web app | Next.js | Shows each run live, including the crash and the recovery |

More detail: [architecture](docs/architecture.md), [design decisions](docs/adr/), [glossary](CONTEXT.md).

## Finding fraud rings

The sample data hides a ring of five claims that share phones, a repair shop and a bank account under slightly different spellings. Exact matching links the demo claim to only **one** other claim (score 0.17). After matching near-duplicate identities, it is a **five-claim ring** worth $97,050 (score 0.83). A whole ring can be investigated in parallel, ending in a single fraud referral:

![Five investigations in parallel, interrupted by one crash](docs/images/ring-sweep.png)

## Results

The same claim and the same crash, with and without the ledger. Turns, tokens and cost are counted by Nasiko:

| | Without the ledger | With the ledger |
|---|---|---|
| Investigator turns paid for | 2 | **1** |
| Investigation tokens | 39,737 | **15,845** |
| Cost of the whole run | $0.298 | **$0.153** |

This is one run of each, so read it as a demonstration, not a benchmark. Token counts vary a lot between LLM runs; the number of turns is the meaningful difference.

Seven failure scenarios were run against the real system, each checked against the records kept by Diagrid, Nasiko and Relate. All seven passed. See [testing and results](docs/testing.md).

## Known limits

- **If an agent dies together with the orchestrator, its unfinished turn is paid for again.** The ledger only protects finished work.
- **The graph service is a single process** and holds the ledger. The crash tests do not kill it. In production that role needs a replicated database.
- **A claim can be paid only once, ever.** A legitimate second payment has to be a new claim ([why](docs/adr/0002-one-payout-per-claim.md)).
- **A ring is identified by its exact members**, so a ring that grows gets a second referral ([why](docs/adr/0003-ring-identity-is-its-member-set.md)).
- **There is no authentication.** The services listen on localhost, and the app can kill the orchestrator on purpose. Do not expose it to a network.
- **All claims and people are fictional, and payments are simulated.** A payout is a record in the graph, not a bank transfer.

## Project layout

| Path | Contents |
|---|---|
| [`orchestrator/`](orchestrator) | The durable workflows, and the endpoints that inject failures |
| [`agents/`](agents) | The CrewAI agents, their graph tools, and deployment to Nasiko |
| [`graph/`](graph) | The graph service and the sample claims |
| [`web/`](web) | The web app |
| [`e2e/`](e2e) | The failure scenarios and their recorded results |
| [`ops/`](ops) | Windows scripts to start, stop and check everything |
| [`docs/`](docs) | Setup, architecture, testing and design decisions |

## Background

Built by [Shokhabbos Mukhammatov](https://github.com/shokhabbos-mukhammatov) at Durable Agents Hack Day in San Francisco on December 11, 2026. For the insurance problem behind it, with sources, see [why it matters](WHY-IT-MATTERS.md).

The crash-test pattern follows Diagrid's [catalyst-quickstarts](https://github.com/diagridio/catalyst-quickstarts), and the agent packaging follows Nasiko's CrewAI template (Apache-2.0). The web app uses shadcn/ui, cmdk and Magic UI (MIT).
