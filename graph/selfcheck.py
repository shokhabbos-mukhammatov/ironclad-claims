"""End-to-end self-check against a RUNNING graph service (default http://127.0.0.1:7400).

Usage: uv run python selfcheck.py [base_url]
Resets the store (seed?reset=true) at the start and again at the end, so it leaves a clean seeded demo.
"""

import json
import sys
import threading
import time
import uuid

import httpx

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:7400"
DEMO = "CLM-1017"
RING_A = {"CLM-1004", "CLM-1009", "CLM-1013", "CLM-1017", "CLM-1022"}
RING_B = {"CLM-1006", "CLM-1015", "CLM-1020"}
CLEAN = "CLM-1012"

http = httpx.Client(base_url=BASE, timeout=30)
results: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    results.append((name, ok, detail))
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}", flush=True)


def call(method: str, path: str, **kw):
    r = http.request(method, path, **kw)
    if r.status_code >= 400:
        raise AssertionError(f"{method} {path} -> {r.status_code} {r.text[:300]}")
    return r.json()


class SSE:
    """Collects (event, data) pairs from /events on a background thread."""

    def __init__(self):
        self.events: list[tuple[str, dict]] = []
        self.ready = threading.Event()
        threading.Thread(target=self._run, daemon=True).start()
        assert self.ready.wait(10), "SSE stream did not open"

    def _run(self):
        with httpx.stream("GET", BASE + "/events", timeout=None) as r:
            self.ready.set()
            name = None
            for line in r.iter_lines():
                if line.startswith("event:"):
                    name = line.split(":", 1)[1].strip()
                elif line.startswith("data:") and name:
                    self.events.append((name, json.loads(line.split(":", 1)[1])))
                    name = None

    def wait_for(self, pred, timeout=5.0):
        end = time.time() + timeout
        while time.time() < end:
            for ev in list(self.events):
                if pred(ev):
                    return ev
            time.sleep(0.05)
        return None


def main() -> None:
    h = call("GET", "/health")
    check("health", h["ok"] is True and "nodeCount" in h, f"store={h['store']} nodes={h['nodeCount']}")

    s = call("POST", "/admin/seed", params={"reset": "true"})
    check("seed reset", s["claims"] == 25 and s["people"] == 25 and s["rings"] == 2, json.dumps(s))
    check(
        "seed: rings only appear after resolution",
        s["exactRings"] == 3 and s["sameAs"] == 14,
        f"exact-match rings={s['exactRings']} (two disconnected ring-A pairs + ring B), "
        f"after resolution rings={s['rings']}, SAME_AS edges={s['sameAs']}",
    )
    s2 = call("POST", "/admin/seed")
    n1 = call("GET", "/health")["nodeCount"]
    call("POST", "/admin/seed")
    check(
        "seed is idempotent (MERGE)",
        call("GET", "/health")["nodeCount"] == n1 and s2["rings"] == 2,
        f"nodeCount stays {n1} after re-seeding",
    )

    claims = call("GET", "/claims")
    keys = {"id", "amount", "type", "status", "narrative", "flagged"}
    check(
        "list claims",
        len(claims) == 25 and all(keys <= c.keys() for c in claims),
        f"{len(claims)} claims, fields {sorted(keys)} present",
    )

    c = call("GET", f"/claims/{DEMO}")
    check(
        "claim detail + parties",
        c["amount"] == 48500
        and c["claimant"]["name"]
        and c["phones"]
        and c["shop"]["name"] == "Kwik Lane Collision & Body"
        and c["bankAccount"]["iban"],
        f"{c['id']} ${c['amount']:,} by {c['claimant']['name']}, phones={c['phones']}, shop={c['shop']['name']}",
    )
    r404 = http.get("/claims/NOPE")
    check("unknown claim -> 404", r404.status_code == 404, str(r404.status_code))

    g = call("GET", f"/claims/{DEMO}/graph", params={"hops": 2})
    ids = {n["id"] for n in g["nodes"]}
    shape_ok = (
        all({"id", "label", "caption", "props"} <= n.keys() for n in g["nodes"])
        and all({"id", "from", "to", "type"} <= e.keys() for e in g["edges"])
        and all(e["from"] in ids and e["to"] in ids for e in g["edges"])
    )
    check(
        "graph JSON shape (hops=2)",
        shape_ok and f"Claim:{DEMO}" in ids,
        f"{len(g['nodes'])} nodes, {len(g['edges'])} edges, labels={sorted({n['label'] for n in g['nodes']})}",
    )
    g4 = call("GET", f"/claims/{DEMO}/graph", params={"hops": 4})
    ring_in_g4 = {n["props"]["id"] for n in g4["nodes"] if n["label"] == "Claim"}
    check("graph hops=4 reaches whole ring", RING_A <= ring_in_g4, f"claims in view: {sorted(ring_in_g4)}")

    sse = SSE()

    ring = call("POST", f"/claims/{DEMO}/ring")
    kinds = {link["kind"] for link in ring["links"]}
    check(
        "ring for demo claim",
        set(ring["members"]) == RING_A
        and ring["score"] >= 0.7
        and {"bank", "phone", "shop"} <= kinds
        and all({"from", "to", "via", "kind"} <= link.keys() for link in ring["links"]),
        f"members={ring['members']} score={ring['score']} links={len(ring['links'])} kinds={sorted(kinds)}",
    )
    print("      explanation:", ring["explanation"])
    check("SSE got ring event", sse.wait_for(lambda e: e[0] == "ring" and e[1]["data"]["claimId"] == DEMO) is not None)
    resolved_links = [link for link in ring["links"] if link["resolved"]]
    check(
        "identity resolution: before/after",
        len(ring["members"]) >= 5
        and len(ring["unresolvedMembers"]) == 2
        and ring["unresolvedScore"] <= ring["score"] - 0.4
        and ring["unresolvedLevel"] == "low"
        and resolved_links
        and all(link["resolvedVia"] and link["method"] for link in resolved_links),
        f"exact-match: {len(ring['unresolvedMembers'])} claims, score {ring['unresolvedScore']} -> "
        f"after resolution: {len(ring['members'])} claims, score {ring['score']} "
        f"({ring['resolvedLinks']}/{len(ring['links'])} links via SAME_AS)",
    )

    r1 = call("POST", "/claims/CLM-1022/resolve")
    same_before = {
        e["id"] for e in call("GET", f"/claims/{DEMO}/graph", params={"hops": 4})["edges"] if e["type"] == "SAME_AS"
    }
    r2 = call("POST", "/claims/CLM-1022/resolve")
    same_after = {
        e["id"] for e in call("GET", f"/claims/{DEMO}/graph", params={"hops": 4})["edges"] if e["type"] == "SAME_AS"
    }
    person = [x for x in r1["resolved"] if x["label"] == "Person"]
    check(
        "resolve is idempotent (MERGE)",
        r1["count"] == r2["count"] > 0 and r2["created"] == 0 and same_before == same_after,
        f"count {r1['count']} then {r2['count']}, created on 2nd call={r2['created']}, SAME_AS edges in graph={len(same_after)}",
    )
    check(
        "person resolved by name + DOB + phone",
        len(person) == 1 and "same DOB" in person[0]["basis"],
        f"{person[0]['aCaption']} == {person[0]['bCaption']} ({person[0]['basis']}, confidence {person[0]['confidence']})"
        if person
        else "no person match",
    )
    check(
        "SSE got resolve event",
        sse.wait_for(lambda e: e[0] == "resolve" and e[1]["data"]["claimId"] == "CLM-1022") is not None,
    )
    decoys = {cid: call("POST", f"/claims/{cid}/resolve") for cid in ("CLM-1008", "CLM-1021")}
    decoy_rings = {cid: call("POST", f"/claims/{cid}/ring")["members"] for cid in decoys}
    check(
        "decoys do not merge (precision)",
        all(not any(x["label"] == "Person" for x in d["resolved"]) and len(d["rejected"]) == 1 for d in decoys.values())
        and all(m == [] for m in decoy_rings.values()),
        "; ".join(
            f"{d['rejected'][0]['aCaption']} vs {d['rejected'][0]['bCaption']}: {d['rejected'][0]['reason']}"
            for d in decoys.values()
            if d["rejected"]
        ),
    )
    g3 = call("GET", f"/claims/{DEMO}/graph", params={"hops": 3})
    same_edges = [e for e in g3["edges"] if e["type"] == "SAME_AS"]
    check(
        "graph JSON includes SAME_AS edges",
        same_edges and all(e["props"].get("method") for e in same_edges),
        f"{len(same_edges)} SAME_AS edges at hops=3, e.g. {same_edges[0]['from']} -> {same_edges[0]['to']}"
        if same_edges
        else "none",
    )
    ringb = call("POST", "/claims/CLM-1015/ring")
    check(
        "ring B (shared address + contractor)",
        set(ringb["members"]) == RING_B
        and 0.3 <= ringb["score"] < 0.7
        and {link["kind"] for link in ringb["links"]} == {"address", "shop"},
        f"members={ringb['members']} score={ringb['score']} level={ringb['level']}",
    )
    clean = call("POST", f"/claims/{CLEAN}/ring")
    check(
        "ring for clean claim is empty",
        clean["members"] == [] and clean["links"] == [] and clean["score"] == 0,
        f"score={clean['score']} explanation={clean['explanation']!r}",
    )
    flagged = {x["id"] for x in call("GET", "/claims") if x["flagged"]}
    check("flagged after detection", flagged == RING_A | RING_B, f"flagged={sorted(flagged)}")

    prec = call("GET", "/precedents", params={"q": "shared phone numbers repair shop bank account", "limit": 5})
    check(
        "precedent full-text search",
        prec
        and prec[0]["id"] in {"PRE-001", "PRE-005"}
        and all({"id", "summary", "outcome", "score"} <= p.keys() for p in prec),
        f"top={[(p['id'], p['outcome'], round(p['score'], 2)) for p in prec[:3]]}",
    )
    weird = http.get("/precedents", params={"q": 'rear-end (staged) AND "fraud"!'})
    empty = call("GET", "/precedents", params={"q": "", "limit": 3})
    check(
        "precedents tolerate punctuation / empty q",
        weird.status_code == 200 and len(empty) == 3,
        f"punctuation -> {weird.status_code}, empty -> {len(empty)} rows",
    )

    wf = f"claim-{DEMO}-selfcheck-{uuid.uuid4().hex[:6]}"
    run = call("POST", "/runs", json={"wf": wf, "claimId": DEMO, "mode": "durable"})
    runs = call("GET", "/runs", params={"claimId": DEMO})
    check(
        "create + list runs",
        run["wf"] == wf and run["created"] and any(x["wf"] == wf for x in runs),
        f"{len(runs)} run(s) for {DEMO}",
    )
    check("SSE got run event", sse.wait_for(lambda e: e[0] == "run" and e[1]["data"]["wf"] == wf) is not None)

    a1 = call("POST", "/attempts/start", json={"wf": wf, "step": "investigate", "pid": 111, "mode": "durable"})
    call(
        "POST",
        f"/attempts/{a1['attemptId']}/end",
        json={"status": "crashed", "tokensIn": 900, "tokensOut": 0, "ledgerHit": False, "note": "killed"},
    )
    a2 = call("POST", "/attempts/start", json={"wf": wf, "step": "investigate", "pid": 222, "mode": "durable"})
    call(
        "POST",
        f"/attempts/{a2['attemptId']}/end",
        json={"status": "ok", "tokensIn": 0, "tokensOut": 0, "ledgerHit": True, "note": "from ledger"},
    )
    a3 = call("POST", "/attempts/start", json={"wf": wf, "step": "settle", "pid": 222})
    check(
        "attempt numbering",
        (a1["attempt"], a2["attempt"], a3["attempt"]) == (1, 2, 1),
        f"investigate -> {a1['attempt']}, {a2['attempt']}; settle -> {a3['attempt']}",
    )
    check(
        "SSE got attempt_start/attempt_end",
        sse.wait_for(lambda e: e[0] == "attempt_end" and e[1]["data"]["id"] == a2["attemptId"]) is not None
        and sse.wait_for(lambda e: e[0] == "attempt_start" and e[1]["data"]["id"] == a3["attemptId"]) is not None,
    )

    key = f"{wf}:investigate"
    l1 = call("POST", "/ledger/claim", json={"key": key, "owner": a1["attemptId"]})
    l2 = call("POST", "/ledger/claim", json={"key": key, "owner": a2["attemptId"]})
    result = {"recommendation": "deny", "ringScore": ring["score"]}
    call("POST", "/ledger/complete", json={"key": key, "resultJson": json.dumps(result)})
    l3 = call("POST", "/ledger/claim", json={"key": key, "owner": "third"})
    late = call("POST", "/ledger/complete", json={"key": key, "resultJson": json.dumps({"recommendation": "approve"})})
    entry = call("GET", f"/ledger/{key}")
    check(
        "ledger acquire -> in_progress -> done",
        (l1["status"], l2["status"], l3["status"]) == ("acquired", "in_progress", "done")
        and json.loads(l3["resultJson"]) == result,
        f"{l1['status']} -> {l2['status']} -> {l3['status']} resultJson={l3['resultJson']}",
    )
    check(
        "ledger first completion wins",
        late["alreadyDone"] and json.loads(entry["resultJson"]) == result and entry["owner"] == a1["attemptId"],
        f"late complete alreadyDone={late['alreadyDone']}",
    )
    check("ledger missing key -> 404", http.get("/ledger/nope:none").status_code == 404)

    e1 = call(
        "POST",
        "/evidence",
        json={
            "claimId": DEMO,
            "kind": "ring",
            "text": "Shares bank account with 3 claims",
            "source": "detect_ring",
            "wf": wf,
            "step": "detect_ring",
        },
    )
    e2 = call(
        "POST",
        "/evidence",
        json={
            "claimId": DEMO,
            "kind": "ring",
            "text": "Shares bank account with 3 claims",
            "source": "detect_ring",
            "wf": wf,
            "step": "detect_ring",
        },
    )
    check(
        "evidence id is content hash (idempotent)",
        e1["id"] == e2["id"] and e1["created"] and not e2["created"],
        e1["id"],
    )
    d1 = call(
        "POST",
        "/decisions",
        json={
            "claimId": DEMO,
            "wf": wf,
            "outcome": "referred-SIU",
            "rationale": "first pass",
            "evidenceIds": [e1["id"]],
        },
    )
    d2 = call(
        "POST",
        "/decisions",
        json={
            "claimId": DEMO,
            "wf": wf,
            "outcome": "denied-fraud",
            "rationale": "ring confirmed",
            "evidenceIds": [e1["id"]],
        },
    )
    d2b = call(
        "POST",
        "/decisions",
        json={
            "claimId": DEMO,
            "wf": wf,
            "outcome": "denied-fraud",
            "rationale": "ring confirmed",
            "evidenceIds": [e1["id"]],
        },
    )
    check(
        "decisions + SUPERSEDES",
        d2["supersedes"] == [d1["id"]] and d2b["id"] == d2["id"] and not d2b["created"],
        f"{d2['id']} supersedes {d2['supersedes']}",
    )

    p1 = call("POST", "/payouts", json={"claimId": DEMO, "amount": 48500, "approvedBy": "adjuster-1", "wf": wf})
    p2 = call("POST", "/payouts", json={"claimId": DEMO, "amount": 48500, "approvedBy": "adjuster-1", "wf": wf})
    check(
        "payout effectively-once",
        p1["created"] is True and p2["created"] is False and p2["duplicateAttempts"] == 1,
        f"first created={p1['created']}, second created={p2['created']} duplicateAttempts={p2['duplicateAttempts']}",
    )
    check(
        "SSE got payout event",
        sse.wait_for(
            lambda e: e[0] == "payout" and e[1]["data"]["claimId"] == DEMO and e[1]["data"]["created"] is False
        )
        is not None,
    )

    call("POST", "/events/chaos", json={"kind": "kill", "detail": "selfcheck crash marker", "wf": wf})
    ev = sse.wait_for(lambda e: e[0] == "chaos" and e[1]["data"].get("wf") == wf)
    check(
        "SSE receives chaos event",
        ev is not None and {"type", "data", "ts"} <= ev[1].keys(),
        json.dumps(ev[1]) if ev else "no event",
    )

    t = call("GET", f"/runs/{wf}/timeline")
    steps = [(a["step"], a["attempt"]) for a in t["attempts"]]
    check(
        "timeline",
        t["run"]["wf"] == wf
        and steps == [("investigate", 1), ("investigate", 2), ("settle", 1)]
        and len(t["ledger"]) == 1
        and t["ledger"][0]["status"] == "done"
        and len(t["decisions"]) == 2
        and t["payout"]["duplicateAttempts"] == 1
        and len(t["evidence"]) == 1
        and len(t["chaos"]) == 1,
        f"attempts={steps} ledger={len(t['ledger'])} decisions={len(t['decisions'])} "
        f"payout.dup={t['payout']['duplicateAttempts']} evidence={len(t['evidence'])} chaos={len(t['chaos'])}",
    )
    check("timeline unknown wf -> 404", http.get("/runs/nope/timeline").status_code == 404)

    sw, members = f"sweep-{DEMO}-selfcheck-{uuid.uuid4().hex[:6]}", sorted(RING_A)
    rk = "ring:" + ",".join(members)
    call("POST", "/sweeps", json={"wf": sw, "claimId": DEMO})
    pending = call("GET", f"/sweeps/{sw}")
    call(
        "POST",
        "/sweeps",
        json={"wf": sw, "claimId": DEMO, "members": members, "ringKey": rk, "score": 0.97, "totalAmount": 97050},
    )
    kid = f"{sw}:CLM-1004"
    call("POST", "/attempts/start", json={"wf": kid, "step": "investigate", "pid": 333, "mode": "durable"})
    call("POST", f"/runs/{sw}:CLM-1009/recommendation", json={"recommendation": "deny_refer", "confidence": 0.9})
    ref = {"ringKey": rk, "wf": sw, "claimId": DEMO, "members": members, "referredClaims": ["CLM-1009"], "summary": "x"}
    f1, f2 = call("POST", "/referrals", json=ref), call("POST", "/referrals", json=ref)
    call("POST", "/referrals/status", json={"ringKey": rk, "status": "confirmed", "approver": "adjuster-1"})
    v = call("GET", f"/sweeps/{sw}")
    st = {c["claimId"]: c["status"] for c in v["children"]}
    check(
        "ring sweep: children, statuses, one referral",
        pending["children"] == []
        and [c["claimId"] for c in v["children"]] == members
        and (st["CLM-1004"], st["CLM-1009"], st["CLM-1013"]) == ("running", "done", "pending")
        and f1["created"]
        and not f2["created"]
        and f2["duplicateAttempts"] == 1
        and v["referral"]["status"] == "confirmed"
        and v["parent"]["kind"] == "sweep",
        f"children={st} referral created={f1['created']} then {f2['created']} dup={f2['duplicateAttempts']}",
    )
    check(
        "SSE got sweep/recommendation/referral events",
        all(sse.wait_for(lambda e, t=t: e[0] == t) is not None for t in ("sweep", "recommendation", "referral")),
    )
    check("sweep unknown wf -> 404", http.get("/sweeps/nope").status_code == 404)

    wid = f"selfcheck-worker-{uuid.uuid4().hex[:4]}"
    call("POST", "/worker/heartbeat", json={"id": wid, "pid": 4242})
    st1 = call("GET", "/worker/status")
    alive_ev = sse.wait_for(lambda e: e[0] == "worker" and e[1]["data"]["id"] == wid and e[1]["data"]["alive"])
    time.sleep(3.6)
    st2 = call("GET", "/worker/status")
    dead_ev = sse.wait_for(lambda e: e[0] == "worker" and e[1]["data"]["id"] == wid and not e[1]["data"]["alive"])
    check(
        "heartbeat alive then dead after 3 s",
        st1["alive"] and st1["pid"] == 4242 and not st2["alive"],
        f"alive={st1['alive']} -> after 3.6 s alive={st2['alive']}",
    )
    check("SSE worker alive/dead flip events", alive_ev is not None and dead_ev is not None)

    pre = http.options("/claims", headers={"Origin": "http://localhost:3000", "Access-Control-Request-Method": "POST"})
    check(
        "CORS for http://localhost:3000",
        pre.headers.get("access-control-allow-origin") == "http://localhost:3000",
        str(pre.headers.get("access-control-allow-origin")),
    )

    final = call("POST", "/admin/seed", params={"reset": "true"})
    check("final reset leaves clean seeded store", final["rings"] == 2, json.dumps(final))

    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
