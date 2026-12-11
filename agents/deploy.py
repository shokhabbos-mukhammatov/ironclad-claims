"""(Re)deploy the Ironclad agents and their MCP tool server into Nasiko via its REST API.

    uv run python deploy.py                 # MCP server (if absent) + all three roles + access policy
    uv run python deploy.py investigator    # one role (+ its access policy)
    uv run python deploy.py mcp             # rebuild the MCP server (new connector id: redeploy the roles after)
    uv run python deploy.py policy          # re-apply the per-agent MCP access policy only

Agents: zips AgentCard.json + Dockerfile + src/, uploads it once per role as agent `ironclad-<role>`
(POST /api/agents/upload, parking_policy=resident so it is never parked mid-demo), waits until
each agent answers its A2A card through Nasiko, and writes deployed_agents.json {role: uuid}.

MCP server: zips mcp_relate/ (+ src/relate_tools.py) and uploads it as connector `ironclad-relate`
(POST /api/mcp/connectors/upload); Nasiko builds and runs it and serves its tools through the MCP
gateway. Access is default-off per agent, so the policy below is what lets each agent call it.
"""

import io
import json
import sys
import time
import zipfile

import client

GRAPH_URL_IN_DOCKER = "http://host.docker.internal:7400"
MCP_NAME = "ironclad-relate"
RELATE_TOOLS = ("get_claim", "detect_fraud_ring", "claim_graph", "search_precedents")
# Least privilege: only the investigator crew may run ring detection, graph walks and precedent search.
# The communicator in particular must never see ring data (its letters may not mention rings).
POLICY = {
    "intake": {"get_claim"},
    "investigator": set(RELATE_TOOLS),
    "communicator": {"get_claim"},
}


def _zip(files: dict) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for arc, path in files.items():
            z.write(path, arc)
    return buf.getvalue()


def build_zip() -> bytes:
    files = {name: client.HERE / name for name in ("AgentCard.json", "Dockerfile")}
    files.update({f"src/{p.name}": p for p in sorted((client.HERE / "src").glob("*.py"))})
    return _zip(files)


def _ok(r, what: str):
    if r.status_code >= 300:
        raise RuntimeError(f"{what}: HTTP {r.status_code}: {r.text[:500]}")
    return r.json()


# ---------------------------------------------------------------- MCP server


def find_connector() -> dict | None:
    data = _ok(client.nasiko_request("GET", "/api/mcp/connectors", timeout=30), "list connectors")["data"]
    rows = data.get("created_by_you", []) if isinstance(data, dict) else data
    return next((c for c in rows if c.get("name") == MCP_NAME), None)


def mcp_status(cid: str) -> dict:
    return _ok(client.nasiko_request("GET", f"/api/mcp/connectors/{cid}/build-status", timeout=30), "build status")[
        "data"
    ]


def deploy_mcp(rebuild: bool = False, timeout_s: float = 900) -> str:
    """The running `ironclad-relate` connector's id; uploads (or rebuilds) it when needed."""
    row = find_connector()
    if row and not rebuild and mcp_status(row["connector_id"]).get("build_status") == "running":
        print(f"MCP server {MCP_NAME}: running, connector_id={row['connector_id']}")
        return row["connector_id"]
    if row:  # names are unique per owner, so a rebuild replaces the connector (and its id)
        _ok(
            client.nasiko_request("DELETE", f"/api/mcp/connectors/{row['connector_id']}", timeout=60),
            "delete connector",
        )
    source = _zip(
        {
            "Dockerfile": client.HERE / "mcp_relate" / "Dockerfile",
            "server.py": client.HERE / "mcp_relate" / "server.py",
            "relate_tools.py": client.HERE / "src" / "relate_tools.py",
        }
    )
    now = int(time.time())
    data = _ok(
        client.nasiko_request(
            "POST",
            "/api/mcp/connectors/upload",
            timeout=120,
            files={"source": (f"{MCP_NAME}.zip", source, "application/zip")},
            data={
                "name": MCP_NAME,
                "version_tag": f"1.{now // 86400 % 100000}.{now % 86400}",
                "env": json.dumps({"IRONCLAD_GRAPH_URL": GRAPH_URL_IN_DOCKER}),
            },
        ),
        "upload MCP server",
    )["data"]
    cid = data["connector_id"]
    print(f"uploaded MCP server {MCP_NAME}: connector_id={cid} build_id={data['build_id']}")
    t0, last = time.time(), None
    while time.time() - t0 < timeout_s:
        st = mcp_status(cid)
        if st.get("build_status") != last:
            print(f"  {MCP_NAME}: {st.get('build_status')} {st.get('error_msg') or ''}")
            last = st.get("build_status")
        if last == "running":
            return cid
        if last == "failed":
            raise RuntimeError(f"MCP server build failed: GET /api/mcp/connectors/{cid}/build-logs")
        time.sleep(5)
    raise TimeoutError(f"{MCP_NAME}: not running after {timeout_s}s")


def apply_policy(ids: dict, cid: str) -> None:
    """Per-agent MCP access in Nasiko: enable the connector for each role's agent, then allow that
    role's tools and block the rest (block > ask > allow, so explicit allows are safe beside blocks)."""
    for role, aid in ids.items():
        _ok(
            client.nasiko_request("PUT", f"/api/mcp/agents/{aid}/connectors/{cid}", json={"enabled": True}, timeout=30),
            f"enable {MCP_NAME} for {role}",
        )
        rules = [
            {"connector_id": cid, "tool_pattern": t, "stance": "allow" if t in POLICY[role] else "block"}
            for t in RELATE_TOOLS
        ]
        _ok(
            client.nasiko_request("PUT", f"/api/mcp/agents/{aid}/tools", json={"rules": rules}, timeout=30),
            f"tool rules for {role}",
        )
        print(f"  policy {role}: allow {sorted(POLICY[role])}, block {sorted(set(RELATE_TOOLS) - POLICY[role])}")


# ---------------------------------------------------------------- agents


def upload(role: str, source: bytes, version: str, connector_id: str) -> dict:
    env = {
        "IRONCLAD_ROLE": role,
        "IRONCLAD_GRAPH_URL": GRAPH_URL_IN_DOCKER,
        "IRONCLAD_MCP_CONNECTOR_ID": connector_id,  # tools go through Nasiko's MCP gateway to this connector
        "OTEL_SERVICE_NAME": f"ironclad-{role}",
    }
    r = client.nasiko_request(
        "POST",
        "/api/agents/upload",
        timeout=120,
        files={"source": (f"ironclad-{role}.zip", source, "application/zip")},
        data={
            "name": f"ironclad-{role}",
            "version_tag": version,
            "inbound_format": "anthropic",
            "parking_policy": "resident",
            "env": json.dumps(env),
        },
    )
    return _ok(r, f"upload {role}")["data"]


def wait_ready(role: str, aid: str, version: str, timeout_s: float = 900) -> None:
    """Ready = the agent row shows the new version running AND its card answers through Nasiko
    (a redeploy keeps the old container answering until the new one replaces it)."""
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout_s:
        row = next(
            (a for a in client.nasiko_request("GET", "/api/agents", timeout=30).json() if a.get("id") == aid), {}
        )
        status = row.get("status")
        if status == "running" and row.get("version") == version:
            r = client.nasiko_request("GET", f"/api/agents/{aid}/.well-known/agent-card.json", timeout=30)
            if r.status_code == 200 and r.json().get("name") == f"ironclad-{role}":
                print(f"  {role}: ready after {time.time() - t0:.0f}s (version {version})")
                return
        if (status, row.get("version")) != last:
            print(f"  {role}: status={status} version={row.get('version')}")
            last = (status, row.get("version"))
        if status == "failed":
            raise RuntimeError(f"{role}: deploy failed; see GET /api/upload-status for the build log tail")
        time.sleep(5)
    raise TimeoutError(f"{role}: not ready after {timeout_s}s")


def main(args: list[str]) -> None:
    ids = json.loads(client.AGENTS_FILE.read_text()) if client.AGENTS_FILE.exists() else {}
    if args == ["policy"]:
        apply_policy(ids, find_connector()["connector_id"])
        return
    if args == ["mcp"]:
        deploy_mcp(rebuild=True)
        print("MCP server rebuilt with a new connector id: run `deploy.py` to redeploy the roles against it")
        return
    roles = args or list(client.ROLES)
    cid = deploy_mcp()
    source = build_zip()
    now = int(time.time())
    version = f"1.{now // 86400 % 100000}.{now % 86400}"  # unique per second, plain x.y.z
    for role in roles:
        data = upload(role, source, version, cid)
        ids[role] = data["agent_id"]
        print(f"uploaded {role}: agent_id={data['agent_id']} build_id={data['build_id']} version={version}")
    client.AGENTS_FILE.write_text(json.dumps(ids, indent=2))
    for role in roles:
        wait_ready(role, ids[role], version)
    apply_policy({r: ids[r] for r in roles}, cid)
    print(json.dumps(ids, indent=2))


if __name__ == "__main__":
    main(sys.argv[1:])
