import asyncio
from contextlib import asynccontextmanager
from typing import AsyncIterator


_locks: dict[str, asyncio.Lock] = {}


def _get_lock(agent_id: str) -> asyncio.Lock:
    key = str(agent_id).strip()
    if key not in _locks:
        _locks[key] = asyncio.Lock()
    return _locks[key]


@asynccontextmanager
async def agent_execution_queue(agent_id: str) -> AsyncIterator[None]:
    lock = _get_lock(agent_id)
    async with lock:
        yield
