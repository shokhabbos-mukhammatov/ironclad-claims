"""ironclad-relate: the Relate graph tools as an MCP server, built and run by Nasiko.

Nasiko's MCP gateway is the only caller: agents reach these tools at their one gateway URL, and the
gateway checks per-agent access, records every call (span + usage row) and forwards it here.
Streamable HTTP at /mcp on 0.0.0.0:$PORT (Nasiko's convention for uploaded servers), stateless.
"""

import asyncio
import os

from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations

import relate_tools as rt

mcp = FastMCP(
    "ironclad-relate",
    instructions="Ironclad Claims case graph (Relate by Neo4j): claims, parties, fraud rings, precedents.",
    host="0.0.0.0",
    port=int(os.getenv("PORT", "8080")),
    stateless_http=True,
    json_response=True,
)

READ = ToolAnnotations(readOnlyHint=True, openWorldHint=False)
# Ring detection records the identity links it resolves (MERGE): a write, but safe to repeat.
IDEMPOTENT_WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True,
                                   openWorldHint=False)


# Sync graph calls run in a thread so parallel investigations (ring sweep) don't queue behind each other.
@mcp.tool(description=rt.get_claim.__doc__, annotations=READ, structured_output=False)
async def get_claim(claim_id: str) -> str:
    return await asyncio.to_thread(rt.get_claim, claim_id)


@mcp.tool(description=rt.detect_fraud_ring.__doc__, annotations=IDEMPOTENT_WRITE, structured_output=False)
async def detect_fraud_ring(claim_id: str) -> str:
    return await asyncio.to_thread(rt.detect_fraud_ring, claim_id)


@mcp.tool(description=rt.claim_graph.__doc__, annotations=READ, structured_output=False)
async def claim_graph(claim_id: str, hops: int = 3) -> str:
    return await asyncio.to_thread(rt.claim_graph, claim_id, hops)


@mcp.tool(description=rt.search_precedents.__doc__, annotations=READ, structured_output=False)
async def search_precedents(query: str) -> str:
    return await asyncio.to_thread(rt.search_precedents, query)


if __name__ == "__main__":
    mcp.run(transport="streamable-http")
