"""End-to-end checks through client.py (whatever IRONCLAD_AGENTS_MODE says).

    uv run python verify.py roles   # intake -> investigator -> communicator on CLM-1017, with idemKeys
    uv run python verify.py kill    # start investigator in a child process, kill it after 3 s,
                                    # show the agent still finished and wrote the ledger
"""

import json
import os
import subprocess
import sys
import time

import httpx

import client

GRAPH = os.getenv("IRONCLAD_GRAPH_URL_HOST", "http://127.0.0.1:7400")
CLAIM = "CLM-1017"


def ledger(key: str) -> dict | None:
    r = httpx.get(f"{GRAPH}/ledger/{key}", timeout=10)
    return r.json() if r.status_code == 200 else None


def nasiko_turns(session_id: str) -> list:
    if client._mode() != "nasiko":
        return []
    r = client.nasiko_request("GET", f"/api/observability/session/{session_id}/turns", timeout=30)
    if r.status_code != 200:
        return [f"HTTP {r.status_code}: {r.text[:200]}"]
    body = r.json()
    return body.get("data", body) if isinstance(body, dict) else body


def roles() -> None:
    wf = f"verify-{int(time.time())}"
    payloads = {"intake": {}}
    out = {}
    for role, step in (("intake", "intake"), ("investigator", "investigate"), ("communicator", "notify")):
        if role == "investigator":
            payloads[role] = {"intake": {"summary": out["intake"]["result"]["summary"],
                                         "redFlags": out["intake"]["result"]["redFlags"]},
                              "evidenceIds": out["intake"]["result"]["evidenceIds"]}
        if role == "communicator":
            inv = out["investigator"]["result"]
            payloads[role] = {"decision": inv["recommendation"], "rationale": inv["rationale"], "amount": 48500}
        key = f"{wf}:{step}"
        t0 = time.time()
        res = client.run_agent(role, wf=wf, claim_id=CLAIM, payload=payloads[role], idem_key=key)
        out[role] = res
        led = ledger(key)
        print(f"{role:13s} {time.time() - t0:6.1f}s  tokensIn={res['tokensIn']} tokensOut={res['tokensOut']} "
              f"llmCalls={res['llmCalls']} ledger={led and led['status']} trace={res['traceId']} session={res['sessionId']}")
    print("intake red flags:", len(out["intake"]["result"]["redFlags"]), "evidence:", len(out["intake"]["result"]["evidenceIds"]))
    inv = out["investigator"]["result"]
    print("investigator:", inv["recommendation"], inv["confidence"], "ring:", inv["ringMembers"])
    print("letter:", out["communicator"]["result"]["letter"][:300].replace("\n", " "), "...")
    turns = nasiko_turns(out["intake"]["sessionId"])
    print("nasiko turns in session:", json.dumps(turns, default=str)[:3000])


CHILD = """
import sys, json, time
sys.path.insert(0, {here!r})
import client
print("child: calling investigator", flush=True)
client.run_agent("investigator", wf={wf!r}, claim_id={claim!r}, payload={{}}, idem_key={key!r})
print("child: returned (should not happen, it was killed)", flush=True)
"""


def kill() -> None:
    wf = f"killtest-{int(time.time())}"
    key = f"{wf}:investigate"
    code = CHILD.format(here=str(client.HERE), wf=wf, claim=CLAIM, key=key)
    t0 = time.time()
    child = subprocess.Popen([sys.executable, "-c", code])
    time.sleep(3)
    print(f"ledger before kill: {ledger(key) and ledger(key)['status']}")
    # Windows: kill the whole tree (a venv python.exe may be a launcher for the real interpreter)
    subprocess.run(["taskkill", "/F", "/T", "/PID", str(child.pid)], capture_output=True)
    child.wait()
    print(f"caller killed at {time.time() - t0:.1f}s (exit={child.returncode})")
    while time.time() - t0 < 180:
        led = ledger(key)
        if led and led.get("status") == "done":
            res = json.loads(led["resultJson"])
            print(f"ledger {key}: done at {time.time() - t0:.1f}s after the call started -> "
                  f"{res['recommendation']} conf={res['confidence']} evidence={len(res['evidenceIds'])}")
            print("session turns:", json.dumps(nasiko_turns(client.session_id_for(wf)), default=str)[:2000])
            return
        time.sleep(2)
    raise SystemExit("ledger never completed: the agent did not survive the caller's death")


if __name__ == "__main__":
    {"roles": roles, "kill": kill}[sys.argv[1] if len(sys.argv) > 1 else "roles"]()
