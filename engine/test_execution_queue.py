import asyncio
import unittest

from execution_queue import agent_execution_queue


class AgentExecutionQueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_serializes_operations_for_same_agent(self):
        first_entered = asyncio.Event()
        release_first = asyncio.Event()
        second_entered = asyncio.Event()

        async def first():
            async with agent_execution_queue("agent-1"):
                first_entered.set()
                await release_first.wait()

        async def second():
            async with agent_execution_queue("agent-1"):
                second_entered.set()

        first_task = asyncio.create_task(first())
        await first_entered.wait()
        second_task = asyncio.create_task(second())
        await asyncio.sleep(0)

        self.assertFalse(second_entered.is_set())
        release_first.set()
        await asyncio.gather(first_task, second_task)
        self.assertTrue(second_entered.is_set())

    async def test_allows_different_agents_in_parallel(self):
        first_entered = asyncio.Event()
        release_first = asyncio.Event()
        second_entered = asyncio.Event()

        async def operation(agent_id: str):
            async with agent_execution_queue(agent_id):
                if agent_id == "agent-1":
                    first_entered.set()
                    await release_first.wait()
                else:
                    second_entered.set()

        first_task = asyncio.create_task(operation("agent-1"))
        await first_entered.wait()
        second_task = asyncio.create_task(operation("agent-2"))
        await asyncio.wait_for(second_entered.wait(), timeout=1)

        release_first.set()
        await asyncio.gather(first_task, second_task)
