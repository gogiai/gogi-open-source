import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from fastapi import HTTPException
from main import get_actions
from storage import sanitize_action_reason


class ActionsApiTests(unittest.IsolatedAsyncioTestCase):
    def test_action_reason_hides_legacy_raw_execution_payload(self):
        reason = (
            "SELL decision: EMA condition met.\n"
            'Execution response: SELL: {"jsonrpc":"2.0","result":{"private":"data"}}'
        )

        self.assertEqual(
            sanitize_action_reason(reason),
            "SELL decision: EMA condition met.",
        )

    async def test_returns_six_item_page_with_pagination_metadata(self):
        created_at = datetime(2026, 12, 11, 18, 10, tzinfo=timezone.utc)
        page = {
            "actions": [
                {
                    "id": 1,
                    "agent_id": "2",
                    "strategy_id": 7,
                    "strategy_name": "RSI_STRATEGY",
                    "decision": "BUY",
                    "reason": "RSI dropped below 30.",
                    "symbol": "BTCUSD",
                    "timeframe": "5m",
                    "position_state": "Flat",
                    "created_at": created_at,
                }
            ],
            "pagination": {
                "page": 2,
                "page_size": 6,
                "total_items": 7,
                "total_pages": 2,
                "has_previous": True,
                "has_next": False,
            },
        }

        with patch("main.get_actions_page", return_value=page) as get_page:
            result = await get_actions("2", page=2, strategy_id=7)

        self.assertEqual(result, page)
        get_page.assert_awaited_once_with(
            agent_id="2",
            page=2,
            page_size=6,
            strategy_id=7,
        )

    async def test_rejects_invalid_page(self):
        with self.assertRaisesRegex(HTTPException, "page must be greater"):
            await get_actions("2", page=0)


if __name__ == "__main__":
    unittest.main()
