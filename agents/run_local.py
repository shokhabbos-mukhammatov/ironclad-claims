"""Local fallback: run the same A2A agent server on 127.0.0.1:8100, calling Anthropic directly.

    uv run python run_local.py            # serve on 127.0.0.1:8100
    uv run python run_local.py --role intake --claim CLM-1017   # one-off run, prints the envelope

Loads PLATFORM_ANTHROPIC_API_KEY from ..\\..\\nasiko\\.env into this process only (never printed).
Spans go to Nasiko's OTLP collector (localhost:4317) so Nasiko/Tempo still records them.
"""

import json
import os
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
NASIKO_ENV = pathlib.Path(os.getenv("NASIKO_ENV_FILE", HERE.parent.parent / "nasiko" / ".env"))


def load_key() -> None:
    if os.getenv("ANTHROPIC_API_KEY"):
        return
    for line in NASIKO_ENV.read_text(encoding="utf-8").splitlines():
        k, _, v = line.partition("=")
        if k.strip() == "PLATFORM_ANTHROPIC_API_KEY" and v.strip():
            os.environ["ANTHROPIC_API_KEY"] = v.strip().strip('"').strip("'")
            return
    sys.exit(f"PLATFORM_ANTHROPIC_API_KEY not found in {NASIKO_ENV}")


if __name__ == "__main__":
    load_key()
    os.environ.pop("ANTHROPIC_BASE_URL", None)  # direct to Anthropic
    os.environ.setdefault("IRONCLAD_GRAPH_URL", "http://127.0.0.1:7400")
    os.environ.setdefault("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4317")
    os.environ.setdefault("OTEL_SERVICE_NAME", "ironclad-agents-local")
    os.environ.setdefault("CREWAI_TRACING_ENABLED", "false")  # else CrewAI asks "View trace? [y/N]" on stdin
    os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
    sys.path.insert(0, str(HERE / "src"))
    if "--role" in sys.argv:
        args = dict(zip(sys.argv[1::2], sys.argv[2::2], strict=False))  # --flag value pairs; a dangling flag is ignored
        import ironclad

        req = {
            "role": args["--role"],
            "claimId": args.get("--claim", "CLM-1017"),
            "wf": args.get("--wf", "local-test"),
            "idemKey": args.get("--idem"),
            "payload": json.loads(args.get("--payload", "{}")),
        }
        print(json.dumps(ironclad.run_role(req), indent=2))
    else:
        sys.argv = [sys.argv[0], "--host", "127.0.0.1", "--port", os.getenv("IRONCLAD_AGENTS_PORT", "8100")]
        import runpy

        runpy.run_path(str(HERE / "src" / "__main__.py"), run_name="__main__")
