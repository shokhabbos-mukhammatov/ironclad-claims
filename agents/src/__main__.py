"""Ironclad agents A2A server (one image; Nasiko deploys it three times, one per role).

Run locally (fallback):  uv run python src/__main__.py --host 127.0.0.1 --port 8100
In Nasiko the Dockerfile runs it on 0.0.0.0:8000.
"""
# ruff: noqa: E402  (telemetry must initialise before the a2a/starlette imports below)

import logging
import os

from dotenv import load_dotenv

load_dotenv()
logging.basicConfig(level=logging.INFO)

# Telemetry before a2a/starlette imports, so the inbound traceparent is extracted (see Nasiko's template).
from telemetry import init_telemetry

init_telemetry(os.getenv("OTEL_SERVICE_NAME") or f"ironclad-{os.getenv('IRONCLAD_ROLE', 'agents')}")

import asyncio
import json
import threading

import click
import ironclad
import uvicorn
from a2a.server.agent_execution import AgentExecutor, RequestContext
from a2a.server.apps import A2AStarletteApplication
from a2a.server.events import EventQueue
from a2a.server.request_handlers import DefaultRequestHandler
from a2a.server.tasks import InMemoryTaskStore
from a2a.types import (
    AgentCapabilities,
    AgentCard,
    AgentSkill,
    InternalError,
    InvalidParamsError,
    Part,
    TextPart,
    UnsupportedOperationError,
)
from a2a.utils import completed_task, new_artifact
from a2a.utils.errors import ServerError

logger = logging.getLogger("ironclad.server")


def _request_from_message(context: RequestContext) -> dict:
    """The Ironclad request: a data part if present, else the last JSON object in the text parts
    (Nasiko may prepend history or append policy/time parts to the text)."""
    msg = context.message
    for p in msg.parts if msg else []:
        root = getattr(p, "root", p)
        if getattr(root, "kind", None) == "data" and isinstance(getattr(root, "data", None), dict):
            if "claimId" in root.data:
                return root.data
    text = context.get_user_input() or ""
    marker = text.rfind("Current message:")
    return ironclad.parse_json(text[marker + len("Current message:") :] if marker >= 0 else text)


def _span_and_traceparent(headers: dict):
    """A span parented on the inbound traceparent (trace id = Nasiko flow id) and the header to send
    on LLM calls. Falls back to the raw inbound header if OTel is unavailable."""
    inbound = headers.get("traceparent")
    try:
        from opentelemetry import trace
        from opentelemetry.propagate import extract

        parent = extract({"traceparent": inbound}) if inbound else None
        span = trace.get_tracer("ironclad").start_span("ironclad.agent_turn", context=parent)
        sc = span.get_span_context()
        if sc.is_valid:
            return span, f"00-{sc.trace_id:032x}-{sc.span_id:016x}-01"
        return span, inbound
    except Exception:  # noqa: BLE001 - telemetry must never break the turn
        return None, inbound


def _work(req: dict, headers: dict, context_id: str | None) -> dict:
    span, traceparent = _span_and_traceparent(headers)
    try:
        if span is not None:
            from opentelemetry import trace

            with trace.use_span(span, end_on_exit=False):
                env = ironclad.run_role(req, traceparent=traceparent)
        else:
            env = ironclad.run_role(req, traceparent=traceparent)
        env["traceId"] = traceparent.split("-")[1] if traceparent else None
        env["sessionId"] = context_id
        if span is not None:
            # Behind Nasiko's router the router's own spans already carry gen_ai.usage.*; repeating them
            # here would double Nasiko's trace cost. Only the local fallback (direct Anthropic) reports them.
            usage = "ironclad.usage" if os.getenv("ANTHROPIC_BASE_URL") else "gen_ai.usage"
            span.set_attributes(
                {
                    "gen_ai.operation.name": "invoke_agent",
                    "gen_ai.agent.name": f"ironclad-{env['role']}",
                    "gen_ai.request.model": env["model"],
                    f"{usage}.input_tokens": env["tokensIn"],
                    f"{usage}.output_tokens": env["tokensOut"],
                    "ironclad.wf": req.get("wf") or "",
                    "ironclad.claim_id": req.get("claimId") or "",
                    "ironclad.step": req.get("step") or ironclad.STEP_FOR_ROLE.get(env["role"], ""),
                    "ironclad.attempt": int(req.get("attempt") or 0),  # 0 = caller did not say
                    "ironclad.idem_key": req.get("idemKey") or "",
                    "ironclad.ledger": env["ledger"],
                    "ironclad.tools.via": env["tools"].get("via", ""),
                    "ironclad.tools.mcp_calls": env["tools"].get("mcp", 0),
                    "ironclad.tools.http_fallbacks": env["tools"].get("fallback", 0),
                    "ironclad.tools.denied": env["tools"].get("denied", 0),
                    "session.id": context_id or "",
                }
            )
        return env
    except BaseException as e:
        if span is not None:
            span.record_exception(e)
            from opentelemetry.trace import Status, StatusCode

            span.set_status(Status(StatusCode.ERROR, str(e)[:200]))
        raise
    finally:
        if span is not None:
            span.end()


class IroncladExecutor(AgentExecutor):
    async def execute(self, context: RequestContext, event_queue: EventQueue) -> None:
        try:
            req = _request_from_message(context)
        except Exception as e:  # noqa: BLE001
            raise ServerError(error=InvalidParamsError(message=f"bad Ironclad request: {e}")) from e
        headers = (context.call_context.state.get("headers") if context.call_context else None) or {}
        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()

        def settle(ok: bool, value) -> None:
            if not fut.done():
                (fut.set_result if ok else fut.set_exception)(value)

        def thread_main() -> None:
            # Own thread, not tied to the HTTP request: if the caller (and Nasiko's proxy hop) hangs up,
            # the crew still finishes and writes the ledger.
            try:
                env = _work(req, headers, context.context_id)
                logger.info(
                    "turn done role=%s wf=%s idem=%s tokens=%s/%s ms=%s ledger=%s tools=%s",
                    env["role"],
                    req.get("wf"),
                    req.get("idemKey"),
                    env["tokensIn"],
                    env["tokensOut"],
                    env["durationMs"],
                    env["ledger"],
                    env["tools"],
                )
                ok, value = True, env
            except BaseException as e:  # noqa: BLE001
                logger.exception("turn failed role=%s wf=%s", req.get("role"), req.get("wf"))
                ok, value = False, e
            try:
                loop.call_soon_threadsafe(settle, ok, value)
            except RuntimeError:
                pass  # loop closed: nobody is waiting any more

        threading.Thread(target=thread_main, name=f"ironclad-{req.get('role')}", daemon=True).start()
        try:
            env = await asyncio.shield(fut)
        except Exception as e:  # noqa: BLE001
            raise ServerError(error=InternalError(message=f"{req.get('role')} failed: {e}"[:500])) from e
        parts = [Part(root=TextPart(text=json.dumps(env)))]
        await event_queue.enqueue_event(
            completed_task(
                context.task_id, context.context_id, [new_artifact(parts, f"ironclad-{env['role']}")], [context.message]
            )
        )

    async def cancel(self, context: RequestContext, event_queue: EventQueue) -> None:
        raise ServerError(error=UnsupportedOperationError())


@click.command()
@click.option("--host", default="0.0.0.0")
@click.option("--port", default=8000, type=int)
def main(host: str, port: int) -> None:
    role = os.getenv("IRONCLAD_ROLE", "agents")
    card = AgentCard(
        name=f"ironclad-{role}",
        description="Ironclad Claims CrewAI agents (intake analyst, graph+fraud investigator crew, claims "
        "communicator). Send a JSON request {role, wf, claimId, payload, idemKey}.",
        url=os.getenv("HOST_OVERRIDE") or f"http://{host}:{port}/",
        version="1.0.0",
        default_input_modes=["application/json", "text/plain"],
        default_output_modes=["application/json", "text/plain"],
        capabilities=AgentCapabilities(streaming=False),
        skills=[
            AgentSkill(id=r, name=r, description=d, tags=["insurance", "claims", "crewai"])
            for r, d in [
                ("intake", "Read a claim and record entities and red flags as evidence"),
                ("investigator", "Graph analyst + fraud investigator crew: ring, graph, precedents -> recommendation"),
                ("communicator", "Draft the claimant letter for a decision"),
            ]
        ],
    )
    handler = DefaultRequestHandler(agent_executor=IroncladExecutor(), task_store=InMemoryTaskStore())
    app = A2AStarletteApplication(agent_card=card, http_handler=handler).build()
    logger.info(
        "ironclad agents (%s) on %s:%s, graph=%s, model=%s", role, host, port, ironclad.GRAPH_URL, ironclad.MODEL
    )
    uvicorn.run(app, host=host, port=port)


if __name__ == "__main__":
    main()
