import json
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from src import main
from src.api import validator
from src import config
from src.storage import memory


class FakePool:
    def __init__(self):
        self.execute_call = None

    async def execute(self, query, *args):
        self.execute_call = (query, args)


class ValidationLogTests(unittest.IsolatedAsyncioTestCase):
    def test_validator_port_uses_platform_port_before_local_default(self):
        with patch.dict("os.environ", {"PORT": "8123", "VALIDATOR_PORT": "8000"}, clear=True):
            self.assertEqual(config.get_validator_port(), 8123)

    def test_validator_port_uses_validator_port_without_platform_port(self):
        with patch.dict("os.environ", {"VALIDATOR_PORT": "8002"}, clear=True):
            self.assertEqual(config.get_validator_port(), 8002)

    def test_validator_port_defaults_to_8000(self):
        with patch.dict("os.environ", {}, clear=True):
            self.assertEqual(config.get_validator_port(), 8000)

    def test_research_worker_url_is_saved_to_local_json(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            config_path = Path(temp_dir) / "research_worker.json"
            with patch.object(config, "RESEARCH_WORKER_CONFIG_PATH", config_path):
                saved = config.save_research_worker_url("https://research-worker.example.com")

            self.assertEqual(saved, "https://research-worker.example.com")
            with patch.object(config, "RESEARCH_WORKER_CONFIG_PATH", config_path):
                stored = json.loads(config_path.read_text(encoding="utf-8"))
                loaded = config.load_research_worker_url()

            self.assertEqual(stored["research_worker_url"], "https://research-worker.example.com")
            self.assertEqual(loaded, "https://research-worker.example.com")

    async def test_research_worker_api_endpoint_saves_local_setting(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            config_path = Path(temp_dir) / "research_worker.json"
            with patch.object(config, "RESEARCH_WORKER_CONFIG_PATH", config_path):
                result = await main.save_research_worker({
                    "research_worker_url": "https://research-worker.example.com/",
                })

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["research_worker_url"], "https://research-worker.example.com")

    async def test_save_validation_persists_validation_payload(self):
        pool = FakePool()
        validation = {
            "validation_id": "val_123",
            "timestamp": "2026-11-21T00:00:00+00:00",
            "intent": {"symbol": "BTC", "gogi_price": 100.0},
            "research": {"prices": {"coinbase": 100.1}},
            "policy": {"allowed": True},
            "comparison": {"status": "match"},
            "status": "match",
        }

        with patch.object(memory, "_pool", pool):
            await memory.save_validation(validation)

        query, args = pool.execute_call
        self.assertIn("INSERT INTO validator_logs", query)
        self.assertEqual(args[0], "val_123")
        self.assertEqual(args[1], datetime.fromisoformat(validation["timestamp"]))
        self.assertEqual(json.loads(args[2]), validation["intent"])
        self.assertEqual(json.loads(args[3]), validation["research"])
        self.assertEqual(json.loads(args[4]), validation["policy"])
        self.assertEqual(json.loads(args[5]), validation["comparison"])
        self.assertEqual(args[6], "match")

    async def test_validation_api_reports_unconfigured_database(self):
        with patch("src.main.is_configured", return_value=False):
            with self.assertRaises(HTTPException) as raised:
                await main.get_all()

        self.assertEqual(raised.exception.status_code, 503)
        self.assertEqual(raised.exception.detail, "Validator database is not configured")

    async def test_validation_pipeline_saves_the_completed_check(self):
        intent = {
            "agent_id": "2",
            "symbol": "BTC",
            "market_type": "crypto",
            "gogi_price": 100.0,
        }
        with (
            patch(
                "src.api.validator._call_research_worker",
                new=AsyncMock(return_value={"prices": {"coinbase": 100.05}}),
            ),
            patch(
                "src.api.validator.get_policy",
                new=AsyncMock(return_value={"allowed": True}),
            ),
            patch("src.api.validator.save_validation", new=AsyncMock()) as save,
        ):
            result = await validator.validate_intent(intent)

        save.assert_awaited_once_with(result)
        self.assertEqual(result["intent"], intent)
        self.assertEqual(result["comparison"]["status"], "match")

    async def test_storage_does_not_return_empty_logs_when_unconfigured(self):
        with patch.object(memory, "_pool", None):
            with self.assertRaisesRegex(RuntimeError, "Validator database is not configured"):
                await memory.list_validations()

    def test_database_json_fields_are_decoded_for_frontend(self):
        row = {
            "validation_id": "val_123",
            "timestamp": datetime.fromisoformat("2026-11-21T15:00:00+00:00"),
            "intent": '{"symbol":"BTC","gogi_price":100.0}',
            "research": '{"prices":{"coinbase":100.1}}',
            "policy": '{"allowed":true}',
            "comparison": '{"status":"Gap","sources":{}}',
            "status": "Gap",
        }

        validation = memory._row_to_dict(row)

        self.assertEqual(validation["intent"]["symbol"], "BTC")
        self.assertEqual(validation["intent"]["gogi_price"], 100.0)
        self.assertEqual(validation["research"]["prices"]["coinbase"], 100.1)
        self.assertEqual(validation["comparison"]["status"], "Gap")


if __name__ == "__main__":
    unittest.main()
