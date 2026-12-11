"""(Re)deploy the Ironclad agents into Nasiko via its REST API (server-side build).

    uv run python deploy.py                 # all three roles
    uv run python deploy.py investigator    # one role

Zips AgentCard.json + Dockerfile + src/, uploads it once per role as agent `ironclad-<role>`
(POST /api/agents/upload, parking_policy=resident so it is never parked mid-demo), waits until
each agent answers its A2A card through Nasiko, and writes deployed_agents.json {role: uuid}.
"""

import io
import json
import sys
import time
import zipfile

import client

GRAPH_URL_IN_DOCKER = "http://host.docker.internal:7400"


def build_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name in ("AgentCard.json", "Dockerfile"):
            z.write(client.HERE / name, name)
        for p in sorted((client.HERE / "src").glob("*.py")):
            z.write(p, f"src/{p.name}")
    return buf.getvalue()


def upload(role: str, source: bytes, version: str) -> dict:
    env = {
        "IRONCLAD_ROLE": role,
        "IRONCLAD_GRAPH_URL": GRAPH_URL_IN_DOCKER,
        "OTEL_SERVICE_NAME": f"ironclad-{role}",
    }
    r = client.nasiko_request(
        "POST", "/api/agents/upload", timeout=120,
        files={"source": (f"ironclad-{role}.zip", source, "application/zip")},
        data={"name": f"ironclad-{role}", "version_tag": version, "inbound_format": "anthropic",
              "parking_policy": "resident", "env": json.dumps(env)},
    )
    if r.status_code >= 300:
        raise RuntimeError(f"upload {role}: HTTP {r.status_code}: {r.text[:500]}")
    return r.json()["data"]


def wait_ready(role: str, aid: str, version: str, timeout_s: float = 900) -> None:
    """Ready = the agent row shows the new version running AND its card answers through Nasiko
    (a redeploy keeps the old container answering until the new one replaces it)."""
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout_s:
        row = next((a for a in client.nasiko_request("GET", "/api/agents", timeout=30).json() if a.get("id") == aid), {})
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


def main(roles: list[str]) -> None:
    source = build_zip()
    now = int(time.time())
    version = f"1.{now // 86400 % 100000}.{now % 86400}"  # unique per second, plain x.y.z
    ids = json.loads(client.AGENTS_FILE.read_text()) if client.AGENTS_FILE.exists() else {}
    for role in roles:
        data = upload(role, source, version)
        ids[role] = data["agent_id"]
        print(f"uploaded {role}: agent_id={data['agent_id']} build_id={data['build_id']} version={version}")
    client.AGENTS_FILE.write_text(json.dumps(ids, indent=2))
    for role in roles:
        wait_ready(role, ids[role], version)
    print(json.dumps(ids, indent=2))


if __name__ == "__main__":
    main(sys.argv[1:] or list(client.ROLES))
