"""Client the orchestrator uses to call the Ironclad agents (dependency: httpx + stdlib only).

    from client import run_agent
    out = run_agent("investigator", wf="claim-CLM-1017-r1", claim_id="CLM-1017",
                    payload={}, idem_key="claim-CLM-1017-r1:investigate")
    out["result"], out["tokensIn"], out["tokensOut"], out["traceId"], out["sessionId"], out["nasikoUrl"]

IRONCLAD_AGENTS_MODE=nasiko (default): log in to Nasiko and call the deployed agent through
POST /api/agents/{uuid} (A2A JSON-RPC message/send). One Nasiko session (A2A contextId) per wf.
IRONCLAD_AGENTS_MODE=local: call the same A2A server directly at IRONCLAD_AGENTS_URL (127.0.0.1:8100).

Raises on HTTP errors and on agent errors (JSON-RPC error or failed task), so Dapr retries apply.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import threading
import uuid

import httpx

ROLES = ("intake", "investigator", "communicator")
HERE = pathlib.Path(__file__).resolve().parent
NASIKO_URL = os.getenv("NASIKO_URL", "http://localhost:8080").rstrip("/")
LOCAL_URL = os.getenv("IRONCLAD_AGENTS_URL", "http://127.0.0.1:8100").rstrip("/")
NASIKO_ENV_FILE = pathlib.Path(os.getenv("NASIKO_ENV_FILE", HERE.parent.parent / "nasiko" / ".env"))
AGENTS_FILE = HERE / "deployed_agents.json"  # written by deploy.py: {role: agent uuid}

_lock = threading.Lock()
_token: str | None = None
_agent_ids: dict[str, str] = {}


class AgentError(RuntimeError):
    """The agent answered, but with an error (JSON-RPC error or a failed task)."""


def _mode() -> str:
    return os.getenv("IRONCLAD_AGENTS_MODE", "nasiko").strip().lower()


def _env_file_value(name: str) -> str | None:
    if not NASIKO_ENV_FILE.exists():
        return None
    for line in NASIKO_ENV_FILE.read_text(encoding="utf-8").splitlines():
        k, sep, v = line.partition("=")
        if sep and k.strip() == name:
            return v.strip().strip('"').strip("'")
    return None


def _login(force: bool = False) -> str:
    """Session JWT from POST /api/auth/login. Test credentials of the local Nasiko stack, read from
    NASIKO_USERNAME/NASIKO_PASSWORD or nasiko/.env (ADMIN_USERNAME/ADMIN_PASSWORD); never logged."""
    global _token
    with _lock:
        if _token and not force:
            return _token
        user = os.getenv("NASIKO_USERNAME") or _env_file_value("ADMIN_USERNAME")
        pw = os.getenv("NASIKO_PASSWORD") or _env_file_value("ADMIN_PASSWORD")
        if not user or not pw:
            raise RuntimeError(f"Nasiko credentials not found (env or {NASIKO_ENV_FILE})")
        r = httpx.post(f"{NASIKO_URL}/api/auth/login", json={"username": user, "password": pw}, timeout=30)
        if r.status_code != 200:
            raise RuntimeError(f"Nasiko login failed: HTTP {r.status_code}")  # body may echo nothing useful
        _token = r.json()["token"]
        return _token


def nasiko_request(method: str, path: str, **kw) -> httpx.Response:
    """Authenticated call to the Nasiko API; re-logs in once on 401."""
    for attempt in (0, 1):
        headers = {**kw.pop("headers", {}), "Authorization": f"Bearer {_login(force=attempt == 1)}"}
        r = httpx.request(method, f"{NASIKO_URL}{path}", headers=headers, **kw)
        if r.status_code != 401:
            return r
    return r


def agent_id(role: str) -> str:
    """Deployed agent uuid for a role: env IRONCLAD_AGENT_ID_<ROLE>, else deployed_agents.json,
    else looked up by name (ironclad-<role>) in Nasiko's agent list."""
    if role in _agent_ids:
        return _agent_ids[role]
    found = os.getenv(f"IRONCLAD_AGENT_ID_{role.upper()}")
    if not found and AGENTS_FILE.exists():
        found = json.loads(AGENTS_FILE.read_text(encoding="utf-8")).get(role)
    if not found:
        r = nasiko_request("GET", "/api/agents", timeout=30)
        r.raise_for_status()
        rows = r.json()
        rows = rows.get("data", rows) if isinstance(rows, dict) else rows
        found = next((a["id"] for a in rows if a.get("name") == f"ironclad-{role}"), None)
    if not found:
        raise RuntimeError(f"no deployed Nasiko agent for role {role!r}; run deploy.py")
    _agent_ids[role] = found
    return found


def session_id_for(wf: str) -> str:
    return "ironclad-" + re.sub(r"[^A-Za-z0-9_.:-]", "-", wf)[:100]


def turn_title(role: str, claim_id: str, wf: str, idem_key: str | None, step: str | None = None,
               attempt: int | None = None) -> str:
    """First line of the message = the Nasiko turn title. graph/app.py parses it with
    its `[role] ... idemKey=<key>` regex, so step/attempt go before `wf=` and idemKey stays last."""
    where = "".join(f" {k}={v}" for k, v in (("step", step), ("attempt", attempt)) if v is not None)
    return f"[{role}] claim {claim_id}{where} wf={wf} idemKey={idem_key}"


def run_agent(role: str, *, wf: str, claim_id: str, payload: dict, idem_key: str | None,
              timeout_s: float = 300, step: str | None = None, attempt: int | None = None) -> dict:
    """step/attempt (optional): the Diagrid step and the Relate attempt number, shown in the Nasiko
    turn title and on the agent's span. Without them the message is exactly as before."""
    if role not in ROLES:
        raise ValueError(f"unknown role {role!r}")
    req = {"role": role, "wf": wf, "claimId": claim_id, "payload": payload or {}, "idemKey": idem_key}
    req.update({k: v for k, v in (("step", step), ("attempt", attempt)) if v is not None})
    trace_id = uuid.uuid4().hex  # our trace id becomes the Nasiko flow id, so it is known before the call
    traceparent = f"00-{trace_id}-{uuid.uuid4().hex[:16]}-01"
    session_id = session_id_for(wf)
    rpc = {
        "jsonrpc": "2.0",
        "id": uuid.uuid4().hex,
        "method": "message/send",
        "params": {
            "message": {
                "kind": "message",
                "role": "user",
                "messageId": uuid.uuid4().hex,
                "contextId": session_id,
                "parts": [
                    {"kind": "text", "text": f"{turn_title(role, claim_id, wf, idem_key, step, attempt)}\n{json.dumps(req)}"},
                    {"kind": "data", "data": req},
                ],
            },
            "configuration": {"blocking": True, "acceptedOutputModes": ["text/plain", "application/json"]},
        },
    }
    headers = {"traceparent": traceparent, "content-type": "application/json"}
    timeout = httpx.Timeout(timeout_s, connect=10)
    nasiko_url = None
    if _mode() == "local":
        r = httpx.post(f"{LOCAL_URL}/", json=rpc, headers=headers, timeout=timeout)
    else:
        aid = agent_id(role)
        r = nasiko_request("POST", f"/api/agents/{aid}", json=rpc, headers=headers, timeout=timeout)
        nasiko_url = f"{NASIKO_URL}/sessions/{session_id}"  # dashboard page of this wf's session
    r.raise_for_status()
    env = _parse_reply(r.json(), role)
    return {
        "result": env["result"],
        "tokensIn": int(env.get("tokensIn") or 0),
        "tokensOut": int(env.get("tokensOut") or 0),
        "traceId": env.get("traceId") or trace_id,
        "sessionId": env.get("sessionId") or session_id,
        "nasikoUrl": nasiko_url,
        "llmCalls": env.get("llmCalls"),
        "durationMs": env.get("durationMs"),
        "ledger": env.get("ledger"),
        "tools": env.get("tools"),  # {via: nasiko-mcp|http, mcp, fallback, denied}
    }


def _parse_reply(rpc: dict, role: str) -> dict:
    if rpc.get("error"):
        raise AgentError(f"{role} agent error: {rpc['error']}")
    task = rpc.get("result") or {}
    task = task.get("task", task)
    state = (task.get("status") or {}).get("state")
    if state in ("failed", "rejected", "canceled"):
        raise AgentError(f"{role} agent task {state}: {json.dumps(task.get('status'))[:500]}")
    for art in task.get("artifacts") or []:
        for part in art.get("parts") or []:
            text = part.get("text")
            if text:
                try:
                    env = json.loads(text)
                except ValueError:
                    continue
                if isinstance(env, dict) and "result" in env:
                    return env
    raise AgentError(f"{role} agent returned no Ironclad result (state={state})")


if __name__ == "__main__":  # quick manual call: python client.py <role> <claimId> [idemKey]
    import sys

    role_arg, claim_arg = sys.argv[1], sys.argv[2]
    out = run_agent(role_arg, wf=os.getenv("WF", "manual-test"), claim_id=claim_arg, payload={},
                    idem_key=sys.argv[3] if len(sys.argv) > 3 else None)
    print(json.dumps(out, indent=2))
