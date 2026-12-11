"""The four Relate graph tools as plain functions (httpx only).

Shared by the agents' direct-HTTP fallback (`ironclad.py`) and the MCP server Nasiko builds and runs
(`agents/mcp_relate/server.py`), so the model sees the same text whichever path served the call.
Docstrings are the tool descriptions on both paths.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any

import httpx

GRAPH_URL = os.getenv("IRONCLAD_GRAPH_URL", "http://host.docker.internal:7400").rstrip("/")

_http = httpx.Client(base_url=GRAPH_URL, timeout=30)


def graph(method: str, path: str, **kw: Any) -> Any:
    # Every graph write is a MERGE, so retrying through a graph-service restart (~seconds) is safe.
    for attempt in range(8):
        try:
            r = _http.request(method, path, **kw)
            if r.status_code < 500:
                break
        except httpx.TransportError:
            if attempt == 7:
                raise
        time.sleep(min(0.5 * 2**attempt, 4))
    r.raise_for_status()
    return r.json()


def get_claim(claim_id: str) -> str:
    """Fetch one insurance claim from the claims graph: amount, type, incident date, narrative,
    claimant, phones, address, repair shop and payout bank account. Input: a claim id like CLM-1017."""
    return json.dumps(graph("GET", f"/claims/{claim_id.strip()}"))


def detect_fraud_ring(claim_id: str) -> str:
    """Run multi-hop fraud-ring detection in the graph for a claim. Returns ring members (claim ids),
    the identifiers they share (bank accounts, phones, addresses, repair shops), a 0..1 ring score,
    risk level, combined exposure and an explanation. Input: a claim id like CLM-1017."""
    ring = graph("POST", f"/claims/{claim_id.strip()}/ring")
    ring.pop("links", None)  # pairwise links repeat `shared`; keep the tool result compact
    return json.dumps(ring)


def claim_graph(claim_id: str, hops: int = 3) -> str:
    """Explore the neighbourhood of a claim in the graph up to N hops (1-4): every connected claim,
    person, phone, address, repair shop and bank account, and how they connect. Input: claim id, hops."""
    g = graph("GET", f"/claims/{claim_id.strip()}/graph", params={"hops": max(1, min(int(hops), 4))})
    nodes = [f"{n['id']} ({n.get('caption', '')})" for n in g.get("nodes", [])]
    edges = [f"{e['from']} -{e['type']}-> {e['to']}" for e in g.get("edges", [])]
    return "NODES:\n" + "\n".join(nodes) + "\nEDGES:\n" + "\n".join(edges)


def search_precedents(query: str) -> str:
    """Full-text search over past claim decisions (precedents). Returns the closest past cases with
    their summary and outcome. Input: a short description of the pattern, e.g. 'shared bank account body shop'."""
    return json.dumps(graph("GET", "/precedents", params={"q": query, "limit": 4}))


TOOLS = {f.__name__: f for f in (get_claim, detect_fraud_ring, claim_graph, search_precedents)}
