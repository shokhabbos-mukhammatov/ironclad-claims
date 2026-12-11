"""End-to-end checks through client.py (whatever IRONCLAD_AGENTS_MODE says).

uv run python verify.py roles   # intake -> investigator -> communicator on CLM-1017, with idemKeys
uv run python verify.py kill    # start investigator in a child process, kill it after 3 s,
                                # show the agent still finished and wrote the ledger
uv run python verify.py offline # no LLM: title format + tool routing (gateway / refusal / fallback)
uv run python verify.py mcp     # one intake call (~$0.02): tools via Nasiko's MCP gateway, spans in Nasiko
uv run python verify.py parallel [5]  # 5 concurrent intake calls (~$0.10): all must reach Nasiko
"""

import json
import os
import subprocess
import sys
import time

import client
import httpx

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
    return (body.get("turns") or body.get("data") or []) if isinstance(body, dict) else body


def roles() -> None:
    wf = f"verify-{int(time.time())}"
    payloads = {"intake": {}}
    out = {}
    for role, step in (("intake", "intake"), ("investigator", "investigate"), ("communicator", "notify")):
        if role == "investigator":
            payloads[role] = {
                "intake": {
                    "summary": out["intake"]["result"]["summary"],
                    "redFlags": out["intake"]["result"]["redFlags"],
                },
                "evidenceIds": out["intake"]["result"]["evidenceIds"],
            }
        if role == "communicator":
            inv = out["investigator"]["result"]
            payloads[role] = {"decision": inv["recommendation"], "rationale": inv["rationale"], "amount": 48500}
        key = f"{wf}:{step}"
        t0 = time.time()
        res = client.run_agent(role, wf=wf, claim_id=CLAIM, payload=payloads[role], idem_key=key)
        out[role] = res
        led = ledger(key)
        print(
            f"{role:13s} {time.time() - t0:6.1f}s  tokensIn={res['tokensIn']} tokensOut={res['tokensOut']} "
            f"llmCalls={res['llmCalls']} ledger={led and led['status']} trace={res['traceId']} session={res['sessionId']}"
        )
    print(
        "intake red flags:",
        len(out["intake"]["result"]["redFlags"]),
        "evidence:",
        len(out["intake"]["result"]["evidenceIds"]),
    )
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
            print(
                f"ledger {key}: done at {time.time() - t0:.1f}s after the call started -> "
                f"{res['recommendation']} conf={res['confidence']} evidence={len(res['evidenceIds'])}"
            )
            print("session turns:", json.dumps(nasiko_turns(client.session_id_for(wf)), default=str)[:2000])
            return
        time.sleep(2)
    raise SystemExit("ledger never completed: the agent did not survive the caller's death")


def tool_spans(trace_id: str) -> list[str]:
    """The execute_tool spans Nasiko recorded in one turn's trace (the MCP gateway writes them)."""
    r = client.nasiko_request("GET", f"/api/observability/trace/{trace_id}", timeout=60)
    if r.status_code != 200:
        return [f"HTTP {r.status_code}"]
    found = []

    def walk(span: dict) -> None:
        kids = span.get("children") or []
        # The gateway records each call as two spans (route + protocol layer); the protocol one has an
        # `mcp.backend <server>` child when the call was forwarded, none when policy refused it.
        # Nasiko leaves `operation` empty on gateway spans in current builds; the span name carries it.
        if span.get("operation") == "execute_tool" or str(span.get("name", "")).startswith("execute_tool"):
            backend = (
                ", ".join(k["name"] for k in kids if k.get("name", "").startswith("mcp.backend")) or "(no backend call)"
            )
            found.append(f"{span['name']} -> {backend} [{span.get('status_code')}, {span.get('latency_ms')} ms]")
        for child in kids:
            walk(child)

    body = r.json()
    body = body.get("data", body)
    for span in body.get("trace", body).get("spans") or []:
        walk(span)
    return found


def mcp(role: str = "intake", claim: str = "CLM-1003") -> None:
    """One real role call (intake ~$0.02): its tools must go through Nasiko's MCP gateway, and Nasiko
    must show the calls as execute_tool spans in the turn's trace."""
    wf = f"mcp-check-{int(time.time())}"
    res = client.run_agent(role, wf=wf, claim_id=claim, payload={}, idem_key=None)
    print(f"{role}: tools={res['tools']} tokens={res['tokensIn']}/{res['tokensOut']} trace={res['traceId']}")
    print(f"  session: {res['nasikoUrl']}")
    time.sleep(8)  # spans reach Tempo through the collector's batch
    for line in tool_spans(res["traceId"]):
        print("  nasiko span:", line)
    assert res["tools"]["via"] == "nasiko-mcp" and res["tools"]["mcp"] > 0 and not res["tools"]["fallback"], res[
        "tools"
    ]


def parallel(n: str = "5") -> None:
    """N concurrent intake calls (~$0.02 each) from one process, as the ring sweep does: every call must
    reach Nasiko (its trace id appears as a turn's flow id in Nasiko) and answer."""
    import threading

    claims = ["CLM-1001", "CLM-1003", "CLM-1005", "CLM-1007", "CLM-1008", "CLM-1010", "CLM-1014", "CLM-1016"][: int(n)]
    stamp = int(time.time())
    out: dict = {}
    gate = threading.Barrier(len(claims))

    def call(claim: str) -> None:
        gate.wait()  # release all threads at once
        t0 = time.time()
        try:
            res = client.run_agent("intake", wf=f"parallel-{stamp}-{claim}", claim_id=claim, payload={}, idem_key=None)
            out[claim] = (round(time.time() - t0, 1), res["traceId"], res["sessionId"], res["tools"])
        except Exception as e:  # noqa: BLE001
            out[claim] = (round(time.time() - t0, 1), None, None, f"{type(e).__name__}: {e}")

    threads = [threading.Thread(target=call, args=(c,)) for c in claims]
    [t.start() for t in threads]
    [t.join() for t in threads]
    missing = []
    for claim, (secs, trace, session, tools) in out.items():
        turns = nasiko_turns(session) if session else []
        flows = {t.get("flow_id") for t in turns if isinstance(t, dict)}
        seen = trace in flows
        missing += [] if seen else [claim]
        print(f"{claim}: {secs:5.1f}s trace={trace} in Nasiko={seen} tools={tools}")
    assert not missing, f"calls that never reached Nasiko: {missing}"
    print(f"all {len(claims)} concurrent calls reached Nasiko and answered")


def offline() -> None:
    """No LLM, no Nasiko: the turn title stays parseable by graph/app.py, and turn tools route
    gateway -> policy refusal / direct-graph fallback as designed (needs the graph on :7400)."""
    import re

    title = re.compile(r"^\[(?P<role>[a-z_]+)\].*?idemKey=(?P<key>\S+)", re.S)  # graph/app.py _TURN_TITLE
    assert client.turn_title("intake", CLAIM, "w", "w:intake") == f"[intake] claim {CLAIM} wf=w idemKey=w:intake"
    m = title.match(client.turn_title("investigator", CLAIM, "w", "w:investigate", "investigate", 2) + "\n{}")
    assert (m["role"], m["key"]) == ("investigator", "w:investigate"), m
    os.environ["IRONCLAD_GRAPH_URL"] = GRAPH
    sys.path.insert(0, str(client.HERE / "src"))
    import ironclad

    tp = "00-" + "ab" * 16 + "-" + "cd" * 8 + "-01"
    st: dict = {}
    assert CLAIM in ironclad.turn_tools(tp, st)["get_claim"].run(claim_id=CLAIM) and st["via"] == "http", st
    ironclad.MCP_URL, ironclad.MCP_TOKEN, ironclad.MCP_PREFIX = "http://gw/api/mcp", "t", "0123456789abcdef"
    seen = []
    ironclad._mcp_call = lambda name, args, t: seen.append((name, args, t)) or "via-mcp"
    st = {}
    assert ironclad.turn_tools(tp, st)["claim_graph"].run(claim_id=CLAIM, hops=2) == "via-mcp"
    assert seen == [("claim_graph", {"claim_id": CLAIM, "hops": 2}, tp)] and st["mcp"] == 1, (seen, st)

    def deny(*_):
        raise ironclad.ToolDenied("blocked")

    def fail(*_):
        raise RuntimeError("gateway 503")

    ironclad._mcp_call, st = deny, {}
    out = ironclad.turn_tools(tp, st)["detect_fraud_ring"].run(claim_id=CLAIM)
    assert out.startswith("Refused by Nasiko") and (st["denied"], st["fallback"]) == (1, 0), st  # never routed around
    ironclad._mcp_call, st = fail, {}
    assert "PRE-" in ironclad.turn_tools(tp, st)["search_precedents"].run(query="shared bank account")
    assert st["fallback"] == 1, st
    print("offline checks OK")


if __name__ == "__main__":
    cmd, *rest = sys.argv[1:] or ["roles"]
    {"roles": roles, "kill": kill, "offline": offline, "mcp": mcp, "parallel": parallel}[cmd](*rest)
