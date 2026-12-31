import asyncio
import unittest
from unittest.mock import patch

from algo_scheduler import ping_validator, schedule_validator


class FakeResponse:
    def raise_for_status(self):
        pass

    def json(self):
        return {"status": "match"}


class FakeAsyncClient:
    def __init__(self):
        self.request = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc_value, traceback):
        return False

    async def post(self, url, json, timeout):
        self.request = (url, json, timeout)
        return FakeResponse()


class PingValidatorTests(unittest.IsolatedAsyncioTestCase):
    async def test_sends_symbol_and_price_to_validator_api(self):
        client = FakeAsyncClient()

        with (
            patch("algo_scheduler.httpx.AsyncClient", return_value=client),
            patch("algo_scheduler.VALIDATOR_URL", "http://validator:8000"),
        ):
            result = await ping_validator("4", "BTCUSD", 60123.45, "crypto")

        self.assertEqual(result, {"status": "match"})
        url, payload, timeout = client.request
        self.assertEqual(url, "http://validator:8000/api/validate")
        self.assertEqual(payload["symbol"], "BTC")
        self.assertEqual(payload["price"], 60123.45)
        self.assertEqual(payload["gogi_price"], 60123.45)
        self.assertEqual(payload["agent_id"], "4")
        self.assertEqual(timeout, 60)

    async def test_schedule_validator_does_not_block_caller(self):
        started = asyncio.Event()
        release = asyncio.Event()

        async def blocking_validator(*args, **kwargs):
            started.set()
            await release.wait()

        with patch("algo_scheduler.ping_validator", side_effect=blocking_validator):
            task = schedule_validator("4", "BTCUSD", 60123.45)
            await asyncio.wait_for(started.wait(), timeout=1)
            self.assertFalse(task.done())
            release.set()
            await task


if __name__ == "__main__":
    unittest.main()
