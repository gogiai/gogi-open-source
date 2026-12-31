import asyncio
import json
from src.mcp.client import get_policy


async def main():
    print("Calling get_policy from Gogi MCP...\n")
    policy = await get_policy()
    print(json.dumps(policy, indent=2))


if __name__ == "__main__":
    asyncio.run(main())