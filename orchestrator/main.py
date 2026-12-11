"""Ironclad Claims orchestrator: one durable Diagrid (Dapr) workflow per claim investigation.

This is the only process the demo kills. Every activity writes what it learned to the graph
service (the sole Relate writer) before it returns, and agent work is keyed in a Relate ledger,
so a restart loses nothing and never pays for the same LLM work twice ("effectively-once").
"""

import json
import os
import sys
import threading
import time
import uuid
from datetime import timedelta

import dapr.ext.workflow as wf
import httpx
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

GRAPH = os.getenv("IRONCLAD_GRAPH_URL", "http://127.0.0.1:7400")
AGENTS_MODE = os.getenv("IRONCLAD_AGENTS_MODE", "stub")  # stub | local | nasiko (the last two via agents/client.py)
APPROVAL_THRESHOLD = float(os.getenv("IRONCLAD_APPROVAL_THRESHOLD", "10000"))
APPROVAL_TIMEOUT = timedelta(seconds=float(os.getenv("IRONCLAD_APPROVAL_TIMEOUT_S", "600")))
# How long a re-executed step waits for an agent that a crashed worker started, before running it again.
LEDGER_WAIT_S = float(os.getenv("IRONCLAD_LEDGER_WAIT_S", "150"))
# Ring sweep: how many member investigations (child workflows) run at once.
SWEEP_PARALLEL = max(1, int(os.getenv("IRONCLAD_SWEEP_PARALLEL", "5")))
PID = os.getpid()
OWNER = f"pid:{PID}"
STEPS = [
    "ingest_claim",
    "intake",
    "detect_ring",
    "investigate",
    "adjuster_gate",
    "settle",
    "notify",
    "resolve_ring",
    "record_recommendation",
    "refer_ring",
    "settle_ring",
]

RETRY = wf.RetryPolicy(
    first_retry_interval=timedelta(seconds=2),
    max_number_of_attempts=5,
    backoff_coefficient=2,
    max_retry_interval=timedelta(seconds=20),
)

http = httpx.Client(timeout=httpx.Timeout(10.0, read=30.0))
chaos = {"kill_during": None, "kill_delay": 3.0, "rate_limit": 0, "kill_point": None}
# Named crash points inside a step. "settle:after-payout" dies after the payout is written but before Diagrid
# records the step as done: the hardest exactly-once case (side effect done, completion lost).
KILL_POINTS = {"settle:after-payout"}
chaos_lock = threading.Lock()


def log(msg: str) -> None:
    print(f">>> {msg}", flush=True)


def graph(method: str, path: str, body: dict | None = None, ok404: bool = False):
    for attempt in range(3):
        try:
            r = http.request(method, GRAPH + path, json=body)
            if ok404 and r.status_code == 404:
                return None
            r.raise_for_status()
            return r.json() if r.content else None
        except httpx.TransportError:
            if attempt == 2:
                raise
            time.sleep(0.5 * (attempt + 1))


# ---------------------------------------------------------------- agents

if AGENTS_MODE in ("local", "nasiko"):
    sys.path.insert(0, os.getenv("IRONCLAD_AGENTS_DIR", os.path.join(os.path.dirname(__file__), "..", "agents")))
    from client import nasiko_turn_seen as _nasiko_turn_seen  # noqa: E402
    from client import run_agent  # noqa: E402  (agents/client.py, written by the agents workstream)

    # Only Nasiko-hosted agents leave a turn record we can ask about; local agents don't.
    nasiko_turn_seen = _nasiko_turn_seen if AGENTS_MODE == "nasiko" else None
else:
    nasiko_turn_seen = None

    def run_agent(role, *, wf, claim_id, payload, idem_key, timeout_s=300, **_):
        """Stub used until the real agents exist: runs in-process, so a crash kills it too."""
        delay = {"intake": 3, "investigator": 15, "communicator": 3}[role]
        log(f"[stub agent] {role} thinking for {delay}s")
        time.sleep(delay)
        result = {
            "intake": {"summary": "stub intake", "redFlags": [], "evidenceIds": []},
            "investigator": {
                "recommendation": "deny_refer" if payload.get("ringScore", 0) >= 0.3 else "approve",
                "confidence": 0.8,
                "rationale": "stub rationale",
                "evidenceIds": [],
                "ringMembers": [],
            },
            "communicator": {"letter": "stub letter"},
        }[role]
        if idem_key:
            graph("POST", "/ledger/complete", {"key": idem_key, "resultJson": json.dumps(result)})
        return {"result": result, "tokensIn": 0, "tokensOut": 0, "traceId": None, "sessionId": None, "nasikoUrl": None}


def agent_step(inp: dict, step: str, role: str, payload: dict) -> tuple[dict, dict]:
    """Run an agent at most once per (run, step) in durable mode; always re-run in naive mode."""
    key = f"{inp['wf']}:{step}"
    if inp["mode"] == "durable":
        waiting_since = time.time()
        deadline = waiting_since + LEDGER_WAIT_S
        last_check = 0.0
        while True:
            led = graph("POST", "/ledger/claim", {"key": key, "owner": OWNER})
            if led["status"] == "done":
                log(f"{step}: ledger hit, reusing the result of an earlier attempt (0 tokens)")
                return json.loads(led["resultJson"]), {"ledgerHit": True, "note": "recovered from Relate ledger"}
            if led["status"] == "acquired" or led.get("owner") == OWNER:
                break  # ours: either new, or an earlier attempt in this same process failed
            if time.time() > deadline:
                log(f"{step}: agent from {led.get('owner')} never finished, running it again")
                break
            # If Nasiko has no turn for this key, the dead worker's call never reached an agent and nothing
            # will ever complete the ledger: run it again now instead of waiting out LEDGER_WAIT_S.
            # Nasiko lists a turn a few seconds after it starts, so only ask about calls older than ~20 s.
            claimed_at = (led.get("createdAt") or waiting_since * 1000) / 1000
            if nasiko_turn_seen and time.time() - claimed_at > 20 and time.time() - last_check > 8:
                last_check = time.time()
                if nasiko_turn_seen(inp["wf"], key) is False:
                    log(f"{step}: no agent ever received the call from {led.get('owner')}; running it again now")
                    break
            log(f"{step}: agent started by {led.get('owner')} is still working, waiting for its result")
            time.sleep(2)
    with chaos_lock:
        if chaos["rate_limit"] > 0:
            chaos["rate_limit"] -= 1
            raise RuntimeError("429 Too Many Requests (injected by chaos menu)")
    out = run_agent(
        role,
        wf=inp["wf"],
        claim_id=inp["claimId"],
        payload=payload,
        idem_key=key if inp["mode"] == "durable" else None,
        step=step,
        attempt=inp.get("attempt"),
    )
    return out["result"], {
        "tokensIn": out.get("tokensIn", 0),
        "tokensOut": out.get("tokensOut", 0),
        "note": out.get("nasikoUrl") or "",
    }


# ---------------------------------------------------------------- workflow

wfr = wf.WorkflowRuntime()


def maybe_kill(step: str, wf_id: str) -> None:
    with chaos_lock:
        armed = chaos["kill_during"] == step
        delay = chaos["kill_delay"]
    if armed:
        log(f"chaos: this worker (pid {PID}) dies {delay}s into {step}")
        threading.Timer(delay, die, kwargs={"detail": {"duringStep": step}, "wf_id": wf_id}).start()


def chaos_point(name: str, wf_id: str) -> None:
    with chaos_lock:
        armed = chaos["kill_point"] == name
        if armed:
            chaos["kill_point"] = None
    if armed:
        log(f"chaos: this worker (pid {PID}) dies at {name}")
        die(detail={"duringStep": name.split(":")[0], "point": name}, wf_id=wf_id)


def die(detail: dict | None = None, wf_id: str | None = None) -> None:
    try:
        graph("POST", "/events/chaos", {"kind": "kill", "wf": wf_id, "detail": {"pid": PID, **(detail or {})}})
    finally:
        log(f"KILLED pid {PID}")
        os._exit(1)


def tracked(step: str):
    """Record every real execution of an activity as a StepAttempt in Relate. Replays never execute."""

    def deco(fn):
        def activity(ctx, inp: dict):
            a = graph("POST", "/attempts/start", {"wf": inp["wf"], "step": step, "pid": PID, "mode": inp["mode"]})
            log(f"{step} attempt {a['attempt']} START (pid {PID})")
            maybe_kill(step, inp["wf"])
            try:
                out, meta = fn({**inp, "attempt": a["attempt"]})  # attempt shows in the Nasiko turn title
            except Exception as e:
                graph(
                    "POST",
                    f"/attempts/{a['attemptId']}/end",
                    {"status": "failed", "tokensIn": 0, "tokensOut": 0, "ledgerHit": False, "note": str(e)[:300]},
                )
                log(f"{step} attempt {a['attempt']} FAILED: {e}")
                raise
            graph(
                "POST",
                f"/attempts/{a['attemptId']}/end",
                {
                    "status": "done",
                    "tokensIn": meta.get("tokensIn", 0),
                    "tokensOut": meta.get("tokensOut", 0),
                    "ledgerHit": meta.get("ledgerHit", False),
                    "note": meta.get("note", ""),
                },
            )
            log(f"{step} attempt {a['attempt']} DONE")
            return out

        activity.__name__ = step
        return wfr.activity(name=step)(activity)

    return deco


@tracked("ingest_claim")
def ingest_claim(inp):
    c = graph("GET", f"/claims/{inp['claimId']}")
    return {"claimId": c["id"], "amount": c["amount"], "type": c["type"]}, {}


@tracked("intake")
def intake(inp):
    return agent_step(inp, "intake", "intake", {})


@tracked("detect_ring")
def detect_ring(inp):
    graph("POST", f"/claims/{inp['claimId']}/resolve", ok404=True)  # identity resolution, when available
    ring = graph("POST", f"/claims/{inp['claimId']}/ring")
    return {
        "score": ring.get("score", 0),
        "members": ring.get("members", []),
        "unresolvedScore": ring.get("unresolvedScore"),
    }, {}


@tracked("investigate")
def investigate(inp):
    return agent_step(
        inp,
        "investigate",
        "investigator",
        {
            "intake": inp["intake"],
            "evidenceIds": inp["intake"].get("evidenceIds", []),
            "ringScore": inp["ring"]["score"],
            "ringMembers": inp["ring"]["members"],
        },
    )


@tracked("adjuster_gate")
def adjuster_gate(inp):
    return {"opened": True}, {"note": "waiting for adjuster decision"}


@tracked("settle")
def settle(inp):
    d = inp["decision"]
    outcome = "approved" if d["approved"] else "denied-referred"
    rec = inp["recommendation"]
    dec = graph(
        "POST",
        "/decisions",
        {
            "claimId": inp["claimId"],
            "wf": inp["wf"],
            "outcome": outcome,
            "rationale": f"{d['approver']}: {rec.get('rationale', '')}"[:2000],
            "evidenceIds": rec.get("evidenceIds", []),
        },
    )
    payout = None
    if d["approved"]:
        payout = graph(
            "POST",
            "/payouts",
            {"claimId": inp["claimId"], "amount": inp["amount"], "approvedBy": d["approver"], "wf": inp["wf"]},
        )
        chaos_point("settle:after-payout", inp["wf"])  # demo: paid, but the step never reports done
    return {"outcome": outcome, "decisionId": dec.get("id"), "payout": payout}, {}


@tracked("notify")
def notify(inp):
    return agent_step(
        inp,
        "notify",
        "communicator",
        {"decision": inp["outcome"], "rationale": inp["rationale"], "amount": inp["amount"]},
    )


@tracked("record_recommendation")
def record_recommendation(inp):
    rec = inp["recommendation"]
    graph(
        "POST",
        f"/runs/{inp['wf']}/recommendation",
        {
            "recommendation": rec.get("recommendation"),
            "confidence": rec.get("confidence"),
            "rationale": (rec.get("rationale") or "")[:2000],
        },
    )
    return {}, {}


@tracked("resolve_ring")
def resolve_ring(inp):
    graph("POST", f"/claims/{inp['claimId']}/resolve", ok404=True)
    ring = graph("POST", f"/claims/{inp['claimId']}/ring")
    members = ring.get("members") or []
    out = {
        "members": members,
        "ringKey": "ring:" + ",".join(sorted(members)),
        "score": ring.get("score", 0),
        "totalAmount": ring.get("totalAmount", 0),
    }
    if members:
        graph("POST", "/sweeps", {"wf": inp["wf"], "claimId": inp["claimId"], **out})
    return out, {"note": f"{len(members)}-claim ring, score {out['score']}"}


@tracked("refer_ring")
def refer_ring(inp):
    ring, kids = inp["ring"], inp["children"]
    referred = [c["claimId"] for c in kids if c["recommendation"] == "deny_refer"]
    summary = (
        f"Fraud ring of {len(kids)} claims ({', '.join(c['claimId'] for c in kids)}), combined exposure "
        f"${ring['totalAmount']:,.0f}, ring score {ring['score']}. {len(referred)} of {len(kids)} independent "
        f"investigations recommend deny and refer to SIU."
    )
    r = graph(
        "POST",
        "/referrals",
        {
            "ringKey": ring["ringKey"],
            "wf": inp["wf"],
            "claimId": inp["claimId"],
            "members": ring["members"],
            "referredClaims": referred,
            "score": ring["score"],
            "totalAmount": ring["totalAmount"],
            "summary": summary,
        },
    )
    return (
        {"ringKey": ring["ringKey"], "created": r["created"], "summary": summary, "referredClaims": referred},
        {
            "note": "referral written"
            if r["created"]
            else f"referral already existed (duplicateAttempts={r['duplicateAttempts']})"
        },
    )


@tracked("settle_ring")
def settle_ring(inp):
    d = inp["decision"]
    outcome = "approved" if d["approved"] else "denied-referred"
    payouts = 0
    for c in inp["children"]:  # every write is idempotent (decision id = content hash, payout = MERGE on claimId)
        graph(
            "POST",
            "/decisions",
            {
                "claimId": c["claimId"],
                "wf": c["wf"],
                "outcome": outcome,
                "rationale": f"{d['approver']} (ring sweep {inp['wf']}): {c.get('rationale') or ''}"[:2000],
                "evidenceIds": c.get("evidenceIds") or [],
            },
        )
        if d["approved"]:
            payouts += graph(
                "POST",
                "/payouts",
                {"claimId": c["claimId"], "amount": c["amount"], "approvedBy": d["approver"], "wf": c["wf"]},
            )["created"]
    status = "dismissed" if d["approved"] else "escalated" if d["approver"].startswith("timeout") else "confirmed"
    graph("POST", "/referrals/status", {"ringKey": inp["ringKey"], "status": status, "approver": d["approver"]})
    return {"outcome": outcome, "referralStatus": status, "payouts": payouts}, {}


def ask_adjuster(ctx: wf.DaprWorkflowContext, base: dict):
    """Durable human gate: an external event raced against an escalation timer (use with `yield from`)."""
    yield ctx.call_activity(adjuster_gate, input=base, retry_policy=RETRY)
    answer = ctx.wait_for_external_event("adjuster_decision")
    timeout = ctx.create_timer(APPROVAL_TIMEOUT)
    winner = yield wf.when_any([answer, timeout])
    if winner == answer:
        return answer.get_result()
    return {"approved": False, "approver": "timeout-escalated-to-senior-adjuster"}  # never pay without a human


@wfr.workflow(name="claim_investigation")
def claim_investigation(ctx: wf.DaprWorkflowContext, inp: dict):
    base = {"wf": ctx.instance_id, "claimId": inp["claimId"], "mode": inp["mode"]}
    claim = yield ctx.call_activity(ingest_claim, input=base, retry_policy=RETRY)
    intake_res = yield ctx.call_activity(intake, input=base, retry_policy=RETRY)
    ring = yield ctx.call_activity(detect_ring, input=base, retry_policy=RETRY)
    rec = yield ctx.call_activity(investigate, input={**base, "ring": ring, "intake": intake_res}, retry_policy=RETRY)

    if inp.get("sweep"):  # child of a ring sweep: the parent holds one adjuster gate for the whole ring
        yield ctx.call_activity(record_recommendation, input={**base, "recommendation": rec}, retry_policy=RETRY)
        return {
            "wf": ctx.instance_id,
            "claimId": inp["claimId"],
            "amount": claim["amount"],
            "recommendation": rec.get("recommendation"),
            "confidence": rec.get("confidence"),
            "rationale": rec.get("rationale", ""),
            "evidenceIds": rec.get("evidenceIds", []),
        }

    auto_ok = rec["recommendation"] == "approve"
    if claim["amount"] >= APPROVAL_THRESHOLD or ring["score"] >= 0.3:
        decision = yield from ask_adjuster(ctx, base)
    else:
        decision = {"approved": auto_ok, "approver": "auto"}

    settled = yield ctx.call_activity(
        settle,
        input={**base, "decision": decision, "recommendation": rec, "amount": claim["amount"]},
        retry_policy=RETRY,
    )
    yield ctx.call_activity(
        notify,
        input={**base, "outcome": settled["outcome"], "amount": claim["amount"], "rationale": rec.get("rationale", "")},
        retry_policy=RETRY,
    )
    return {
        "claimId": inp["claimId"],
        "recommendation": rec.get("recommendation"),
        "decision": decision,
        "outcome": settled["outcome"],
        "payout": settled["payout"],
    }


@wfr.workflow(name="ring_sweep")
def ring_sweep(ctx: wf.DaprWorkflowContext, inp: dict):
    """Fan out one child claim_investigation per ring member, fan in, then ONE referral and ONE adjuster gate."""
    base = {"wf": ctx.instance_id, "claimId": inp["claimId"], "mode": "durable"}
    ring = yield ctx.call_activity(resolve_ring, input=base, retry_policy=RETRY)
    if len(ring["members"]) < 2:
        return {"claimId": inp["claimId"], "members": [], "referral": None}
    tasks = []
    for m in ring["members"]:
        running = [t for t in tasks if not t.is_complete]
        if len(running) >= SWEEP_PARALLEL:  # bounded fan-out: wait for a slot
            yield wf.when_any(running)
        tasks.append(
            ctx.call_child_workflow(
                claim_investigation,
                instance_id=f"{ctx.instance_id}:{m}",
                input={"claimId": m, "mode": "durable", "sweep": ctx.instance_id},
            )
        )
    children = yield wf.when_all(tasks)

    referral = yield ctx.call_activity(
        refer_ring, input={**base, "ring": ring, "children": children}, retry_policy=RETRY
    )
    decision = yield from ask_adjuster(ctx, base)
    settled = yield ctx.call_activity(
        settle_ring,
        input={**base, "decision": decision, "children": children, "ringKey": ring["ringKey"]},
        retry_policy=RETRY,
    )
    yield ctx.call_activity(
        notify,
        input={**base, "outcome": settled["outcome"], "amount": ring["totalAmount"], "rationale": referral["summary"]},
        retry_policy=RETRY,
    )
    return {
        "claimId": inp["claimId"],
        "ringKey": ring["ringKey"],
        "members": ring["members"],
        "recommendations": {c["claimId"]: c["recommendation"] for c in children},
        "referral": referral,
        "decision": decision,
        **settled,
    }


# ---------------------------------------------------------------- HTTP API

app = FastAPI(title="Ironclad orchestrator")
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000"], allow_methods=["*"], allow_headers=["*"])
client: wf.DaprWorkflowClient | None = None


def heartbeat() -> None:
    while True:
        try:
            http.post(f"{GRAPH}/worker/heartbeat", json={"id": "orchestrator", "pid": PID}, timeout=2)
        except httpx.HTTPError:
            pass
        time.sleep(1)


@app.on_event("startup")
def startup() -> None:
    global client
    wfr.start()
    client = wf.DaprWorkflowClient()
    threading.Thread(target=heartbeat, daemon=True).start()
    log(f"orchestrator ready (pid {PID}, agents={AGENTS_MODE})")


class Investigate(BaseModel):
    mode: str = "durable"
    runId: str | None = None


@app.post("/claims/{claim_id}/investigate")
def investigate_claim(claim_id: str, body: Investigate):
    if body.mode not in ("durable", "naive"):
        raise HTTPException(400, "mode must be durable or naive")
    wf_id = f"claim-{claim_id}-{body.runId or uuid.uuid4().hex[:6]}"
    if client.get_workflow_state(wf_id, fetch_payloads=False) is not None:
        return {"wf": wf_id, "attached": True}
    graph("POST", "/runs", {"wf": wf_id, "claimId": claim_id, "mode": body.mode})
    client.schedule_new_workflow(claim_investigation, input={"claimId": claim_id, "mode": body.mode}, instance_id=wf_id)
    return {"wf": wf_id, "attached": False}


class Sweep(BaseModel):
    runId: str | None = None


@app.post("/rings/{claim_id}/sweep")
@app.post("/claims/{claim_id}/sweep")  # alias the UI built against
def sweep_ring(claim_id: str, body: Sweep | None = None):
    wf_id = f"sweep-{claim_id}-{(body and body.runId) or uuid.uuid4().hex[:6]}"
    if client.get_workflow_state(wf_id, fetch_payloads=False) is not None:
        return {"wf": wf_id, "attached": True}
    graph("POST", "/sweeps", {"wf": wf_id, "claimId": claim_id})
    client.schedule_new_workflow(ring_sweep, input={"claimId": claim_id}, instance_id=wf_id)
    return {"wf": wf_id, "attached": False}


@app.get("/runs/{wf_id}")
def run_status(wf_id: str):
    s = client.get_workflow_state(wf_id)
    if s is None:
        raise HTTPException(404, "no such run")
    return {
        "wf": wf_id,
        "status": s.runtime_status.name,
        "output": json.loads(s.serialized_output) if s.serialized_output else None,
    }


class Decision(BaseModel):
    approved: bool
    approver: str = "adjuster"


@app.post("/runs/{wf_id}/decision")
def decide(wf_id: str, body: Decision):
    client.raise_workflow_event(wf_id, "adjuster_decision", data=body.model_dump())
    return {"ok": True}


class Kill(BaseModel):
    delaySeconds: float | None = None
    duringStep: str | None = None
    point: str | None = None
    wf: str | None = None


@app.post("/chaos/kill")
def chaos_kill(body: Kill):
    if body.point:
        if body.point not in KILL_POINTS:
            raise HTTPException(400, f"point must be one of {sorted(KILL_POINTS)}")
        with chaos_lock:
            chaos["kill_point"] = body.point
        return {"armed": body.point, "pid": PID}
    if body.duringStep:
        if body.duringStep not in STEPS:
            raise HTTPException(400, f"duringStep must be one of {STEPS}")
        # Default 8 s: inside the ~30 s investigation, and late enough that the agent call is already in flight.
        delay = body.delaySeconds if body.delaySeconds is not None else 8.0
        with chaos_lock:
            chaos["kill_during"], chaos["kill_delay"] = body.duringStep, max(delay, 0.0)
        return {"armed": body.duringStep, "delaySeconds": chaos["kill_delay"], "pid": PID}
    threading.Timer(body.delaySeconds if body.delaySeconds is not None else 0.3, die, kwargs={"wf_id": body.wf}).start()
    return {"dying": PID}


class RateLimit(BaseModel):
    count: int = 2


@app.post("/chaos/rate-limit")
def chaos_rate_limit(body: RateLimit):
    with chaos_lock:
        chaos["rate_limit"] = max(0, body.count)
    return {"armed": chaos["rate_limit"]}


@app.get("/")
@app.get("/health")
def health():
    return {"ok": True, "pid": PID, "agents": AGENTS_MODE, "approvalTimeoutS": APPROVAL_TIMEOUT.total_seconds()}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.getenv("APP_PORT", "8002")))
