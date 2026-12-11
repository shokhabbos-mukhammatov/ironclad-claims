"""Ironclad Claims agents: intake, investigator crew, communicator.

Each role is a CrewAI crew whose tools query the Ironclad graph (Relate). Inside Nasiko the tools go
through Nasiko's MCP gateway to the `ironclad-relate` MCP server, so every call is checked against
the agent's access policy and recorded by Nasiko; elsewhere (or if the gateway fails) they call the
graph service directly. After a role finishes, and an idempotency key was given, the agent itself
writes the result to the graph ledger before it returns, so an orchestrator that died mid-request
finds the result there.
"""

from __future__ import annotations

import json
import logging
import os
import re
import time
import uuid
from typing import Any

import httpx
import relate_tools
from crewai import LLM, Agent, Crew, Process, Task
from crewai.tools import tool
from relate_tools import GRAPH_URL  # noqa: F401  (logged by __main__)
from relate_tools import graph as _graph

logger = logging.getLogger("ironclad")

MODEL = os.getenv("IRONCLAD_MODEL", "claude-opus-5-5")
MAX_TOKENS = int(os.getenv("IRONCLAD_MAX_TOKENS", "8000"))
STEP_FOR_ROLE = {"intake": "intake", "investigator": "investigate", "communicator": "notify"}

# Nasiko injects MCP_GATEWAY_URL/TOKEN into every deployed agent; deploy.py adds the connector id.
MCP_URL = os.getenv("MCP_GATEWAY_URL", "")
MCP_TOKEN = os.getenv("MCP_GATEWAY_TOKEN", "")
# The gateway names a connector's tools `<first 16 hex of its id>__<tool>` (mcp-gateway types.rs).
MCP_PREFIX = os.getenv("IRONCLAD_MCP_CONNECTOR_ID", "").replace("-", "")[:16]
TOOL_BLOCKED, TOOL_ASK = -32000, -32001  # the gateway's policy answers (mcp-gateway types.rs `codes`)
_mcp_http = httpx.Client(timeout=httpx.Timeout(90, connect=10))


def write_evidence(claim_id: str, kind: str, text: str, source: str, wf: str, step: str) -> str:
    body = {"claimId": claim_id, "kind": kind, "text": text[:600], "source": source, "wf": wf, "step": step}
    return _graph("POST", "/evidence", json=body)["id"]


def ledger_complete(key: str, result: dict) -> dict:
    return _graph("POST", "/ledger/complete", json={"key": key, "resultJson": json.dumps(result)})


# ---------------------------------------------------------------- CrewAI tools (via Nasiko's MCP gateway)


class ToolDenied(Exception):
    """Nasiko's access policy refused the call (blocked, or needs approval)."""


def _mcp_call(name: str, args: dict, traceparent: str) -> str:
    """tools/call through Nasiko's gateway. The traceparent names the Nasiko flow of this turn: the
    gateway resolves the user from it and requires this agent to be a participant of that flow."""
    rpc = {
        "jsonrpc": "2.0",
        "id": uuid.uuid4().hex,
        "method": "tools/call",
        "params": {"name": f"{MCP_PREFIX}__{name}", "arguments": args},
    }
    r = _mcp_http.post(MCP_URL, json=rpc, headers={"Authorization": f"Bearer {MCP_TOKEN}", "traceparent": traceparent})
    r.raise_for_status()
    body = r.json()
    err = body.get("error")
    if err:
        if err.get("code") in (TOOL_BLOCKED, TOOL_ASK):
            raise ToolDenied(err.get("message") or "denied")
        raise RuntimeError(f"gateway error {err.get('code')}: {str(err.get('message'))[:200]}")
    content = (body.get("result") or {}).get("content") or []
    return "\n".join(p.get("text", "") for p in content if p.get("type") == "text")


def turn_tools(traceparent: str | None, stats: dict) -> dict:
    """This turn's CrewAI tools, bound to its traceparent (turns can run concurrently)."""
    via_mcp = bool(MCP_URL and MCP_TOKEN and MCP_PREFIX and traceparent)
    stats.update(via="nasiko-mcp" if via_mcp else "http", mcp=0, fallback=0, denied=0)
    try:  # run tool calls in this turn's OTel context, so instrumented httpx keeps the flow's trace id
        from opentelemetry import context as otel_context

        otel_ctx = otel_context.get_current()
    except ImportError:
        otel_context = otel_ctx = None

    def call(name: str, **args: Any) -> str:
        if via_mcp:
            token = otel_context.attach(otel_ctx) if otel_context else None
            try:
                text = _mcp_call(name, args, traceparent)
                stats["mcp"] += 1
                return text
            except ToolDenied as e:  # a policy decision: tell the model, never route around it
                stats["denied"] += 1
                return f"Refused by Nasiko MCP gateway policy: {e}"
            except Exception as e:  # noqa: BLE001 - gateway unreachable/misconfigured: keep the claim moving
                stats["fallback"] += 1
                stats["lastError"] = str(e)[:200]
                logger.warning("MCP gateway call %s failed (%s); calling the graph directly", name, e)
            finally:
                if token is not None:
                    otel_context.detach(token)
        return relate_tools.TOOLS[name](**args)

    def get_claim(claim_id: str) -> str:
        return call("get_claim", claim_id=claim_id)

    def detect_fraud_ring(claim_id: str) -> str:
        return call("detect_fraud_ring", claim_id=claim_id)

    def claim_graph(claim_id: str, hops: int = 3) -> str:
        return call("claim_graph", claim_id=claim_id, hops=hops)

    def search_precedents(query: str) -> str:
        return call("search_precedents", query=query)

    fns = (get_claim, detect_fraud_ring, claim_graph, search_precedents)
    for f in fns:
        f.__doc__ = relate_tools.TOOLS[f.__name__].__doc__  # one description for both paths
    return {f.__name__: tool(f.__name__)(f) for f in fns}


# ---------------------------------------------------------------- helpers


def make_llm(traceparent: str | None) -> LLM:
    # No temperature/top_p/top_k: Claude Opus 5.5 rejects sampling params.
    kw: dict[str, Any] = {"model": f"anthropic/{MODEL}", "max_tokens": MAX_TOKENS, "timeout": 180}
    if traceparent:  # Nasiko's LLM router rejects calls without the flow's traceparent
        kw["client_params"] = {"default_headers": {"traceparent": traceparent}}
    return LLM(**kw)


def parse_json(text: str) -> dict:
    """The last top-level JSON object in a model answer (models sometimes wrap it in prose/fences)."""
    text = text.strip()
    try:
        return json.loads(text)
    except ValueError:
        pass
    fenced = re.findall(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    for cand in reversed(fenced):
        try:
            return json.loads(cand)
        except ValueError:
            continue
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        return json.loads(text[start : end + 1])
    raise ValueError(f"no JSON object in model output: {text[:200]!r}")


def _usage(crew_output: Any) -> tuple[int, int, int]:
    u = getattr(crew_output, "token_usage", None)
    if u is None:
        return 0, 0, 0
    return int(u.prompt_tokens or 0), int(u.completion_tokens or 0), int(u.successful_requests or 0)


# ---------------------------------------------------------------- roles


def run_intake(claim_id: str, wf: str, payload: dict, llm_factory, tools: dict) -> tuple[dict, Any]:
    analyst = Agent(
        role="Claims Intake Analyst",
        goal="Read a new insurance claim and extract the parties, assets and every fraud red flag.",
        backstory="Ten years on a busy auto and property claims desk. You read narratives closely and "
        "notice the details that do not add up: recent cash purchases, third-party payout accounts, "
        "witnesses who show up on other claims, convenient repair shops.",
        tools=[tools["get_claim"]],
        llm=llm_factory(),
        max_iter=3,
        allow_delegation=False,
        verbose=False,
    )
    task = Task(
        description=(
            "Claim {claim_id} has just arrived. Use the get_claim tool to read it (do not guess its contents). "
            "Extract the key entities (people, vehicle, phones, address, repair shop, bank account) and every "
            "red flag that a fraud investigator should look at."
        ),
        expected_output=(
            'Only a JSON object, no prose: {"summary": "2-3 sentence summary of the claim", '
            '"entities": ["short entity description", ...] (max 6), '
            '"redFlags": ["one specific red flag per item", ...] (max 6)}'
        ),
        agent=analyst,
    )
    out = Crew(agents=[analyst], tasks=[task], process=Process.sequential, verbose=False).kickoff(
        inputs={"claim_id": claim_id}
    )
    data = parse_json(out.raw)
    step = payload.get("step") or STEP_FOR_ROLE["intake"]
    red_flags = [str(x) for x in data.get("redFlags", [])][:6]
    entities = [str(x) for x in data.get("entities", [])][:6]
    ev_ids = [write_evidence(claim_id, "red_flag", t, "intake-agent", wf, step) for t in red_flags]
    ev_ids += [write_evidence(claim_id, "entity", t, "intake-agent", wf, step) for t in entities]
    return {"summary": data.get("summary", ""), "redFlags": red_flags, "entities": entities, "evidenceIds": ev_ids}, out


def run_investigator(claim_id: str, wf: str, payload: dict, llm_factory, tools: dict) -> tuple[dict, Any]:
    analyst = Agent(
        role="Graph Analyst",
        goal="Map the network around a claim in the claims graph and establish whether it belongs to an organized ring.",
        backstory="You are a link-analysis specialist in a special investigations unit. You never assert a "
        "connection you have not seen in the graph; you query it.",
        tools=[tools["detect_fraud_ring"], tools["claim_graph"], tools["get_claim"]],
        llm=llm_factory(),
        max_iter=4,
        allow_delegation=False,
        verbose=False,
    )
    investigator = Agent(
        role="Fraud Investigator",
        goal="Decide whether a claim should be approved or denied and referred to the SIU, with evidence.",
        backstory="A senior fraud investigator. You weigh the graph analyst's findings against how similar "
        "past cases were decided, and you write rationales an adjuster can defend.",
        tools=[tools["search_precedents"], tools["get_claim"]],
        llm=llm_factory(),
        max_iter=4,
        allow_delegation=False,
        verbose=False,
    )
    intake_notes = payload.get("intake") or {}
    map_task = Task(
        description=(
            "Investigate claim {claim_id}. Use detect_fraud_ring on it, then claim_graph (hops 3) to see the "
            "network. Identify the ring members, the shared identifiers (bank accounts, phones, addresses, shops) "
            "and the combined exposure. Intake notes, if any: {intake_notes}"
        ),
        expected_output="A concise list of graph findings: ring members, what they share, ring score, exposure.",
        agent=analyst,
    )
    decide_task = Task(
        description=(
            "Using the graph analyst's findings for claim {claim_id}, search past decisions with search_precedents "
            "(at least once, describing the pattern you see) and decide: approve, or deny_refer (deny and refer "
            "to the Special Investigations Unit)."
        ),
        expected_output=(
            'Only a JSON object, no prose: {"recommendation": "approve" or "deny_refer", '
            '"confidence": number 0..1, "rationale": "3-5 sentences citing graph facts and precedents", '
            '"ringMembers": [claim ids], "keyFindings": ["one fact per item", ...] (max 5), '
            '"precedentIds": [ids of precedents you relied on]}'
        ),
        agent=investigator,
        context=[map_task],
    )
    out = Crew(
        agents=[analyst, investigator], tasks=[map_task, decide_task], process=Process.sequential, verbose=False
    ).kickoff(inputs={"claim_id": claim_id, "intake_notes": json.dumps(intake_notes)[:1500]})
    data = parse_json(out.raw)
    rec = "deny_refer" if str(data.get("recommendation", "")).lower().startswith("deny") else "approve"
    step = payload.get("step") or STEP_FOR_ROLE["investigator"]
    findings = [str(x) for x in data.get("keyFindings", [])][:5]
    ev_ids = [write_evidence(claim_id, "finding", t, "investigator-crew", wf, step) for t in findings]
    for pid in data.get("precedentIds", [])[:3]:
        ev_ids.append(
            write_evidence(claim_id, "precedent", f"Relied on precedent {pid}", "investigator-crew", wf, step)
        )
    prior = [e for e in (payload.get("evidenceIds") or []) if e not in ev_ids]
    result = {
        "recommendation": rec,
        "confidence": max(0.0, min(1.0, float(data.get("confidence", 0.5)))),
        "rationale": data.get("rationale", ""),
        "evidenceIds": prior + ev_ids,
        "ringMembers": [str(m) for m in data.get("ringMembers", [])],
        "keyFindings": findings,
        "precedentIds": data.get("precedentIds", []),
    }
    return result, out


def run_communicator(claim_id: str, wf: str, payload: dict, llm_factory, tools: dict) -> tuple[dict, Any]:
    writer = Agent(
        role="Claims Communicator",
        goal="Write clear, respectful, legally careful letters to claimants about their claim decision.",
        backstory="You write customer letters for an insurer's claims department: plain language, no jargon, "
        "never accusatory, always stating next steps and how to appeal.",
        tools=[tools["get_claim"]],
        llm=llm_factory(),
        max_iter=3,
        allow_delegation=False,
        verbose=False,
    )
    task = Task(
        description=(
            "Draft the letter to the claimant of claim {claim_id}. Use get_claim to get the claimant's name and "
            "the claim details. The decision is: {decision}. Never mention fraud rings or other claimants; "
            "for a referral say the claim needs further review by a specialist team. If no decision is given, "
            "write a neutral claim-status letter. Write only the letter: no notes or commentary before or after it."
        ),
        expected_output="Only the letter text, ready to send, signed 'Ironclad Mutual Claims Department'.",
        agent=writer,
    )
    decision = {k: payload.get(k) for k in ("decision", "outcome", "approved", "amount", "rationale") if k in payload}
    out = Crew(agents=[writer], tasks=[task], process=Process.sequential, verbose=False).kickoff(
        inputs={"claim_id": claim_id, "decision": json.dumps(decision or payload)[:1500]}
    )
    return {"letter": out.raw.strip()}, out


ROLES = {"intake": run_intake, "investigator": run_investigator, "communicator": run_communicator}


def run_role(req: dict, traceparent: str | None = None) -> dict:
    """Run one role and write the ledger. Returns the response envelope (without trace/session ids)."""
    role = req.get("role") or os.getenv("IRONCLAD_ROLE", "")
    if role not in ROLES:
        raise ValueError(f"unknown role {role!r}; expected one of {sorted(ROLES)}")
    claim_id, wf = req["claimId"], req.get("wf") or "adhoc"
    idem_key = req.get("idemKey")
    t0 = time.time()
    tool_stats: dict = {}
    tools = turn_tools(traceparent, tool_stats)
    result, out = ROLES[role](claim_id, wf, req.get("payload") or {}, lambda: make_llm(traceparent), tools)
    tokens_in, tokens_out, calls = _usage(out)
    ledger = None
    if idem_key:  # written before returning, so a dead caller's retry finds it
        ledger = ledger_complete(idem_key, result)
    return {
        "role": role,
        "result": result,
        "tokensIn": tokens_in,
        "tokensOut": tokens_out,
        "llmCalls": calls,
        "durationMs": int((time.time() - t0) * 1000),
        "idemKey": idem_key,
        "ledger": "written" if ledger and not ledger.get("alreadyDone") else ("already_done" if ledger else "skipped"),
        "model": MODEL,
        "tools": tool_stats,  # {via: nasiko-mcp|http, mcp, fallback, denied}: how this turn's tool calls were served
    }
