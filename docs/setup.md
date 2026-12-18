# Setup

To look around without any accounts, use the [simulated mode](../README.md#try-it-in-two-minutes). This page covers the real system.

It was built and tested on Windows 11. The services are plain Python and Node, but the scripts in `ops/` and the failure scenarios in `e2e/` need Windows. macOS and Linux are untested.

## You will need

- Python 3.13 and [uv](https://docs.astral.sh/uv/)
- Node.js 20 or newer
- Docker Desktop
- A [Diagrid](https://www.diagrid.io) account (the free plan is enough)
- An [Anthropic API key](https://platform.claude.com). A full run cost between $0.11 and $0.32 in testing

## 1. Nasiko

Clone Nasiko **next to** this repository, because the agents look for its settings in `../nasiko/.env`:

```bash
git clone https://github.com/Nasiko-Labs/nasiko.git
```

Follow Nasiko's own instructions to create its `.env`, and make sure it contains:

```ini
ADMIN_USERNAME=admin
ADMIN_PASSWORD=<choose one>
DEFAULT_PROVIDER=anthropic
DEFAULT_MODEL=claude-opus-5-5
PLATFORM_ANTHROPIC_API_KEY=<your key>
```

Then run `docker compose up -d` in that folder. The first start builds from source and took 17 minutes in testing. The version used here was commit `380e7a8`.

## 2. Graph service

```bash
cd graph
uv run uvicorn app:app --host 127.0.0.1 --port 7400
```

In another terminal, load the sample claims. **This erases the existing database:**

```bash
curl -X POST "http://127.0.0.1:7400/admin/seed?reset=true&resolve=false"
```

`resolve=false` leaves the fraud ring hidden, so that a run discovers it. The database is stored in `../ironclad-data/relate`. Keep it out of synced folders such as OneDrive.

## 3. Agents

With Nasiko and the graph service running:

```bash
cd agents
uv run python deploy.py
```

## 4. Orchestrator

```bash
npm install -g @diagrid/cli
diagrid login
```

On Windows, use the script, which works around two problems listed below:

```powershell
powershell -ExecutionPolicy Bypass -File orchestrator\run.ps1
```

On other systems:

```bash
cd orchestrator
uv run diagrid dev run -f dev.yaml --project default --approve
```

## 5. Web app

```bash
cd web
npm install
npm run dev
```

Open <http://localhost:3000>. The badge at the top right should say **All systems up**.

## Crash it yourself

1. Click **Run the demo · CLM-1017**.
2. While `investigate` is running, click **Kill worker**. The orchestrator process exits for real.
3. Start the orchestrator again with the full command from step 4.
4. The same run continues. When asked, approve or deny the payout.

To hide the ring again for another try, run `powershell -ExecutionPolicy Bypass -File demo-reset.ps1`.

## Settings

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `IRONCLAD_AGENTS_MODE` | `nasiko` in `dev.yaml` | Orchestrator | `stub` replaces the agents with fakes that cost nothing |
| `IRONCLAD_APPROVAL_THRESHOLD` | `10000` | Orchestrator | Claims of this amount or more need a human |
| `IRONCLAD_APPROVAL_TIMEOUT_S` | `600` | Orchestrator | Seconds to wait for the human before escalating |
| `IRONCLAD_LEDGER_WAIT_S` | `120` in `dev.yaml` | Orchestrator | Seconds a restarted step waits for an agent that is still working |
| `IRONCLAD_SWEEP_PARALLEL` | `5` | Orchestrator | Investigations run at once in a ring sweep |
| `IRONCLAD_RELATE_PATH` | `../ironclad-data/relate` | Graph service | Database location |
| `IRONCLAD_MODEL` | `claude-opus-5-5` | Agents | Model used by the agents |
| `NASIKO_ENV_FILE` | `../nasiko/.env` | Agents | Where to read the Nasiko login |

## Troubleshooting

| Problem | Cause and fix |
|---|---|
| `Failed to spawn: diagrid` | On Windows, npm installs a script that `uv` cannot start. Use `run.ps1` |
| `Current orgid was not found in existing credentials` | Windows does not set `HOME`, so the Diagrid CLI looks for its login in the current folder. Use `run.ps1` |
| `storage locked` | Two graph services are using the same database. Stop one |
| The run stays at *Worker DOWN* | The orchestrator is not started again automatically. Start it yourself |
| The approve and deny buttons are grey | The orchestrator is down |

On Windows, `ops/preflight.ps1` checks every service, and `ops/start-all.ps1` and `ops/stop-all.ps1` start and stop them all.
