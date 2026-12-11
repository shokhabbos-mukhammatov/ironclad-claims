"""Spike: does a hand-written Dapr workflow's external-event wait survive a hard kill on Diagrid Cloud?

POST /start/{id}?timeout=120 -> activity "one", then waits for event "approve" (or the timer), then activity "two".
POST /approve/{id} raises the event; POST /kill hard-kills this process; GET /state/{id} shows status.
"""
import os
import threading
import time
from datetime import timedelta

import dapr.ext.workflow as wf
import uvicorn
from fastapi import FastAPI

wfr = wf.WorkflowRuntime()


@wfr.activity(name="spike_step")
def spike_step(ctx, name: str) -> str:
    print(f">>> activity {name} START pid={os.getpid()}", flush=True)
    time.sleep(2)
    print(f">>> activity {name} DONE", flush=True)
    return name


@wfr.workflow(name="spike_approval")
def spike_approval(ctx: wf.DaprWorkflowContext, inp: dict):
    a = yield ctx.call_activity(spike_step, input="one")
    approval = ctx.wait_for_external_event("approve")
    timer = ctx.create_timer(timedelta(seconds=inp.get("timeout", 120)))
    winner = yield wf.when_any([approval, timer])
    decision = approval.get_result() if winner == approval else "TIMEOUT"
    b = yield ctx.call_activity(spike_step, input=f"two:{decision}")
    return {"a": a, "decision": decision, "b": b}


app = FastAPI()
client: wf.DaprWorkflowClient | None = None


@app.on_event("startup")
def _start() -> None:
    global client
    wfr.start()
    client = wf.DaprWorkflowClient()
    print(f">>> spike worker ready pid={os.getpid()}", flush=True)


@app.post("/start/{iid}")
def start(iid: str, timeout: int = 120):
    if client.get_workflow_state(iid) is not None:
        return {"id": iid, "attached": True}
    client.schedule_new_workflow(spike_approval, input={"timeout": timeout}, instance_id=iid)
    return {"id": iid, "attached": False}


@app.post("/approve/{iid}")
def approve(iid: str, decision: str = "APPROVED"):
    client.raise_workflow_event(iid, "approve", data=decision)
    return {"ok": True}


@app.get("/state/{iid}")
def state(iid: str):
    s = client.get_workflow_state(iid)
    return {"status": s.runtime_status.name if s else None, "output": s.serialized_output if s else None}


@app.post("/kill")
def kill():
    print(f">>> KILL pid={os.getpid()}", flush=True)
    threading.Timer(0.2, lambda: os._exit(1)).start()
    return {"dying": os.getpid()}


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("APP_PORT", "8002")))
