"""Ironclad graph service: the only process that opens the Relate store for writing.

A Relate connection may only be used by the thread that opened it, so every query runs on one
dedicated worker thread. That also serialises every read-then-write below, which is what makes
the ledger/attempt/payout logic atomic (this process is the store's only writer).
"""

import asyncio
import hashlib
import itertools
import json
import math
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Literal

import relate
from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict
from sse_starlette import EventSourceResponse

# Default store lives next to the repo (../../ironclad-data/relate), outside synced folders such as OneDrive.
STORE = os.environ.get(
    "IRONCLAD_RELATE_PATH", str(Path(__file__).resolve().parent.parent.parent / "ironclad-data" / "relate")
)
SEED_FILE = Path(__file__).parent / "seed" / "claims.json"
DEAD_AFTER_MS = 3000

SCHEMA = [
    *(
        f"CREATE CONSTRAINT {label.lower()}_{key.lower()} IF NOT EXISTS FOR (n:{label}) REQUIRE n.{key} IS UNIQUE"
        for label, key in [
            ("Claim", "id"),
            ("Person", "id"),
            ("Phone", "number"),
            ("Address", "line"),
            ("Shop", "id"),
            ("BankAccount", "iban"),
            ("Evidence", "id"),
            ("Decision", "id"),
            ("Precedent", "id"),
            ("Run", "wf"),
            ("StepAttempt", "id"),
            ("LedgerEntry", "key"),
            ("Payout", "claimId"),
            ("Worker", "id"),
            ("Chaos", "id"),
            ("Referral", "ringKey"),
        ]
    ),
    "CREATE FULLTEXT INDEX precedent_summary IF NOT EXISTS FOR (n:Precedent) ON EACH [n.summary]",
    # Identity resolution: blocking-key indexes plus a full-text index for person-name candidates.
    *(
        f"CREATE INDEX {label.lower()}_norm IF NOT EXISTS FOR (n:{label}) ON (n.norm)"
        for label in ("Phone", "Address", "Shop", "BankAccount")
    ),
    "CREATE INDEX person_dob IF NOT EXISTS FOR (n:Person) ON (n.dob)",
    "CREATE FULLTEXT INDEX person_name IF NOT EXISTS FOR (n:Person) ON EACH [n.name]",
]

# Key property per label, used to give graph nodes stable ids like "Phone:+1 415-555-0142".
KEY = {
    "Claim": "id",
    "Person": "id",
    "Phone": "number",
    "Address": "line",
    "Shop": "id",
    "BankAccount": "iban",
    "Evidence": "id",
    "Decision": "id",
    "Precedent": "id",
    "Run": "wf",
    "StepAttempt": "id",
    "LedgerEntry": "key",
    "Payout": "claimId",
    "Worker": "id",
    "Chaos": "id",
    "Referral": "ringKey",
}
CAPTION = {"Person": "name", "Shop": "name", "Evidence": "kind", "Decision": "outcome"}

# ---------------------------------------------------------------- Relate access (one thread)

_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="relate")
_conn: Any = None  # only ever touched on the _pool thread


class NotFound(Exception):
    pass


def _open() -> None:
    global _conn
    Path(STORE).parent.mkdir(parents=True, exist_ok=True)
    _conn = relate.connect(STORE)  # durability mode left at the default "full" (fsync per commit)
    for stmt in SCHEMA:
        _conn.execute(stmt)


def _close() -> None:
    if _conn is not None:
        _conn.close()


def q(cypher: str, **params: Any) -> list[dict]:
    return [dict(r) for r in _conn.execute(cypher, params).fetchall()]


async def db(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(_pool, fn, *args)


def now_ms() -> int:
    return int(time.time() * 1000)


def need_claim(claim_id: str) -> None:
    if not q("MATCH (c:Claim {id: $id}) RETURN c.id AS id", id=claim_id):
        raise NotFound(f"claim {claim_id} not found")


def as_json_text(v: Any) -> str | None:
    return v if v is None or isinstance(v, str) else json.dumps(v)


# ---------------------------------------------------------------- SSE pub/sub + worker liveness

_subs: set[asyncio.Queue] = set()
_worker: dict = {"id": None, "pid": None, "lastBeat": None}
_last_published: tuple = (False, None)  # (alive, pid) last broadcast as a "worker" event


def publish(type_: str, data: Any) -> None:
    msg = {"type": type_, "data": data, "ts": now_ms()}
    for sub in list(_subs):
        try:
            sub.put_nowait(msg)
        except asyncio.QueueFull:
            pass  # shortcut: a client 1000 events behind loses events; it should re-read /runs/{wf}/timeline


def worker_status() -> dict:
    lb = _worker["lastBeat"]
    return {**_worker, "alive": lb is not None and now_ms() - lb < DEAD_AFTER_MS}


def publish_worker_if_changed() -> None:
    global _last_published
    s = worker_status()
    if (s["alive"], s["pid"]) != _last_published:
        _last_published = (s["alive"], s["pid"])
        publish("worker", s)


async def watch_worker() -> None:
    while True:
        await asyncio.sleep(0.25)
        publish_worker_if_changed()


# ---------------------------------------------------------------- app


@asynccontextmanager
async def lifespan(_: FastAPI):
    await db(_open)  # fails startup loudly if another process holds the store ("storage locked")
    watcher = asyncio.create_task(watch_worker())
    yield
    watcher.cancel()
    await db(_close)


app = FastAPI(title="Ironclad graph service", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(NotFound)
async def _not_found(_: Request, e: NotFound):
    return JSONResponse({"detail": str(e)}, status_code=404)


@app.exception_handler(relate.Error)
async def _relate_error(_: Request, e: relate.Error):
    return JSONResponse({"detail": f"{type(e).__name__}: {e}"}, status_code=500)


@app.get("/health")
async def health():
    rows = await db(lambda: q("MATCH (n) RETURN count(n) AS c"))
    return {"ok": True, "store": STORE, "nodeCount": rows[0]["c"]}


# ---------------------------------------------------------------- seed


def _seed(reset: bool, resolve: bool) -> dict:
    data = json.loads(SEED_FILE.read_text(encoding="utf-8"))
    if reset:
        q("MATCH (n) DETACH DELETE n")
    q("UNWIND $rows AS r MERGE (s:Shop {id: r.id}) SET s.name = r.name", rows=data["shops"])
    q(
        """UNWIND $rows AS r
         MERGE (p:Person {id: r.id}) SET p.name = r.name, p.dob = r.dob
         MERGE (a:Address {line: r.address}) MERGE (p)-[:LIVES_AT]->(a)
         WITH p, r UNWIND r.phones AS num
         MERGE (ph:Phone {number: num}) MERGE (p)-[:HAS_PHONE]->(ph)""",
        rows=data["people"],
    )
    q(
        """UNWIND $rows AS r
         MERGE (c:Claim {id: r.id})
         ON CREATE SET c.status = 'open', c.flagged = false
         SET c.policyId = r.policyId, c.amount = r.amount, c.type = r.type,
             c.incidentDate = r.incidentDate, c.narrative = r.narrative
         WITH c, r MATCH (p:Person {id: r.personId}) MERGE (c)-[:FILED_BY]->(p)
         WITH c, r MATCH (s:Shop {id: r.shopId}) MERGE (c)-[:REPAIRED_AT]->(s)
         WITH c, r MERGE (b:BankAccount {iban: r.iban}) MERGE (c)-[:PAYS_TO]->(b)""",
        rows=data["claims"],
    )
    q(
        "UNWIND $rows AS r MERGE (p:Precedent {id: r.id}) SET p.summary = r.summary, p.outcome = r.outcome",
        rows=data["precedents"],
    )
    _normalize(only_missing=False)
    if resolve:
        for c in data["claims"]:
            _resolve(c["id"], normalize=False)
    same_as = q("MATCH ()-[r:SAME_AS]->() RETURN count(r) AS n")[0]["n"]

    # Count rings by running the real detector over every claim, so the answer is measured, not copied.
    def rings(resolved: bool) -> int:
        return len({frozenset(m) for c in data["claims"] if len(m := _ring_scan(c["id"], resolved)[0]) > 1})

    return {
        "claims": len(data["claims"]),
        "people": len(data["people"]),
        "rings": rings(True),
        "exactRings": rings(False),
        "sameAs": same_as,
        "precedents": len(data["precedents"]),
    }


@app.post("/admin/seed")
async def seed(reset: bool = False, resolve: bool = True):
    return await db(_seed, reset, resolve)


def _unresolve() -> dict:
    removed = q("MATCH ()-[r:SAME_AS]->() RETURN count(r) AS n")[0]["n"]
    q("MATCH ()-[r:SAME_AS]->() DELETE r")
    q("MATCH (c:Claim) SET c.flagged = false, c.ringScore = null")
    return {"sameAsRemoved": removed}


@app.post("/admin/unresolve")
async def unresolve():
    """Soft demo reset: forget identity resolution (SAME_AS edges, ring flags) but keep every run, ledger
    entry, decision and payout, so the ring can be revealed live again without losing recorded evidence."""
    result = await db(_unresolve)
    publish("resolve", {"unresolved": True, **result})
    return result


# ---------------------------------------------------------------- claims + graph


@app.get("/claims")
async def list_claims():
    return await db(
        lambda: q("""
        MATCH (c:Claim) OPTIONAL MATCH (c)-[:FILED_BY]->(p:Person)
        RETURN c.id AS id, c.amount AS amount, c.type AS type, c.status AS status, c.narrative AS narrative,
               coalesce(c.flagged, false) AS flagged, c.ringScore AS ringScore, p.name AS claimant,
               c.incidentDate AS incidentDate, c.policyId AS policyId
        ORDER BY c.id""")
    )


def _claim(claim_id: str) -> dict:
    rows = q(
        """
        MATCH (c:Claim {id: $id})
        OPTIONAL MATCH (c)-[:FILED_BY]->(p:Person)
        OPTIONAL MATCH (p)-[:HAS_PHONE]->(ph:Phone)
        OPTIONAL MATCH (p)-[:LIVES_AT]->(a:Address)
        OPTIONAL MATCH (c)-[:REPAIRED_AT]->(s:Shop)
        OPTIONAL MATCH (c)-[:PAYS_TO]->(b:BankAccount)
        RETURN c {.*} AS claim, p {.*} AS claimant, collect(DISTINCT ph.number) AS phones,
               a.line AS address, s {.*} AS shop, b.iban AS iban""",
        id=claim_id,
    )
    if not rows:
        raise NotFound(f"claim {claim_id} not found")
    r = rows[0]
    return {
        **r["claim"],
        "flagged": bool(r["claim"].get("flagged")),
        "claimant": r["claimant"],
        "phones": r["phones"],
        "address": r["address"],
        "shop": r["shop"],
        "bankAccount": {"iban": r["iban"]} if r["iban"] else None,
    }


@app.get("/claims/{claim_id}")
async def get_claim(claim_id: str):
    return await db(_claim, claim_id)


def node_id(labels: list[str], props: dict) -> str:
    label = labels[0] if labels else "Node"
    return f"{label}:{props.get(KEY.get(label, 'id'))}"


def _graph(claim_id: str, hops: int) -> dict:
    need_claim(claim_id)
    # Breadth-first, one hop per query: the same nodes (distance <= hops) and edges (touching distance < hops)
    # as a variable-length path match, without enumerating paths, which explodes once SAME_AS links make the
    # neighbourhood dense (a 4-hop path match hit Relate's 256 MB expression limit).
    start = q(
        "MATCH (c:Claim {id: $id}) RETURN elementId(c) AS eid, labels(c) AS labels, properties(c) AS props", id=claim_id
    )
    seen = {n["eid"]: n for n in start}
    frontier = list(seen)
    rel_rows: dict[str, dict] = {}
    for _ in range(hops):
        if not frontier:
            break
        step = q(
            """MATCH (n)-[r]-(m) WHERE elementId(n) IN $f
               RETURN elementId(r) AS rid, type(r) AS type, elementId(startNode(r)) AS s, elementId(endNode(r)) AS e,
                      properties(r) AS props, elementId(m) AS eid, labels(m) AS labels, properties(m) AS mprops""",
            f=frontier,
        )
        nxt = []
        for r in step:
            rel_rows.setdefault(r["rid"], r)
            if r["eid"] not in seen:
                seen[r["eid"]] = {"eid": r["eid"], "labels": r["labels"], "props": r["mprops"]}
                nxt.append(r["eid"])
        frontier = nxt
    nodes = list(seen.values())
    rels = list(rel_rows.values())
    ids = {n["eid"]: node_id(n["labels"], n["props"]) for n in nodes}
    out_nodes = []
    for n in nodes:
        label = n["labels"][0] if n["labels"] else "Node"
        caption = n["props"].get(CAPTION.get(label, KEY.get(label, "id")))
        out_nodes.append({"id": ids[n["eid"]], "label": label, "caption": caption, "props": n["props"]})
    edges = [
        {
            "id": f"{ids[r['s']]}-{r['type']}->{ids[r['e']]}",
            "from": ids[r["s"]],
            "to": ids[r["e"]],
            "type": r["type"],
            "props": r["props"],
        }
        for r in rels
    ]
    return {"nodes": out_nodes, "edges": edges}


@app.get("/claims/{claim_id}/graph")
async def claim_graph(claim_id: str, hops: int = 2):
    return await db(_graph, claim_id, max(1, min(hops, 5)))


# ---------------------------------------------------------------- identity resolution

# Deterministic normalizers: each turns an identifier into a blocking key stored as `norm` on the node.
# Nodes of one label with the same key are the same real-world entity -> (a)-[:SAME_AS]->(b).
ADDRESS_WORDS = {
    "st": "street",
    "ave": "avenue",
    "av": "avenue",
    "rd": "road",
    "dr": "drive",
    "ln": "lane",
    "ct": "court",
    "blvd": "boulevard",
    "sq": "square",
    "apt": "unit",
    "ste": "unit",
    "suite": "unit",
}
SHOP_NOISE = {"and", "shop", "body", "the", "inc", "llc", "co"}


def norm_phone(s: str) -> str:
    d = re.sub(r"\D", "", s)
    return "+1" + d[1:] if len(d) == 11 and d[0] == "1" else "+1" + d if len(d) == 10 else "+" + d


def norm_iban(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9]", "", s).upper()


def norm_address(s: str) -> str:
    # shortcut: "st" always means Street (never Saint); fine for this dataset, use a real address parser otherwise.
    words = [ADDRESS_WORDS.get(w, w) for w in re.findall(r"[a-z0-9]+", s.lower().replace("#", " unit "))]
    return " ".join(w for i, w in enumerate(words) if i == 0 or w != words[i - 1])


def norm_shop(s: str) -> str:
    return " ".join(w for w in re.findall(r"[a-z0-9]+", s.lower().replace("&", " and ")) if w not in SHOP_NOISE)


def name_key(s: str) -> str:
    return " ".join(re.findall(r"[a-z]+", (s or "").lower()))


# label -> (key property, value property, normalizer, SAME_AS method, confidence)
IDENTIFIERS = {
    "Phone": ("number", "number", norm_phone, "phone-e164", 0.99),
    "BankAccount": ("iban", "iban", norm_iban, "iban-compact", 1.0),
    "Address": ("line", "line", norm_address, "address-normalized", 0.95),
    "Shop": ("id", "name", norm_shop, "shop-name-normalized", 0.9),
}
NAME_SIM = 0.85  # person rule: name similarity >= 0.85 AND (same DOB OR a shared normalized phone)


def _normalize(only_missing: bool) -> None:
    missing = "WHERE n.norm IS NULL" if only_missing else ""
    for label, (key, value, fn, _, _) in IDENTIFIERS.items():
        rows = q(f"MATCH (n:{label}) {missing} RETURN n.{key} AS k, n.{value} AS v")
        if rows:
            q(
                f"UNWIND $rows AS r MATCH (n:{label} {{{key}: r.k}}) SET n.norm = r.norm",
                rows=[{"k": r["k"], "norm": fn(r["v"] or "")} for r in rows],
            )
    rows = q(f"MATCH (n:Person) {missing.replace('norm', 'nameKey')} RETURN n.id AS k, n.name AS v")
    if rows:
        q(
            "UNWIND $rows AS r MATCH (p:Person {id: r.k}) SET p.nameKey = r.norm",
            rows=[{"k": r["k"], "norm": name_key(r["v"])} for r in rows],
        )


def _same_as(label: str, key: str, a: str, b: str, method: str, confidence: float, basis: str) -> bool:
    a, b = sorted((a, b))  # one direction per pair, so MERGE never creates a mirror edge
    existed = (
        q(f"MATCH (:{label} {{{key}: $a}})-[r:SAME_AS]->(:{label} {{{key}: $b}}) RETURN count(r) AS n", a=a, b=b)[0][
            "n"
        ]
        > 0
    )
    if not existed:
        q(
            f"""MATCH (x:{label} {{{key}: $a}}), (y:{label} {{{key}: $b}})
              MERGE (x)-[r:SAME_AS]->(y)
              ON CREATE SET r.method = $m, r.confidence = $c, r.basis = $basis, r.createdAt = $now""",
            a=a,
            b=b,
            m=method,
            c=confidence,
            basis=basis,
            now=now_ms(),
        )
    return not existed


def _resolve(claim_id: str, normalize: bool = True) -> dict:
    need_claim(claim_id)
    if normalize:
        _normalize(only_missing=True)
    resolved, rejected = [], []

    # 1. Identifiers (phone, address, shop, bank): every node with the same blocking key is one entity.
    mine = q(
        """MATCH (c:Claim {id: $id})-[:FILED_BY|HAS_PHONE|LIVES_AT|REPAIRED_AT|PAYS_TO*1..2]->(n)
                WHERE n:Phone OR n:Address OR n:Shop OR n:BankAccount
                RETURN DISTINCT labels(n)[0] AS label, n.norm AS norm""",
        id=claim_id,
    )
    for row in mine:
        label, norm = row["label"], row["norm"]
        key, value, _, method, conf = IDENTIFIERS[label]
        group = q(f"MATCH (n:{label} {{norm: $norm}}) RETURN n.{key} AS k, n.{value} AS v ORDER BY k", norm=norm)
        for x, y in itertools.combinations(group, 2):
            created = _same_as(label, key, x["k"], y["k"], method, conf, f"normalized key {norm}")
            resolved.append(
                {
                    "label": label,
                    "a": f"{label}:{x['k']}",
                    "b": f"{label}:{y['k']}",
                    "aCaption": x["v"],
                    "bCaption": y["v"],
                    "method": method,
                    "confidence": conf,
                    "basis": f"normalized key {norm}",
                    "created": created,
                }
            )

    # 2. People: full-text name search + same DOB + shared normalized phone generate candidates;
    #    a fixed rule decides: name similarity >= NAME_SIM and (same DOB or shared phone).
    for me in q(
        """MATCH (:Claim {id: $id})-[:FILED_BY]->(p:Person) OPTIONAL MATCH (p)-[:HAS_PHONE]->(ph:Phone)
                   RETURN p.id AS id, p.name AS name, p.dob AS dob, p.nameKey AS nk, collect(ph.norm) AS phones""",
        id=claim_id,
    ):
        cands: set[str] = set()
        if me["nk"]:
            cands |= {
                r["id"]
                for r in q(
                    """MATCH (o:Person)
                SEARCH o IN (FULLTEXT INDEX person_name FOR $t LIMIT 20) SCORE AS s RETURN o.id AS id""",
                    t=me["nk"],
                )
            }
        if me["dob"]:
            cands |= {r["id"] for r in q("MATCH (o:Person {dob: $dob}) RETURN o.id AS id", dob=me["dob"])}
        cands |= {
            r["id"]
            for r in q(
                """MATCH (o:Person)-[:HAS_PHONE]->(ph:Phone) WHERE ph.norm IN $phones
                                        RETURN DISTINCT o.id AS id""",
                phones=me["phones"],
            )
        }
        cands.discard(me["id"])
        for o in q(
            """MATCH (o:Person) WHERE o.id IN $ids OPTIONAL MATCH (o)-[:HAS_PHONE]->(ph:Phone)
                      RETURN o.id AS id, o.name AS name, o.dob AS dob, o.nameKey AS nk, collect(ph.norm) AS phones
                      ORDER BY id""",
            ids=sorted(cands),
        ):
            sim = round(SequenceMatcher(None, me["nk"] or "", o["nk"] or "").ratio(), 2)
            if sim < NAME_SIM:
                continue  # different names: a shared phone or DOB here is a ring signal, not a duplicate person
            same_dob = bool(me["dob"]) and me["dob"] == o["dob"]
            shared = sorted(set(me["phones"]) & set(o["phones"]))
            pair = {
                "label": "Person",
                "a": f"Person:{me['id']}",
                "b": f"Person:{o['id']}",
                "aCaption": me["name"],
                "bCaption": o["name"],
                "nameSimilarity": sim,
            }
            if same_dob or shared:
                basis = " + ".join(
                    [f"name similarity {sim}"]
                    + (["same DOB"] if same_dob else [])
                    + ([f"shared phone {shared[0]}"] if shared else [])
                )
                conf = round(min(0.99, 0.6 * sim + 0.2 * same_dob + 0.2 * bool(shared)), 2)
                created = _same_as("Person", "id", me["id"], o["id"], "person-name+dob/phone", conf, basis)
                resolved.append(
                    {**pair, "method": "person-name+dob/phone", "confidence": conf, "basis": basis, "created": created}
                )
            else:
                rejected.append(
                    {
                        **pair,
                        "reason": f"names match ({sim}) but DOB differs ({me['dob']} vs "
                        f"{o['dob']}) and no phone is shared: kept as different people",
                    }
                )
    return {
        "claimId": claim_id,
        "resolved": resolved,
        "count": len(resolved),
        "created": sum(r["created"] for r in resolved),
        "rejected": rejected,
    }


@app.post("/claims/{claim_id}/resolve")
async def resolve(claim_id: str):
    result = await db(_resolve, claim_id)
    publish("resolve", result)
    return result


# ---------------------------------------------------------------- fraud ring detection

# One multi-hop pattern finds every claim linked to a frontier claim through one shared identity:
#   exact      Claim-[:REPAIRED_AT]->Shop<-[:REPAIRED_AT]-Claim                                  (2 hops)
#              Claim-[:PAYS_TO]->BankAccount<-[:PAYS_TO]-Claim                                   (2 hops)
#              Claim-[:FILED_BY]->Person-[:HAS_PHONE|LIVES_AT]->X<-[...]-Person<-[:FILED_BY]-Claim (4 hops)
#              Claim-[:FILED_BY]->Person<-[:FILED_BY]-Claim  (same claimant twice)              (2 hops)
#   resolved   the same, with exactly one SAME_AS hop between two nodes of one label, e.g.
#              Claim->Person->Phone-[:SAME_AS]-Phone<-Person<-Claim                               (5 hops)
#              Claim->Person-[:SAME_AS]-Person<-Claim                                             (3 hops)
# Interior nodes may not be claims, so each match is a direct link through one (resolved) entity.
RING_LINKS = """
MATCH (c:Claim) WHERE c.id IN $ids
MATCH p = (c)-[:%s*2..%d]-(o:Claim)
WHERE o.id <> c.id AND none(n IN nodes(p)[1..-1] WHERE n:Claim)
WITH c, o, [n IN nodes(p) WHERE n:Phone OR n:Address OR n:Shop OR n:BankAccount] AS idn,
     [n IN nodes(p) WHERE n:Person] AS ppl, [r IN relationships(p) WHERE type(r) = 'SAME_AS'] AS same
WHERE (size(same) = 0 AND (size(idn) = 1 OR (size(idn) = 0 AND size(ppl) = 1)))
   OR (size(same) = 1 AND ((size(idn) = 2 AND labels(idn[0]) = labels(idn[1])) OR (size(idn) = 0 AND size(ppl) = 2)))
WITH c, o, same, CASE WHEN size(idn) = 0 THEN ppl ELSE idn END AS v
RETURN DISTINCT c.id AS from, o.id AS to,
       CASE WHEN 'Phone' IN labels(v[0]) THEN 'phone' WHEN 'Address' IN labels(v[0]) THEN 'address'
            WHEN 'Shop' IN labels(v[0]) THEN 'shop' WHEN 'BankAccount' IN labels(v[0]) THEN 'bank'
            ELSE 'person' END AS kind,
       [x IN v | coalesce(x.number, x.line, x.name, x.iban)] AS vals,
       [x IN v | coalesce(x.number, x.line, x.id, x.iban)] AS keys,
       [r IN same | r.method] AS methods, [r IN same | r.confidence] AS confs
"""
BASE_TYPES = "FILED_BY|HAS_PHONE|LIVES_AT|REPAIRED_AT|PAYS_TO"
RING_EXACT = RING_LINKS % (BASE_TYPES, 4)
RING_RESOLVED = RING_LINKS % (BASE_TYPES + "|SAME_AS", 5)
MAX_DEGREES = 3  # follow links transitively: claim -> linked claims -> their linked claims -> ...
# How unusual it is for unrelated claimants to share each kind of identity.
WEIGHT = {"bank": 0.6, "person": 0.5, "phone": 0.45, "address": 0.35, "shop": 0.25}
NOUN = {"bank": "bank account", "person": "claimant", "phone": "phone", "address": "address", "shop": "repair shop"}
FLAG_AT = 0.3


def _ring_scan(claim_id: str, resolved: bool) -> tuple[set[str], list[dict]]:
    members, frontier, links = {claim_id}, {claim_id}, {}
    for _ in range(MAX_DEGREES):
        found = q(RING_RESOLVED if resolved else RING_EXACT, ids=sorted(frontier))
        for r in found:
            a, b, vals, keys = r["from"], r["to"], r["vals"], r["keys"]
            if a > b:  # links are undirected: store each once, from < to
                a, b, vals, keys = b, a, vals[::-1], keys[::-1]
            links[(a, b, r["kind"], tuple(keys))] = {
                "from": a,
                "to": b,
                "kind": r["kind"],
                "via": vals[0],
                "resolvedVia": vals[1] if len(vals) > 1 else None,
                "resolved": len(vals) > 1,
                "method": r["methods"][0] if r["methods"] else None,
                "confidence": r["confs"][0] if r["confs"] else None,
                "keys": keys,
            }
        frontier = {r["to"] for r in found} - members
        members |= frontier
        if not frontier:
            break
    return members, [links[k] for k in sorted(links)]


def _entities(links: list[dict]) -> list[dict]:
    """Group links into real-world entities: nodes joined by a SAME_AS link count once."""
    parent: dict[str, str] = {}

    def find(x: str) -> str:
        parent.setdefault(x, x)
        while parent[x] != x:
            x = parent[x]
        return x

    for link in links:
        ks = [f"{link['kind']}:{k}" for k in link["keys"]]
        for k in ks[1:]:
            parent[find(k)] = find(ks[0])
    groups: dict[str, dict] = {}
    for link in links:
        g = groups.setdefault(
            find(f"{link['kind']}:{link['keys'][0]}"),
            {"kind": link["kind"], "claims": set(), "variants": set(), "byClaim": {}},
        )
        g["claims"].update((link["from"], link["to"]))
        g["variants"].update(v for v in (link["via"], link["resolvedVia"]) if v)
        g["byClaim"][link["from"]] = link["via"]  # the spelling each claim actually carries
        g["byClaim"][link["to"]] = link["resolvedVia"] or link["via"]
    return sorted(groups.values(), key=lambda g: (-WEIGHT[g["kind"]], -len(g["claims"]), min(g["variants"])))


def _display(e: dict, claim_id: str) -> str:
    return e["byClaim"].get(claim_id) or max(sorted(e["variants"]), key=list(e["byClaim"].values()).count)


def _score(n_members: int, entities: list[dict]) -> float:
    if n_members < 2:
        return 0.0
    identity = 1 - math.prod(1 - WEIGHT[e["kind"]] for e in entities)
    size = min(1.0, (n_members - 1) / 4)  # 2 claims -> 0.25 ... 5+ claims -> 1.0
    return round(identity * (0.6 + 0.4 * size), 2)


def _level(score: float) -> str:
    return "high" if score >= 0.7 else "medium" if score >= FLAG_AT else "low" if score > 0 else "none"


def _ring(claim_id: str, write: bool = True) -> dict:
    """Ring detection. write=False computes the same answer without recording flagged/ringScore."""
    need_claim(claim_id)
    ex_members, ex_links = _ring_scan(claim_id, resolved=False)
    members, links = _ring_scan(claim_id, resolved=True)
    ex_score, entities = _score(len(ex_members), _entities(ex_links)), _entities(links)
    score, others = _score(len(members), entities), sorted(members - {claim_id})
    ex_others = sorted(ex_members - {claim_id})
    before = {
        "unresolvedScore": ex_score,
        "unresolvedLevel": _level(ex_score),
        "unresolvedMembers": [claim_id, *ex_others] if ex_others else [],
    }
    if not others:
        if write:
            q("MATCH (c:Claim {id: $id}) SET c.flagged = false, c.ringScore = 0.0", id=claim_id)
        return {
            "claimId": claim_id,
            "members": [],
            "links": [],
            "shared": [],
            "score": 0.0,
            "level": "none",
            "totalAmount": 0,
            "resolvedLinks": 0,
            **before,
            "explanation": f"No other claim shares a phone, address, repair shop, bank account or claimant "
            f"identity with {claim_id}, even after identity resolution "
            f"(searched {MAX_DEGREES} degrees out).",
        }
    level = _level(score)
    total = q("MATCH (c:Claim) WHERE c.id IN $ids RETURN sum(c.amount) AS t", ids=sorted(members))[0]["t"]
    if write:
        q(
            "MATCH (c:Claim) WHERE c.id IN $ids SET c.flagged = $f, c.ringScore = $s",
            ids=sorted(members),
            f=score >= FLAG_AT,
            s=score,
        )

    def describe(e: dict) -> str:
        variants, shown = sorted(e["variants"]), f"'{_display(e, claim_id)}'"
        if len(variants) > 1:
            shown += f" (resolved from {len(variants)} spellings: {' / '.join(variants)})"
        return f"{NOUN[e['kind']]} {shown} links {len(e['claims'])} claims"

    exact = (
        f"Exact matching links {claim_id} to {len(ex_others)} other claim(s) ({', '.join(ex_others)}; "
        f"score {ex_score}, {_level(ex_score)})"
        if ex_others
        else f"Exact matching finds no claim linked to {claim_id}"
    )
    n_resolved = sum(link["resolved"] for link in links)
    explanation = (
        f"{exact}. After identity resolution ({n_resolved} of {len(links)} links needed a SAME_AS hop) "
        f"it sits in a {len(members)}-claim ring ({', '.join(others)}) through {len(entities)} shared "
        f"identities: {'; '.join(describe(e) for e in entities)}. Combined exposure ${total:,.0f}. "
        f"Ring score {score} ({level}): unrelated claimants rarely share bank accounts, phones or "
        f"identities; a shared repair shop alone is weak evidence."
    )
    return {
        "claimId": claim_id,
        "members": [claim_id, *others],
        "links": [{k: v for k, v in link.items() if k != "keys"} for link in links],
        "shared": [
            {
                "kind": e["kind"],
                "via": _display(e, claim_id),
                "variants": sorted(e["variants"]),
                "resolved": len(e["variants"]) > 1,
                "claims": sorted(e["claims"]),
                "variantByClaim": dict(sorted(e["byClaim"].items())),
            }
            for e in entities
        ],
        "score": score,
        "level": level,
        "totalAmount": total,
        "resolvedLinks": n_resolved,
        **before,
        "explanation": explanation,
    }


@app.post("/claims/{claim_id}/ring")
async def detect_ring(claim_id: str):
    result = await db(_ring, claim_id)
    publish("ring", result)
    return result


@app.get("/claims/{claim_id}/ring")
async def read_ring(claim_id: str):
    """Read-only ring view for the UI: same answer as POST, writes nothing, broadcasts nothing."""
    return await db(_ring, claim_id, False)


# ---------------------------------------------------------------- precedents


def _precedents(text: str, limit: int) -> list[dict]:
    # Only letters/digits reach the full-text parser (it rejects punctuation such as "(");
    # lowercase so user words are never read as AND/OR/NOT operators.
    words = re.findall(r"[a-z0-9]+", text.lower())
    if not words:
        return q(
            """MATCH (p:Precedent) RETURN p.id AS id, p.summary AS summary, p.outcome AS outcome,
                    0.0 AS score ORDER BY p.id LIMIT $l""",
            l=limit,
        )
    return q(
        """MATCH (p:Precedent)
                SEARCH p IN (FULLTEXT INDEX precedent_summary FOR $text LIMIT $l) SCORE AS score
                RETURN p.id AS id, p.summary AS summary, p.outcome AS outcome, score
                ORDER BY score DESC, id""",
        text=" ".join(words),
        l=limit,
    )


@app.get("/precedents")
async def precedents(q: str = "", limit: int = 5):
    return await db(_precedents, q, max(1, min(limit, 50)))


# ---------------------------------------------------------------- runs + attempts


class RunIn(BaseModel):
    wf: str
    claimId: str
    mode: Literal["durable", "naive"] = "durable"


def _create_run(b: RunIn) -> dict:
    need_claim(b.claimId)
    existed = bool(q("MATCH (r:Run {wf: $wf}) RETURN r.wf AS wf", wf=b.wf))
    run = q(
        """MERGE (r:Run {wf: $wf})
               ON CREATE SET r.claimId = $claimId, r.mode = $mode, r.startedAt = $now
               SET r.claimId = coalesce(r.claimId, $claimId), r.mode = coalesce(r.mode, $mode)
               RETURN r {.*} AS r""",
        wf=b.wf,
        claimId=b.claimId,
        mode=b.mode,
        now=now_ms(),
    )[0]["r"]
    return {**run, "created": not existed}


@app.post("/runs")
async def create_run(b: RunIn):
    run = await db(_create_run, b)
    publish("run", run)
    return run


@app.get("/runs")
async def list_runs(claimId: str | None = None):
    return await db(
        lambda: [
            r["r"]
            for r in q(
                "MATCH (r:Run) WHERE $c IS NULL OR r.claimId = $c RETURN r {.*} AS r ORDER BY r.startedAt DESC",
                c=claimId,
            )
        ]
    )


class AttemptStart(BaseModel):
    wf: str
    step: str
    pid: int | None = None
    mode: str | None = None


def _start_attempt(b: AttemptStart) -> dict:
    n = q("MATCH (a:StepAttempt {wf: $wf, step: $step}) RETURN count(a) AS n", wf=b.wf, step=b.step)[0]["n"] + 1
    return q(
        """MERGE (r:Run {wf: $wf}) ON CREATE SET r.mode = $mode, r.startedAt = $now
                CREATE (a:StepAttempt {id: $id, wf: $wf, step: $step, attempt: $n, pid: $pid, mode: $mode,
                                       startedAt: $now, status: 'running', ledgerHit: false})
                CREATE (a)-[:OF_RUN]->(r)
                RETURN a {.*} AS a""",
        id=f"{b.wf}:{b.step}:{n}",
        wf=b.wf,
        step=b.step,
        n=n,
        pid=b.pid,
        mode=b.mode,
        now=now_ms(),
    )[0]["a"]


@app.post("/attempts/start")
async def start_attempt(b: AttemptStart):
    a = await db(_start_attempt, b)
    publish("attempt_start", a)
    return {"attemptId": a["id"], "attempt": a["attempt"]}


class AttemptEnd(BaseModel):
    status: str = "ok"
    tokensIn: int = 0
    tokensOut: int = 0
    ledgerHit: bool = False
    note: str | None = None


def _end_attempt(attempt_id: str, b: AttemptEnd) -> dict:
    rows = q(
        """MATCH (a:StepAttempt {id: $id})
                SET a.status = $status, a.tokensIn = $tin, a.tokensOut = $tout, a.ledgerHit = $hit,
                    a.note = $note, a.endedAt = $now
                RETURN a {.*} AS a""",
        id=attempt_id,
        status=b.status,
        tin=b.tokensIn,
        tout=b.tokensOut,
        hit=b.ledgerHit,
        note=b.note,
        now=now_ms(),
    )
    if not rows:
        raise NotFound(f"attempt {attempt_id} not found")
    return rows[0]["a"]


@app.post("/attempts/{attempt_id}/end")
async def end_attempt(attempt_id: str, b: AttemptEnd):
    a = await db(_end_attempt, attempt_id, b)
    publish("attempt_end", a)
    return {"ok": True, "attempt": a}


# ---------------------------------------------------------------- step ledger


class LedgerClaim(BaseModel):
    key: str
    owner: str | None = None


def _ledger_claim(b: LedgerClaim) -> dict:
    rows = q("MATCH (l:LedgerEntry {key: $key}) RETURN l {.*} AS l", key=b.key)
    if rows:
        e = rows[0]["l"]
        if e["status"] == "done":
            return {"status": "done", "resultJson": e.get("resultJson"), "owner": e.get("owner"), "key": b.key}
        return {"status": "in_progress", "owner": e.get("owner"), "key": b.key}
    q(
        """MERGE (l:LedgerEntry {key: $key})
         ON CREATE SET l.status = 'in_progress', l.owner = $owner, l.createdAt = $now""",
        key=b.key,
        owner=b.owner,
        now=now_ms(),
    )
    return {"status": "acquired", "owner": b.owner, "key": b.key}


@app.post("/ledger/claim")
async def ledger_claim(b: LedgerClaim):
    r = await db(_ledger_claim, b)
    publish("ledger", r)
    return r


class LedgerComplete(BaseModel):
    key: str
    resultJson: Any = None


def _ledger_complete(b: LedgerComplete) -> dict:
    # First completion wins: a late duplicate finisher must not overwrite the recorded result.
    rows = q(
        """MERGE (l:LedgerEntry {key: $key})
                ON CREATE SET l.createdAt = $now, l.status = 'in_progress'
                WITH l, l.status = 'done' AS already
                SET l.resultJson = CASE WHEN already THEN l.resultJson ELSE $result END,
                    l.completedAt = CASE WHEN already THEN l.completedAt ELSE $now END,
                    l.status = 'done'
                RETURN l {.*} AS l, already""",
        key=b.key,
        result=as_json_text(b.resultJson),
        now=now_ms(),
    )
    return {**rows[0]["l"], "alreadyDone": rows[0]["already"]}


@app.post("/ledger/complete")
async def ledger_complete(b: LedgerComplete):
    e = await db(_ledger_complete, b)
    publish("ledger", e)
    return {"ok": True, "alreadyDone": e["alreadyDone"]}


def _ledger_get(key: str) -> dict:
    rows = q("MATCH (l:LedgerEntry {key: $key}) RETURN l {.*} AS l", key=key)
    if not rows:
        raise NotFound(f"ledger entry {key} not found")
    return rows[0]["l"]


@app.get("/ledger/{key:path}")
async def ledger_get(key: str):
    return await db(_ledger_get, key)


# ---------------------------------------------------------------- evidence, decisions, payouts


def short_hash(*parts: str) -> str:
    return hashlib.sha256("\x1f".join(parts).encode()).hexdigest()[:16]


class EvidenceIn(BaseModel):
    claimId: str
    kind: str
    text: str
    source: str | None = None
    wf: str | None = None
    step: str | None = None


def _evidence(b: EvidenceIn) -> dict:
    need_claim(b.claimId)
    eid = "ev-" + short_hash(b.claimId, b.kind, b.text)
    existed = bool(q("MATCH (e:Evidence {id: $id}) RETURN e.id AS id", id=eid))
    e = q(
        """MATCH (c:Claim {id: $claimId})
             MERGE (e:Evidence {id: $id})
             ON CREATE SET e.claimId = $claimId, e.kind = $kind, e.text = $text, e.source = $source,
                           e.wf = $wf, e.step = $step, e.createdAt = $now
             MERGE (e)-[:ABOUT]->(c)
             RETURN e {.*} AS e""",
        id=eid,
        now=now_ms(),
        **b.model_dump(),
    )[0]["e"]
    return {**e, "created": not existed}


@app.post("/evidence")
async def add_evidence(b: EvidenceIn):
    e = await db(_evidence, b)
    publish("evidence", e)
    return {"id": e["id"], "created": e["created"]}


class DecisionIn(BaseModel):
    claimId: str
    wf: str
    outcome: str
    rationale: str
    evidenceIds: list[str] = []


def _decision(b: DecisionIn) -> dict:
    need_claim(b.claimId)
    # Same claim/wf/outcome/rationale -> same id, so a retried write is a no-op; a different
    # decision for the same claim supersedes the latest earlier one.
    did = "dec-" + short_hash(b.claimId, b.wf, b.outcome, b.rationale)
    existed = bool(q("MATCH (d:Decision {id: $id}) RETURN d.id AS id", id=did))
    q(
        """MATCH (c:Claim {id: $claimId})
         MERGE (d:Decision {id: $id})
         ON CREATE SET d.claimId = $claimId, d.wf = $wf, d.outcome = $outcome, d.rationale = $rationale,
                       d.createdAt = $now
         MERGE (d)-[:ABOUT]->(c)""",
        id=did,
        claimId=b.claimId,
        wf=b.wf,
        outcome=b.outcome,
        rationale=b.rationale,
        now=now_ms(),
    )
    based = q(
        """MATCH (d:Decision {id: $id}) UNWIND $eids AS eid MATCH (e:Evidence {id: eid})
                 MERGE (d)-[:BASED_ON]->(e) RETURN e.id AS id""",
        id=did,
        eids=b.evidenceIds,
    )
    superseded = []
    if not existed:
        superseded = q(
            """MATCH (d:Decision {id: $id}), (old:Decision {claimId: $claimId})
                          WHERE old.id <> d.id AND NOT EXISTS { (old)<-[:SUPERSEDES]-(:Decision) }
                          MERGE (d)-[:SUPERSEDES]->(old) RETURN old.id AS id""",
            id=did,
            claimId=b.claimId,
        )
        q("MATCH (c:Claim {id: $claimId}) SET c.status = $outcome", claimId=b.claimId, outcome=b.outcome)
    d = q("MATCH (d:Decision {id: $id}) RETURN d {.*} AS d", id=did)[0]["d"]
    return {
        **d,
        "created": not existed,
        "evidenceIds": [r["id"] for r in based],
        "supersedes": [r["id"] for r in superseded],
    }


@app.post("/decisions")
async def add_decision(b: DecisionIn):
    d = await db(_decision, b)
    publish("decision", d)
    return {"id": d["id"], "created": d["created"], "supersedes": d["supersedes"]}


class PayoutIn(BaseModel):
    claimId: str
    amount: float
    approvedBy: str | None = None
    wf: str | None = None


def _payout(b: PayoutIn) -> dict:
    need_claim(b.claimId)
    p = q(
        """MERGE (p:Payout {claimId: $claimId})
             ON CREATE SET p.amount = $amount, p.approvedBy = $approvedBy, p.wf = $wf, p.createdAt = $now,
                           p.duplicateAttempts = 0, p.created = true
             ON MATCH SET p.duplicateAttempts = p.duplicateAttempts + 1, p.created = false,
                          p.lastDuplicateAt = $now, p.lastDuplicateWf = $wf
             RETURN p {.*} AS p""",
        now=now_ms(),
        **b.model_dump(),
    )[0]["p"]
    if p["created"]:
        q("MATCH (c:Claim {id: $id}) SET c.status = 'paid'", id=b.claimId)
    return p


@app.post("/payouts")
async def add_payout(b: PayoutIn):
    p = await db(_payout, b)
    publish("payout", p)
    return {"created": p["created"], "duplicateAttempts": p["duplicateAttempts"], "payout": p}


# ---------------------------------------------------------------- timeline


def _timeline(wf: str) -> dict:
    runs = q("MATCH (r:Run {wf: $wf}) RETURN r {.*} AS r", wf=wf)
    attempts = [
        r["a"] for r in q("MATCH (a:StepAttempt {wf: $wf}) RETURN a {.*} AS a ORDER BY a.startedAt, a.attempt", wf=wf)
    ]
    if not runs and not attempts:
        raise NotFound(f"run {wf} not found")
    run = runs[0]["r"] if runs else None
    # Keys are "<wf>:<step>". A sweep's children are "<wf>:<claim>", so their keys "<wf>:<claim>:<step>" share
    # the prefix: keep only this run's own steps (no further ":" after the prefix).
    ledger = [
        r["l"]
        for r in q(
            "MATCH (l:LedgerEntry) WHERE l.key STARTS WITH $p RETURN l {.*} AS l ORDER BY l.createdAt", p=wf + ":"
        )
        if ":" not in r["l"]["key"][len(wf) + 1 :]
    ]
    decisions = [
        {**r["d"], "evidenceIds": r["ev"], "supersedes": r["sup"]}
        for r in q(
            """MATCH (d:Decision {wf: $wf})
           OPTIONAL MATCH (d)-[:BASED_ON]->(e:Evidence)
           OPTIONAL MATCH (d)-[:SUPERSEDES]->(o:Decision)
           WITH d, collect(DISTINCT e.id) AS ev, collect(DISTINCT o.id) AS sup
           RETURN d {.*} AS d, ev, sup ORDER BY d.createdAt""",
            wf=wf,
        )
    ]
    evidence = [r["e"] for r in q("MATCH (e:Evidence {wf: $wf}) RETURN e {.*} AS e ORDER BY e.createdAt", wf=wf)]
    claim_id = run.get("claimId") if run else None
    payout = q("MATCH (p:Payout {claimId: $c}) RETURN p {.*} AS p", c=claim_id) if claim_id else []
    since = run.get("startedAt", 0) if run else 0
    chaos = [
        r["x"]
        for r in q(
            "MATCH (x:Chaos) WHERE x.wf = $wf OR (x.wf IS NULL AND x.ts >= $since) RETURN x {.*} AS x ORDER BY x.ts",
            wf=wf,
            since=since,
        )
    ]
    return {
        "run": run,
        "attempts": attempts,
        "ledger": ledger,
        "decisions": decisions,
        "payout": payout[0]["p"] if payout else None,
        "evidence": evidence,
        "chaos": chaos,
    }


@app.get("/runs/{wf}/timeline")
async def timeline(wf: str):
    return await db(_timeline, wf)


# ---------------------------------------------------------------- ring sweeps
# A sweep is a parent Run {kind: 'sweep'} plus one child Run {sweep: <parent wf>} per ring member
# (child wf = "<parent wf>:<claimId>", the Diagrid child-workflow instance id). One Referral per ring.


class SweepIn(BaseModel):
    wf: str
    claimId: str
    members: list[str] = []
    ringKey: str | None = None
    score: float | None = None
    totalAmount: float | None = None


def _upsert_sweep(b: SweepIn) -> dict:
    need_claim(b.claimId)
    now = now_ms()
    q(
        """MERGE (r:Run {wf: $wf}) ON CREATE SET r.claimId = $claimId, r.mode = 'durable', r.startedAt = $now
         SET r.kind = 'sweep', r.claimId = coalesce(r.claimId, $claimId)""",
        wf=b.wf,
        claimId=b.claimId,
        now=now,
    )
    if b.members:
        q(
            "MATCH (r:Run {wf: $wf}) SET r.members = $members, r.ringKey = $ringKey, r.score = $score, r.totalAmount = $total",
            wf=b.wf,
            members=b.members,
            ringKey=b.ringKey,
            score=b.score,
            total=b.totalAmount,
        )
        q(
            """UNWIND $rows AS x MERGE (r:Run {wf: x.wf}) ON CREATE SET r.mode = 'durable', r.startedAt = $now
             SET r.claimId = x.claimId, r.sweep = $parent""",
            rows=[{"wf": f"{b.wf}:{m}", "claimId": m} for m in b.members],
            parent=b.wf,
            now=now,
        )
    return q("MATCH (r:Run {wf: $wf}) RETURN r {.*} AS r", wf=b.wf)[0]["r"]


@app.post("/sweeps")
async def upsert_sweep(b: SweepIn):
    run = await db(_upsert_sweep, b)
    publish("sweep", run)
    return run


def _sweep(wf: str) -> dict:
    rows = q("MATCH (r:Run {wf: $wf}) WHERE r.kind = 'sweep' RETURN r {.*} AS r", wf=wf)
    if not rows:
        raise NotFound(f"sweep {wf} not found")
    parent = rows[0]["r"]
    kids = {r["r"]["claimId"]: r["r"] for r in q("MATCH (r:Run {sweep: $wf}) RETURN r {.*} AS r", wf=wf)}
    wfs = [wf, *(k["wf"] for k in kids.values())]
    attempts: dict[str, list] = {}
    for r in q("MATCH (a:StepAttempt) WHERE a.wf IN $wfs RETURN a {.*} AS a ORDER BY a.startedAt, a.attempt", wfs=wfs):
        attempts.setdefault(r["a"]["wf"], []).append(r["a"])
    outcome = {
        r["wf"]: r["outcome"]
        for r in q(  # ascending, so the latest decision per wf wins
            "MATCH (d:Decision) WHERE d.wf IN $wfs RETURN d.wf AS wf, d.outcome AS outcome ORDER BY d.createdAt",
            wfs=wfs,
        )
    }

    def summary(r: dict) -> dict:
        att = attempts.get(r["wf"], [])
        return {
            "wf": r["wf"],
            "claimId": r.get("claimId"),
            "status": "done" if r.get("recommendation") else "running" if att else "pending",
            "currentStep": att[-1]["step"] if att else None,
            "recommendation": r.get("recommendation"),
            "confidence": r.get("confidence"),
            "rationale": r.get("rationale"),
            "attempts": len(att),
            "ledgerHits": sum(bool(a.get("ledgerHit")) for a in att),
            "outcome": outcome.get(r["wf"]),
        }

    referral = (
        q("MATCH (x:Referral {ringKey: $k}) RETURN x {.*} AS x", k=parent["ringKey"]) if parent.get("ringKey") else []
    )
    chaos = [r["x"] for r in q("MATCH (x:Chaos) WHERE x.wf IN $wfs RETURN x {.*} AS x ORDER BY x.ts", wfs=wfs)]
    p_att = attempts.get(wf, [])
    return {
        "parent": {**parent, "currentStep": p_att[-1]["step"] if p_att else None, "attempts": len(p_att)},
        "children": [summary(kids[m]) for m in (parent.get("members") or sorted(kids)) if m in kids],
        "referral": referral[0]["x"] if referral else None,
        "chaos": chaos,
    }


@app.get("/sweeps/{wf}")
async def get_sweep(wf: str):
    return await db(_sweep, wf)


@app.get("/sweeps")
async def list_sweeps():
    return await db(
        lambda: [r["r"] for r in q("MATCH (r:Run) WHERE r.kind = 'sweep' RETURN r {.*} AS r ORDER BY r.startedAt DESC")]
    )


class RecommendationIn(BaseModel):
    recommendation: str | None = None
    confidence: float | None = None
    rationale: str = ""


def _recommend(wf: str, b: RecommendationIn) -> dict:
    rows = q(
        """MATCH (r:Run {wf: $wf}) SET r.recommendation = $rec, r.confidence = $conf, r.rationale = $rat,
                                            r.recommendedAt = coalesce(r.recommendedAt, $now)
                RETURN r {.*} AS r""",
        wf=wf,
        rec=b.recommendation,
        conf=b.confidence,
        rat=b.rationale,
        now=now_ms(),
    )
    if not rows:
        raise NotFound(f"run {wf} not found")
    return rows[0]["r"]


@app.post("/runs/{wf}/recommendation")
async def recommend(wf: str, b: RecommendationIn):
    run = await db(_recommend, wf, b)
    publish("recommendation", run)
    return run


class ReferralIn(BaseModel):
    ringKey: str
    wf: str
    claimId: str
    members: list[str]
    referredClaims: list[str] = []
    score: float | None = None
    totalAmount: float | None = None
    summary: str = ""


def _referral(b: ReferralIn) -> dict:
    need_claim(b.claimId)
    # Same pattern as payouts: MERGE on the ring key; a repeated referral only bumps duplicateAttempts.
    x = q(
        """MERGE (x:Referral {ringKey: $ringKey})
             ON CREATE SET x.wf = $wf, x.claimId = $claimId, x.members = $members, x.referredClaims = $referredClaims,
                           x.score = $score, x.totalAmount = $totalAmount, x.summary = $summary, x.status = 'open',
                           x.createdAt = $now, x.duplicateAttempts = 0, x.created = true
             ON MATCH SET x.duplicateAttempts = x.duplicateAttempts + 1, x.created = false,
                          x.lastDuplicateAt = $now, x.lastDuplicateWf = $wf
             RETURN x {.*} AS x""",
        now=now_ms(),
        **b.model_dump(),
    )[0]["x"]
    if x["created"]:
        q(
            """MATCH (x:Referral {ringKey: $k}), (c:Claim) WHERE c.id IN $members
             MERGE (x)-[:REFERS]->(c)""",
            k=b.ringKey,
            members=b.members,
        )
    return x


@app.post("/referrals")
async def add_referral(b: ReferralIn):
    x = await db(_referral, b)
    publish("referral", x)
    return {"created": x["created"], "duplicateAttempts": x["duplicateAttempts"], "referral": x}


class ReferralStatusIn(BaseModel):
    ringKey: str
    status: str  # confirmed | dismissed | escalated
    approver: str | None = None


def _referral_status(b: ReferralStatusIn) -> dict:
    rows = q(
        """MATCH (x:Referral {ringKey: $k})
                SET x.status = $s, x.decidedBy = $a, x.decidedAt = coalesce(x.decidedAt, $now)
                RETURN x {.*} AS x""",
        k=b.ringKey,
        s=b.status,
        a=b.approver,
        now=now_ms(),
    )
    if not rows:
        raise NotFound(f"referral {b.ringKey} not found")
    return rows[0]["x"]


@app.post("/referrals/status")
async def referral_status(b: ReferralStatusIn):
    x = await db(_referral_status, b)
    publish("referral", x)
    return x


@app.get("/referrals")
async def list_referrals():
    return await db(lambda: [r["x"] for r in q("MATCH (x:Referral) RETURN x {.*} AS x ORDER BY x.createdAt DESC")])


# ---------------------------------------------------------------- Nasiko witness
# Nasiko's own per-turn record of a run (tokens, cost, LLM calls), independent of our attempt records.
# It is the only place the tokens of a turn whose caller was killed are recorded.

_AGENTS_DIR = os.environ.get("IRONCLAD_AGENTS_DIR", str(Path(__file__).resolve().parent.parent / "agents"))
_TURN_TITLE = re.compile(r"^\[(?P<role>[a-z_]+)\].*?idemKey=(?P<key>\S+)", re.S)
_ROLE_STEP = {"intake": "intake", "investigator": "investigate", "communicator": "notify"}
_nasiko_cache: dict[str, tuple[float, dict]] = {}


def _nasiko_turns(wf: str) -> dict:
    import sys
    from datetime import datetime

    if _AGENTS_DIR not in sys.path:
        sys.path.insert(0, _AGENTS_DIR)
    import client  # agents/client.py: logs in to the local Nasiko stack with its own .env credentials

    sid = client.session_id_for(wf)
    out = {"wf": wf, "sessionId": sid, "sessionUrl": f"http://localhost:8080/sessions/{sid}", "available": True}
    try:
        data = client.nasiko_request("GET", f"/api/observability/session/{sid}/turns").json()
    except Exception as e:  # Nasiko down or session not created yet: the UI shows the witness as unavailable
        return {
            **out,
            "available": False,
            "error": str(e)[:200],
            "turns": [],
            "byStep": {},
            "totals": {"turns": 0, "tokens": 0, "costUsd": 0.0},
        }
    raw = data if isinstance(data, list) else (data.get("turns") or data.get("items") or data.get("data") or [])
    turns = []
    for t in raw:
        m = _TURN_TITLE.match(t.get("title") or "")
        role = m.group("role") if m else "unknown"
        key = m.group("key") if m else "None"
        step = key.split(":")[-1] if ":" in key else _ROLE_STEP.get(role, role)
        start = t.get("turn_start")
        turns.append(
            {
                "role": role,
                "step": step,
                "tokens": int(t.get("tokens") or 0),
                "costUsd": float(t.get("cost_usd") or 0),
                "calls": int(t.get("calls") or 0),
                "turnStart": int(datetime.fromisoformat(start.replace("Z", "+00:00")).timestamp() * 1000)
                if start
                else None,
                "flowId": t.get("flow_id"),
            }
        )
    turns.sort(key=lambda x: x["turnStart"] or 0)
    by_step: dict[str, dict] = {}
    for x in turns:
        s = by_step.setdefault(x["step"], {"turns": 0, "tokens": 0, "costUsd": 0.0})
        s["turns"] += 1
        s["tokens"] += x["tokens"]
        s["costUsd"] = round(s["costUsd"] + x["costUsd"], 6)
    return {
        **out,
        "turns": turns,
        "byStep": by_step,
        "totals": {
            "turns": len(turns),
            "tokens": sum(x["tokens"] for x in turns),
            "costUsd": round(sum(x["costUsd"] for x in turns), 6),
        },
    }


def _nasiko_agents() -> dict:
    import sys

    if _AGENTS_DIR not in sys.path:
        sys.path.insert(0, _AGENTS_DIR)
    import client

    try:
        r = client.nasiko_request("GET", "/api/agents", timeout=10)
        r.raise_for_status()
        rows = r.json()
    except Exception as e:  # Nasiko down: preflight shows it as unavailable
        return {"available": False, "error": str(e)[:200], "agents": []}
    rows = rows.get("data", rows) if isinstance(rows, dict) else rows
    return {
        "available": True,
        "agents": [
            {
                "role": a["name"].removeprefix("ironclad-"),
                "id": a.get("id"),
                "status": a.get("status") or a.get("state"),
            }
            for a in rows
            if isinstance(a, dict) and str(a.get("name", "")).startswith("ironclad-")
        ],
    }


@app.get("/health/nasiko")
async def nasiko_health():
    return await asyncio.to_thread(_nasiko_agents)


@app.get("/runs/{wf}/nasiko")
async def nasiko_witness(wf: str):
    hit = _nasiko_cache.get(wf)
    if hit and time.time() - hit[0] < 2:
        return hit[1]
    res = await asyncio.to_thread(_nasiko_turns, wf)  # off the Relate thread: never blocks graph writes
    _nasiko_cache[wf] = (time.time(), res)
    return res


# ---------------------------------------------------------------- worker heartbeat


class Heartbeat(BaseModel):
    id: str
    pid: int | None = None


@app.post("/worker/heartbeat")
async def heartbeat(b: Heartbeat):
    _worker.update(id=b.id, pid=b.pid, lastBeat=now_ms())
    publish_worker_if_changed()  # flip to alive (or new pid) is broadcast immediately, not on the next tick
    await db(
        lambda: q(
            "MERGE (w:Worker {id: $id}) SET w.pid = $pid, w.lastBeat = $t", id=b.id, pid=b.pid, t=_worker["lastBeat"]
        )
    )
    return {"ok": True}


@app.get("/worker/status")
async def get_worker_status():
    return worker_status()


# ---------------------------------------------------------------- SSE + chaos


class ChaosIn(BaseModel):
    model_config = ConfigDict(extra="allow")  # the orchestrator posts this right before dying: never 422 it
    kind: str = "kill"
    detail: Any = None
    wf: str | None = None


@app.post("/events/chaos")
async def chaos(b: ChaosIn):
    data = b.model_dump()
    ts = now_ms()
    await db(
        lambda: q(
            """CREATE (x:Chaos {id: $id, kind: $kind, detail: $detail, wf: $wf, ts: $ts})""",
            id=f"chaos-{ts}-{short_hash(json.dumps(data, default=str))[:6]}",
            kind=b.kind,
            detail=as_json_text(b.detail),
            wf=b.wf,
            ts=ts,
        )
    )
    publish("chaos", data)
    return {"ok": True}


@app.get("/events")
async def events():
    sub: asyncio.Queue = asyncio.Queue(maxsize=1000)
    _subs.add(sub)

    async def stream():
        try:
            # Current worker state first, so a freshly connected UI never has to guess.
            yield {"event": "worker", "data": json.dumps({"type": "worker", "data": worker_status(), "ts": now_ms()})}
            while True:
                msg = await sub.get()
                yield {"event": msg["type"], "data": json.dumps(msg, default=str)}
        finally:
            _subs.discard(sub)

    return EventSourceResponse(stream(), ping=10)
