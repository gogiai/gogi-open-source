import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from algo_scheduler import (
    apply_configured_trade_amount,
    get_available_market_indicators,
    get_matching_positions,
    is_strategy_expired,
    normalize_tool_call_message,
    parse_wakeup_decision,
    reconcile_wakeup_decision,
    rule_requires_indicators,
    select_rule_indicators,
    summarize_execution_response,
)
from engine_brain import log_llm_tool_response


class SelectRuleIndicatorsTests(unittest.TestCase):
    def test_ema_rule_excludes_unrelated_market_indicators(self):
        rule = {
            "indicator": "EMA",
            "fast_ema": 9,
            "slow_ema": 21,
            "strategy_name": "EMA_Crossover",
        }
        market_indicators = {
            "ema_9": 10.0,
            "ema_21": 12.0,
            "rsi_14": 36.5,
            "macd_bias": "Bearish",
        }

        self.assertEqual(
            select_rule_indicators(rule, market_indicators),
            {"ema_9": 10.0, "ema_21": 12.0},
        )

    def test_rsi_rule_selects_its_declared_period(self):
        rule = {"indicator": "RSI", "period": 14, "oversold": 30, "overbought": 70}
        market_indicators = {"rsi_14": 36.5, "ema_9": 10.0}

        self.assertEqual(
            select_rule_indicators(rule, market_indicators),
            {"rsi_14": 36.5},
        )

    def test_available_indicators_include_matching_timeframe_payload(self):
        market_data = {
            "indicators": {"rsi_14": 35.0},
            "indicators_by_timeframe": {
                "1minute": {"ema_9": 101.0, "ema_21": 100.0},
                "5min": {"ema_9": 99.0, "ema_21": 100.0},
            },
        }

        self.assertEqual(
            get_available_market_indicators(market_data, "1min"),
            {"rsi_14": 35.0, "ema_9": 101.0, "ema_21": 100.0},
        )

    def test_available_indicators_do_not_depend_on_rule_spelling(self):
        market_data = {
            "indicators": {"ema_9": 101.0, "ema_21": 100.0, "rsi_14": 35.0}
        }

        self.assertEqual(
            get_available_market_indicators(market_data, "1m"),
            market_data["indicators"],
        )

    def test_indicator_requirement_detects_human_and_canonical_spellings(self):
        self.assertTrue(rule_requires_indicators({"buy_condition": "EMA 9 > EMA 21"}))
        self.assertTrue(rule_requires_indicators({"rule": "rsi_14 < 30"}))
        self.assertTrue(
            rule_requires_indicators(
                {"condition": "Relative Strength Index is below 30"}
            )
        )
        self.assertFalse(rule_requires_indicators({"buy_condition": "price > 100"}))

    def test_condition_field_selects_matching_market_indicator(self):
        rule = {"conditions": [{"field": "rsi_14", "op": "lte", "value": 30}]}
        market_indicators = {"rsi_14": 36.5, "ema_9": 10.0}

        self.assertEqual(
            select_rule_indicators(rule, market_indicators),
            {"rsi_14": 36.5},
        )


class MatchingPositionTests(unittest.TestCase):
    def test_filters_by_exact_symbol_and_exact_broker(self):
        positions = {
            "positions": [
                {"symbol": "BTCUSD", "broker_account_id": "broker-1", "qty": 1},
                {"symbol": "ETHUSD", "broker_account_id": "broker-1", "qty": 2},
                {"symbol": "BTCUSD", "broker_account_id": "broker-10", "qty": 3},
                {"symbol": "BTCUSDT", "broker_account_id": "broker-1", "qty": 4},
            ]
        }

        self.assertEqual(
            get_matching_positions(positions, "BTCUSD", "broker-1"),
            [{"symbol": "BTCUSD", "broker_account_id": "broker-1", "qty": 1}],
        )


class WakeupDecisionTests(unittest.TestCase):
    def test_parses_json_block_from_prose(self):
        response = (
            "The RSI condition is not met. "
            'Final result: {"decision":"WAIT","reason":"RSI is 44, outside the oversold zone."}'
        )

        self.assertEqual(
            parse_wakeup_decision(response),
            ("WAIT", "RSI is 44, outside the oversold zone."),
        )

    def test_parses_fenced_json_with_braces_in_reason(self):
        response = (
            "```json\n"
            '{"decision":"BUY","reason":"EMA fast crossed above slow; '
            'conditions {fast: 9, slow: 21} are met."}\n'
            "```"
        )

        self.assertEqual(
            parse_wakeup_decision(response),
            ("BUY", "EMA fast crossed above slow; conditions {fast: 9, slow: 21} are met."),
        )

    def test_rejects_placeholder_decision(self):
        response = '{"decision":"BUY|SELL|WAIT","reason":"Not a real decision."}'

        self.assertEqual(parse_wakeup_decision(response), (None, None))

    def test_buy_decision_is_not_blocked_by_open_position_state(self):
        self.assertEqual(
            reconcile_wakeup_decision(
                "BUY",
                executed_actions=[],
            ),
            "BUY",
        )

    def test_sell_decision_is_not_blocked_by_missing_open_position(self):
        self.assertEqual(
            reconcile_wakeup_decision(
                "SELL",
                executed_actions=[],
            ),
            "SELL",
        )

    def test_executed_trade_is_authoritative(self):
        self.assertEqual(
            reconcile_wakeup_decision(
                "WAIT",
                executed_actions=["SELL"],
            ),
            "SELL",
        )

    def test_configured_quantity_overrides_model_order_size(self):
        args, error = apply_configured_trade_amount(
            {"side": "buy", "quantity": 99},
            {
                "mode": "user_defined_amounts",
                "buy": {"amount": 2, "amount_unit": "quantity"},
            },
            "buy",
            {
                "function": {
                    "parameters": {
                        "properties": {"side": {"type": "string"}, "quantity": {"type": "number"}}
                    }
                }
            },
        )

        self.assertIsNone(error)
        self.assertEqual(args["quantity"], 2)

    def test_configured_amount_is_not_sent_without_matching_tool_field(self):
        args, error = apply_configured_trade_amount(
            {"side": "sell"},
            {
                "mode": "user_defined_amounts",
                "sell": {"amount": 25, "amount_unit": "notional"},
            },
            "sell",
            {"function": {"parameters": {"properties": {"side": {"type": "string"}}}}},
        )

        self.assertEqual(args, {"side": "sell"})
        self.assertIn("order was not sent", error)


class StrategyExpiryTests(unittest.TestCase):
    def test_until_stopped_strategy_has_no_expiry(self):
        self.assertFalse(is_strategy_expired(None))

    def test_expired_iso_timestamp_is_detected(self):
        self.assertTrue(is_strategy_expired("2000-01-01T00:00:00Z"))

    def test_future_iso_timestamp_is_not_expired(self):
        self.assertFalse(is_strategy_expired("2099-01-01T00:00:00Z"))


class ExecutionResponseTests(unittest.TestCase):
    def test_logs_sanitized_tool_result_sent_to_llm(self):
        response = '{"status":"filled","quantity":0.01}'
        with tempfile.TemporaryDirectory() as temp_dir:
            log_path = Path(temp_dir) / "llm_io.txt"
            wake_log_path = Path(temp_dir) / "llm_io1.txt"
            with patch("engine_brain.LLM_IO_LOG_PATH", log_path), patch("engine_brain.LLM_IO_WAKE_LOG_PATH", wake_log_path):
                log_llm_tool_response(
                    "wake_agent_2_strategy_7_call_1",
                    "execute_trade",
                    "call-1",
                    response,
                )

            logged = log_path.read_text(encoding="utf-8")
            wake_logged = wake_log_path.read_text(encoding="utf-8")

        self.assertIn("LLM TOOL RESPONSE", logged)
        self.assertIn("status", logged)
        self.assertIn("filled", logged)
        self.assertIn("LLM TOOL RESPONSE", wake_logged)
        self.assertIn("status", wake_logged)
        self.assertIn("filled", wake_logged)

    def test_summarizes_execution_fields_without_forwarding_mcp_metadata(self):
        raw_response = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(
                                {
                                    "symbol": "BTCUSD",
                                    "side": "sell",
                                    "quantity": 0.01,
                                    "execution_price": 42913.41,
                                    "status": "filled",
                                    "order_id": "broker-order-1",
                                    "gogi_credits": {"remaining": 472},
                                    "accountId": "private-account-id",
                                }
                            ),
                        }
                    ],
                    "isError": False,
                },
            }
        )

        summary = summarize_execution_response(raw_response)

        self.assertIn('"status": "filled"', summary)
        self.assertIn('"order_id": "broker-order-1"', summary)
        self.assertNotIn("jsonrpc", summary)
        self.assertNotIn("gogi_credits", summary)
        self.assertNotIn("private-account-id", summary)

    def test_preserves_broker_rejection_reason(self):
        raw_response = json.dumps(
            {
                "result": {
                    "content": [
                        {
                            "text": json.dumps(
                                {
                                    "status": "rejected",
                                    "reject_reason": "Insufficient position quantity",
                                    "gogi_credits": {"remaining": 400},
                                }
                            )
                        }
                    ],
                    "isError": True,
                }
            }
        )

        summary = summarize_execution_response(raw_response)

        self.assertIn("Insufficient position quantity", summary)
        self.assertIn('"isError": true', summary)
        self.assertNotIn("gogi_credits", summary)

    def test_unexpected_mcp_envelope_is_not_forwarded_verbatim(self):
        summary = summarize_execution_response(
            '{"jsonrpc":"2.0","result":{"unexpected_private_field":"value"}}'
        )

        self.assertNotIn("jsonrpc", summary)
        self.assertNotIn("unexpected_private_field", summary)
        self.assertIn("no execution details", summary.lower())


class ToolCallNormalizationTests(unittest.TestCase):
    def test_converts_litellm_tool_call_objects_to_plain_dict(self):
        function = type("Function", (), {"name": "execute_trade", "arguments": '{"side":"buy"}'})()
        tool_call = type("ToolCall", (), {"id": "call-1", "type": "function", "function": function})()
        message = type(
            "Message",
            (),
            {"role": "assistant", "content": None, "tool_calls": [tool_call]},
        )()

        self.assertEqual(
            normalize_tool_call_message(message),
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": "call-1",
                        "type": "function",
                        "function": {
                            "name": "execute_trade",
                            "arguments": '{"side":"buy"}',
                        },
                    }
                ],
            },
        )


if __name__ == "__main__":
    unittest.main()
