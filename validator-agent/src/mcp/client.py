import json
import os
from contextlib import asynccontextmanager
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

CONFIG_PATH = os.path.join(os.path.dirname(__file__), "gogi_config.json")


def _load_server_params() -> StdioServerParameters:
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    server = cfg["mcpServers"]["gogi"]
    return StdioServerParameters(
        command=server["command"],
        args=server["args"],
        env=None,
    )


@asynccontextmanager
async def gogi_session():
    """
    Opens a single MCP session to Gogi and yields it.
    Usage:
        async with gogi_session() as session:
            tools = await session.list_tools()
    """
    params = _load_server_params()
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()
            yield session


async def list_tools():
    """Return the list of tools Gogi exposes."""
    async with gogi_session() as session:
        result = await session.list_tools()
        return result.tools


async def call_tool(name: str, arguments: dict):
    """Call one Gogi tool by name."""
    async with gogi_session() as session:
        result = await session.call_tool(name, arguments)
        return result


async def get_policy():
    """
    Fetch this agent's policy constraints from Gogi.
    Returns the structured policy dict.
    """
    async with gogi_session() as session:
        result = await session.call_tool("get_policy", {})

        # MCP tool results come as a list of content blocks.
        # Gogi returns structured content — grab it if present, else parse text.
        if hasattr(result, "structuredContent") and result.structuredContent:
            return result.structuredContent

        # Fallback: parse the first text block as JSON
        for block in result.content:
            if hasattr(block, "text") and block.text:
                try:
                    return json.loads(block.text)
                except json.JSONDecodeError:
                    return {"raw_text": block.text}

        return {"error": "No content returned from get_policy"}