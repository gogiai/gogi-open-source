import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import db
import engine_brain
import storage


def make_turn(turn_number, start_seq, status="complete"):
    turn_id = f"turn-{turn_number}"
    return [
        {
            "seq": start_seq,
            "turn_id": turn_id,
            "role": "user",
            "content": f"user {turn_number}",
            "status": status,
        },
        {
            "seq": start_seq + 1,
            "turn_id": turn_id,
            "role": "assistant",
            "content": f"assistant {turn_number}",
            "status": status,
            "tool_calls": None,
        },
    ]


class FakeMcpResponse:
    def __init__(self, data=None, headers=None):
        self._data = data or {}
        self.headers = headers or {}
        self.status_code = 200
        self.text = json.dumps(self._data)

    def json(self):
        return self._data


class FakeMcpClient:
    def __init__(self, tools):
        self.tools = tools

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return False

    async def post(self, url, headers, json):
        if json["method"] == "initialize":
            return FakeMcpResponse(headers={"mcp-session-id": "test-session"})
        if json["method"] == "tools/list":
            return FakeMcpResponse(data={"result": {"tools": self.tools}})
        return FakeMcpResponse()


class ChatContextTests(unittest.TestCase):
    def test_llm_io_log_contains_only_input_parts_and_tool_schemas(self):
        response = {"choices": [{"message": {"content": "response text"}}]}
        tools = [
            {
                "type": "function",
                "function": {
                    "name": "execute_trade",
                    "description": "Place a trade.",
                    "parameters": {
                        "type": "object",
                        "additionalProperties": True,
                    },
                },
            }
        ]
        with tempfile.TemporaryDirectory() as temp_dir:
            log_path = Path(temp_dir) / "llm_io.txt"
            with (
                patch.object(engine_brain, "LLM_IO_LOG_PATH", log_path),
                patch.object(
                    engine_brain.litellm,
                    "acompletion",
                    new=AsyncMock(return_value=response),
                ) as completion,
            ):
                result = asyncio.run(engine_brain.logged_llm_completion(
                    "chat_call_1",
                    model="test-model",
                    api_key="must-not-be-logged",
                    messages=[
                        {
                            "role": "system",
                            "content": [{"type": "text", "text": "system prompt"}],
                        },
                        {
                            "role": "system",
                            "content": "<chat_summary>remember this</chat_summary>",
                        },
                        {"role": "user", "content": "earlier prompt"},
                        {"role": "assistant", "content": "earlier answer"},
                        {"role": "user", "content": "request text"},
                    ],
                    tools=tools,
                ))

            log_content = log_path.read_text(encoding="utf-8")

        self.assertEqual(result, response)
        completion.assert_awaited_once()
        self.assertIn("request text", log_content)
        self.assertIn('"system_prompt"', log_content)
        self.assertIn('"chat_summary"', log_content)
        self.assertIn("remember this", log_content)
        self.assertIn("earlier answer", log_content)
        self.assertIn('"prompt": "request text"', log_content)
        self.assertIn('"name": "execute_trade"', log_content)
        self.assertIn('"additionalProperties": true', log_content)
        self.assertNotIn("response text", log_content)
        self.assertNotIn("LLM RESPONSE", log_content)
        self.assertNotIn("test-model", log_content)
        self.assertNotIn("must-not-be-logged", log_content)

    def test_llm_io_log_includes_tool_results_only_when_sent_back_to_llm(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            log_path = Path(temp_dir) / "llm_io.txt"
            with (
                patch.object(engine_brain, "LLM_IO_LOG_PATH", log_path),
                patch.object(
                    engine_brain.litellm,
                    "acompletion",
                    new=AsyncMock(return_value={"choices": []}),
                ),
            ):
                asyncio.run(engine_brain.logged_llm_completion(
                    "chat_call_2",
                    model="test-model",
                    api_key="secret-token",
                    messages=[
                        {"role": "system", "content": "system prompt"},
                        {"role": "user", "content": "Buy BTC"},
                        {
                            "role": "assistant",
                            "tool_calls": [{
                                "id": "call-1",
                                "type": "function",
                                "function": {
                                    "name": "execute_trade",
                                    "arguments": '{"symbol":"BTC"}',
                                },
                            }],
                        },
                        {
                            "role": "tool",
                            "tool_call_id": "call-1",
                            "content": "broker account required",
                        },
                    ],
                    tools=[],
                ))

            log_content = log_path.read_text(encoding="utf-8")

        self.assertIn('"messages_after_prompt"', log_content)
        self.assertIn('"role": "tool"', log_content)
        self.assertIn("broker account required", log_content)
        self.assertNotIn("secret-token", log_content)
        self.assertNotIn("test-model", log_content)

    def test_sliding_window_moves_from_turns_8_to_10_to_9_to_11(self):
        stored = []
        for turn_number in range(1, 11):
            stored.extend(make_turn(turn_number, turn_number * 2))

        first_window = engine_brain.select_last_complete_exchanges(stored)
        self.assertEqual(
            [message["content"] for message in first_window],
            [
                "user 8", "assistant 8",
                "user 9", "assistant 9",
                "user 10", "assistant 10",
            ],
        )
        first_context = engine_brain.build_chat_messages(
            "system", "summary through 7", first_window, "user 11"
        )
        self.assertEqual(first_context[1]["content"].splitlines()[1], "summary through 7")
        self.assertEqual(first_context[-1], {"role": "user", "content": "user 11"})

        stored.extend(make_turn(11, 22))
        second_window = engine_brain.select_last_complete_exchanges(stored)
        self.assertEqual(
            [message["content"] for message in second_window],
            [
                "user 9", "assistant 9",
                "user 10", "assistant 10",
                "user 11", "assistant 11",
            ],
        )
        second_context = engine_brain.build_chat_messages(
            "system", "summary through 8", second_window, "user 12"
        )
        self.assertEqual(second_context[1]["content"].splitlines()[1], "summary through 8")

    def test_window_excludes_tool_transcript_and_incomplete_turns(self):
        messages = make_turn(1, 0)
        messages.extend([
            {
                "seq": 2,
                "turn_id": "turn-2",
                "role": "user",
                "content": "user 2",
                "status": "complete",
            },
            {
                "seq": 3,
                "turn_id": "turn-2",
                "role": "assistant",
                "content": None,
                "tool_calls": [{"id": "call-1"}],
                "status": "complete",
            },
            {
                "seq": 4,
                "turn_id": "turn-2",
                "role": "tool",
                "content": "private MCP result",
                "status": "complete",
            },
            {
                "seq": 5,
                "turn_id": "turn-2",
                "role": "assistant",
                "content": "final 2",
                "tool_calls": None,
                "status": "complete",
            },
            {
                "seq": 6,
                "turn_id": "turn-3",
                "role": "user",
                "content": "unfinished",
                "status": "pending",
            },
        ])

        window = engine_brain.select_last_complete_exchanges(messages)
        self.assertEqual(
            [message["content"] for message in window],
            ["user 1", "assistant 1", "user 2", "final 2"],
        )
        self.assertNotIn("private MCP result", [message["content"] for message in window])
        self.assertFalse(any(message["role"] == "tool" for message in window))

    def test_build_context_orders_system_summary_window_and_new_prompt(self):
        window = make_turn(4, 8)
        messages = engine_brain.build_chat_messages("system prompt", "older context", window, "new prompt")
        self.assertEqual([message["role"] for message in messages], [
            "system", "system", "user", "assistant", "user"
        ])
        self.assertIn("<chat_summary>", messages[1]["content"])
        self.assertEqual(messages[-1]["content"], "new prompt")
        self.assertEqual(messages[0]["content"], [{
            "type": "text",
            "text": "system prompt",
            "cache_control": {"type": "ephemeral"},
        }])

    def test_recent_assistant_json_keeps_all_data_in_compact_llm_context(self):
        response = {
            "message": "The requested resource is available.",
            "data": {
                "resource_id": "workspace-item-40054",
                "category": "project",
                "is_available": True,
            },
        }
        recent_messages = [
            {"role": "assistant", "content": json.dumps(response, indent=2)}
        ]

        context = engine_brain.build_chat_messages(
            "system prompt", None, recent_messages, "use the requested resource"
        )

        self.assertEqual(json.loads(context[1]["content"]), response)
        self.assertNotIn("\n", context[1]["content"])

    def test_final_response_must_be_json_object(self):
        self.assertEqual(
            engine_brain.parse_final_json('{"message":"ok","data":{"count":1}}'),
            {"message": "ok", "data": {"count": 1}},
        )
        with self.assertRaisesRegex(ValueError, "valid JSON"):
            engine_brain.parse_final_json("not json")
        with self.assertRaisesRegex(ValueError, "message string"):
            engine_brain.parse_final_json('{"data": []}')

    def test_explicit_later_confirmation_is_required_to_reveal_schema(self):
        pending_reply = {
            "message": "I can create an algorithm. Would you like me to set that up?",
            "data": {engine_brain.SCHEMA_CONFIRMATION_FIELD: "create_algo"},
        }
        recent_messages = [{
            "role": "assistant",
            "content": json.dumps(pending_reply),
        }]

        self.assertEqual(
            engine_brain.confirmed_schema_tool(recent_messages, "Yes, set it up."),
            "create_algo",
        )
        self.assertEqual(
            engine_brain.confirmed_schema_tool(
                recent_messages, "Use Gogi create_algo.", {"create_algo"}
            ),
            "create_algo",
        )
        self.assertIsNone(
            engine_brain.confirmed_schema_tool(recent_messages, "No, not now.")
        )
        revealed = set()
        denied = engine_brain.reveal_schema_result(
            "create_algo", set(), {"create_algo": {"type": "object"}}, revealed
        )
        self.assertIn("denied", denied)
        self.assertFalse(revealed)
        schema = {"type": "object", "properties": {"name": {"type": "string"}}}
        self.assertEqual(
            json.loads(engine_brain.reveal_schema_result(
                "create_algo", {"create_algo"}, {"create_algo": schema}, revealed
            )),
            schema,
        )
        self.assertIn("create_algo", revealed)

    def test_explicit_tool_intent_skips_confirmation_but_informational_prompt_does_not(self):
        names = {"create_algo", "execute_trade"}
        self.assertEqual(
            engine_brain.directly_requested_schema_tools(
                "Please create a trading algorithm for BTC", names
            ),
            {"create_algo"},
        )
        self.assertEqual(
            engine_brain.directly_requested_schema_tools(
                "Buy BTC now", names
            ),
            {"execute_trade"},
        )
        self.assertEqual(
            engine_brain.directly_requested_schema_tools(
                "Use create_algo to build this strategy", names
            ),
            {"create_algo"},
        )
        self.assertEqual(
            engine_brain.directly_requested_schema_tools(
                "How do I create a trading algorithm?", names
            ),
            set(),
        )
        self.assertEqual(
            engine_brain.directly_requested_schema_tools(
                "Can you explain how to create a trading algorithm?", names
            ),
            set(),
        )
        self.assertEqual(
            engine_brain.directly_requested_schema_tools(
                "I'm thinking about a strategy", names
            ),
            set(),
        )

    def test_internal_consent_marker_is_only_saved_for_a_real_consent_question(self):
        response = {
            "message": "I can create an algorithm. Would you like me to set that up?",
            "data": {engine_brain.SCHEMA_CONFIRMATION_FIELD: "create_algo"},
        }
        self.assertIn(
            engine_brain.SCHEMA_CONFIRMATION_FIELD,
            engine_brain.validate_schema_confirmation_offer(response)["data"],
        )
        invalid = {
            "message": "I created an algorithm.",
            "data": {engine_brain.SCHEMA_CONFIRMATION_FIELD: "create_algo"},
        }
        self.assertIsNone(
            engine_brain.validate_schema_confirmation_offer(invalid)["data"]
        )
        self.assertIsNone(engine_brain.client_visible_response(response)["data"])
        self.assertEqual(
            json.loads(storage._client_safe_chat_content(json.dumps(response)))["data"],
            None,
        )

class RollingSummaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_summary_model_receives_previous_summary_and_one_evicted_exchange(self):
        session = {
            "chat_summary": "facts from older turns",
            "summary_covers_seq": 12,
            "closed": False,
        }
        exchange = {
            "turn_id": "turn-8",
            "covers_seq": 16,
            "user_content": "only newly evicted prompt",
            "assistant_content": '{"message":"one reply","data":null}',
        }
        summary_response = SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content="updated facts"))]
        )
        with (
            patch.object(engine_brain, "normalize_agent_id", side_effect=lambda value: value),
            patch.object(
                engine_brain,
                "get_thread_summary",
                new=AsyncMock(side_effect=[session, {**session, "chat_summary": "updated facts"}]),
            ),
            patch.object(
                engine_brain,
                "get_next_unsummarized_exchange",
                new=AsyncMock(side_effect=[exchange, None]),
            ),
            patch.object(engine_brain.litellm, "acompletion", new=AsyncMock(return_value=summary_response)) as llm,
            patch.object(engine_brain, "update_chat_summary", new=AsyncMock(return_value={
                "updated": True, "closed": False
            })) as update,
        ):
            await engine_brain._update_rolling_summary(
                "agent", "session", "model", "key", summary_max_tokens=237
            )

        summary_request = llm.await_args.kwargs["messages"][1]["content"]
        self.assertEqual(llm.await_args.kwargs["max_tokens"], 237)
        self.assertNotIn("temperature", llm.await_args.kwargs)
        self.assertIn("facts from older turns", summary_request)
        self.assertIn("only newly evicted prompt", summary_request)
        self.assertNotIn("turn 7", summary_request)
        update.assert_awaited_once()
        self.assertEqual(update.await_args.args[3], 16)

    async def test_summary_threshold_marks_session_for_rotation(self):
        class FakeTransaction:
            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, traceback):
                return False

        class FakeConnection:
            def __init__(self):
                self.calls = []

            def transaction(self):
                return FakeTransaction()

            async def fetchrow(self, query, *args):
                return {"summary_covers_seq": 0, "closed": False}

            async def execute(self, query, *args):
                self.calls.append((query, args))
                if "UPDATE chat_sessions" in query:
                    self.update_args = args
                return "UPDATE 1"

        class FakeAcquire:
            def __init__(self, connection):
                self.connection = connection

            async def __aenter__(self):
                return self.connection

            async def __aexit__(self, exc_type, exc, traceback):
                return False

        class FakePool:
            def __init__(self):
                self.connection = FakeConnection()

            def acquire(self):
                return FakeAcquire(self.connection)

        pool = FakePool()
        with (
            patch.object(storage, "normalize_agent_id", side_effect=lambda value: value),
            patch.object(storage.db, "get_pool", new=AsyncMock(return_value=pool)),
        ):
            result = await storage.update_chat_summary(
                "agent", "session", "x" * 6004, 12, 1501, 1500
            )

        self.assertTrue(result["closed"])
        update_query, update_args = next(
            (query, args) for query, args in pool.connection.calls
            if "UPDATE chat_sessions" in query
        )
        self.assertIn("closed = true", update_query)
        self.assertTrue(update_args[-1])
        self.assertTrue(any("INSERT INTO chat_sessions" in query for query, _ in pool.connection.calls))
        self.assertTrue(any("session_rotated" in str(args) for _, args in pool.connection.calls))

    async def test_closed_session_rotates_and_logs_ids_and_summary_tokens(self):
        class FakeTransaction:
            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, traceback):
                return False

        class FakeConnection:
            def __init__(self):
                self.sessions = {
                    "old": {
                        "session_id": "old",
                        "agent_id": "agent",
                        "title": "old chat",
                        "chat_summary": "long summary",
                        "summary_covers_seq": 22,
                        "summary_updated_at": None,
                        "summary_token_count": 1501,
                        "closed": True,
                        "next_session_id": None,
                        "created_at": None,
                        "updated_at": None,
                    }
                }
                self.logs = []

            def transaction(self):
                return FakeTransaction()

            async def fetchrow(self, query, *args):
                session_id = args[0]
                return self.sessions.get(session_id)

            async def execute(self, query, *args):
                if "INSERT INTO chat_sessions" in query:
                    session_id, agent_id = args
                    self.sessions[session_id] = {
                        "session_id": session_id,
                        "agent_id": agent_id,
                        "title": None,
                        "chat_summary": None,
                        "summary_covers_seq": 0,
                        "summary_updated_at": None,
                        "summary_token_count": None,
                        "closed": False,
                        "next_session_id": None,
                        "created_at": None,
                        "updated_at": None,
                    }
                elif "UPDATE chat_sessions" in query:
                    old_id, next_id = args
                    self.sessions[old_id]["next_session_id"] = next_id
                elif "INSERT INTO system_logs" in query:
                    self.logs.append(args[1])
                return "INSERT 0 1"

        class FakeAcquire:
            def __init__(self, connection):
                self.connection = connection

            async def __aenter__(self):
                return self.connection

            async def __aexit__(self, exc_type, exc, traceback):
                return False

        class FakePool:
            def __init__(self):
                self.connection = FakeConnection()

            def acquire(self):
                return FakeAcquire(self.connection)

        pool = FakePool()
        with (
            patch.object(storage, "normalize_agent_id", side_effect=lambda value: value),
            patch.object(storage.db, "get_pool", new=AsyncMock(return_value=pool)),
        ):
            new_session = await storage.prepare_chat_session("agent", "old")

        self.assertNotEqual(new_session["session_id"], "old")
        self.assertIsNone(new_session["chat_summary"])
        self.assertIn("session_rotated", pool.connection.logs[0])
        self.assertIn("summary_tokens=1501", pool.connection.logs[0])


class ChatHistoryApiStorageTests(unittest.IsolatedAsyncioTestCase):
    async def test_message_page_is_one_indexed_query_and_ordered_ascending(self):
        expected = [
            {"seq": 3, "role": "user", "content": "third"},
            {"seq": 4, "role": "assistant", "content": "fourth"},
        ]

        class FakePool:
            def __init__(self):
                self.calls = []

            async def fetch(self, query, *args):
                self.calls.append((query, args))
                return expected

        pool = FakePool()
        with (
            patch.object(storage, "normalize_agent_id", side_effect=lambda value: value),
            patch.object(storage.db, "get_pool", new=AsyncMock(return_value=pool)),
        ):
            page = await storage.get_chat_messages("agent", "session", limit=2, before_seq=5)

        self.assertEqual(page, expected)
        self.assertEqual(len(pool.calls), 1)
        query, args = pool.calls[0]
        self.assertIn("ORDER BY message.seq DESC", query)
        self.assertIn("ORDER BY seq ASC", query)
        self.assertEqual(args, ("session", 5, 2, "agent"))


class ChatToolSchemaTests(unittest.IsolatedAsyncioTestCase):
    async def test_mcp_discovery_traffic_is_not_written_as_llm_input(self):
        source_tools = [{
            "name": "list_brokers",
            "description": "List accounts.",
            "inputSchema": {"type": "object", "properties": {}},
        }]
        with tempfile.TemporaryDirectory() as temp_dir:
            log_path = Path(temp_dir) / "llm_io.txt"
            with (
                patch.object(engine_brain, "LLM_IO_LOG_PATH", log_path),
                patch("builtins.print"),
                patch.object(
                    engine_brain.httpx,
                    "AsyncClient",
                    side_effect=lambda timeout: FakeMcpClient(source_tools),
                ),
            ):
                await engine_brain.fetch_gogi_tools(
                    [],
                    "secret-gogi-key",
                    lazy_schemas=True,
                    schema_registry={},
                )

        self.assertFalse(log_path.exists())

    async def test_lazy_chat_schemas_keep_tool_names_and_descriptions(self):
        long_schema = {
            "type": "object",
            "properties": {
                f"field_{index}": {"type": "string", "description": "x" * 100}
                for index in range(30)
            },
            "required": ["field_0"],
        }
        oversized_short_schema = {
            "type": "object",
            "properties": {
                "policy": {"type": "string", "description": "p" * 2100}
            },
        }
        small_schema = {
            "type": "object",
            "properties": {"account_type": {"type": "string"}},
        }
        source_tools = [
            {
                "name": "list_brokers",
                "description": "List available entities.",
                "inputSchema": small_schema,
            },
            {
                "name": "create_algo",
                "description": "Create an algorithm.",
                "inputSchema": long_schema,
            },
            {
                "name": "get_policy",
                "description": "Read policy limits.",
                "inputSchema": oversized_short_schema,
            },
        ]

        with (
            patch("builtins.print"),
            patch.object(
                engine_brain.httpx,
                "AsyncClient",
                side_effect=lambda timeout: FakeMcpClient(source_tools),
            ),
        ):
            scheduler_tools = await engine_brain.fetch_gogi_tools([])

        self.assertEqual(
            [tool["function"]["name"] for tool in scheduler_tools],
            ["list_brokers", "create_algo", "get_policy"],
        )
        for actual, source in zip(scheduler_tools, source_tools):
            self.assertEqual(actual["function"]["name"], source["name"])
            self.assertEqual(actual["function"]["description"], source["description"])
            self.assertEqual(actual["function"]["parameters"], source["inputSchema"])

        schema_registry = {}
        with (
            patch("builtins.print"),
            patch.object(
                engine_brain.httpx,
                "AsyncClient",
                side_effect=lambda timeout: FakeMcpClient(source_tools),
            ),
        ):
            chat_tools = await engine_brain.fetch_gogi_tools(
                [], lazy_schemas=True, schema_registry=schema_registry
            )

        self.assertEqual(
            [tool["function"]["name"] for tool in chat_tools],
            ["create_algo", "get_policy", "list_brokers"],
        )
        by_name = {tool["function"]["name"]: tool["function"] for tool in chat_tools}
        self.assertEqual(by_name["list_brokers"]["parameters"], small_schema)
        self.assertEqual(
            by_name["create_algo"]["parameters"],
            {"type": "object", "additionalProperties": True},
        )
        self.assertEqual(
            by_name["get_policy"]["parameters"],
            {"type": "object", "additionalProperties": True},
        )
        self.assertEqual(by_name["create_algo"]["description"], "Create an algorithm.")
        self.assertEqual(by_name["get_policy"]["description"], "Read policy limits.")
        self.assertEqual(schema_registry["create_algo"], long_schema)
        self.assertEqual(schema_registry["get_policy"], oversized_short_schema)
        reveal_schema_tool = engine_brain.reveal_schema_tool_definition(
            list(schema_registry)
        )
        self.assertEqual(
            reveal_schema_tool["function"]["parameters"]["properties"]["tool_name"]["enum"],
            ["create_algo", "get_policy"],
        )

    def test_reveal_tool_schema_rejects_visible_schema_tools(self):
        full_tool_schemas = {"create_algo": {"type": "object", "properties": {}}}
        visible_tools = [
            "get_positions",
            "list_brokers",
            "get_policy",
            "get_portfolio",
            "list_instances",
            "list_my_algos",
            "list_data_feeds",
            "get_credits",
            "list_pending_trades",
        ]
        revealed = set()
        for tool_name in visible_tools:
            res = engine_brain.reveal_schema_result(
                tool_name, set(), full_tool_schemas, revealed
            )
            self.assertEqual(
                res, f"unknown tool: {tool_name} — not a hidden-schema tool"
            )

    def test_reveal_tool_schema_reports_already_visible_when_properties_present(self):
        schema = {"type": "object", "properties": {"name": {"type": "string"}}}
        full_tool_schemas = {"create_algo": schema}
        tool_defs = [{
            "type": "function",
            "function": {
                "name": "create_algo",
                "parameters": schema,
            },
        }]
        revealed = set()
        res = engine_brain.reveal_schema_result(
            "create_algo",
            set(),
            full_tool_schemas,
            revealed,
            tool_definitions=tool_defs,
        )
        self.assertEqual(res, "schema already visible — call the tool directly")

    def test_reveal_tool_schema_auto_execute_mode_bypasses_confirmation_gate(self):
        schema = {"type": "object", "properties": {"name": {"type": "string"}}}
        full_tool_schemas = {"create_algo": schema}
        tool_defs = [{
            "type": "function",
            "function": {
                "name": "create_algo",
                "parameters": {"type": "object", "additionalProperties": True},
            },
        }]
        revealed = set()
        # auto_execute=False without authorization blocks:
        denied = engine_brain.reveal_schema_result(
            "create_algo",
            set(),
            full_tool_schemas,
            revealed,
            tool_definitions=tool_defs,
            auto_execute=False,
        )
        self.assertIn("denied", denied)

        # auto_execute=True bypasses the confirmation gate:
        result = engine_brain.reveal_schema_result(
            "create_algo",
            set(),
            full_tool_schemas,
            revealed,
            tool_definitions=tool_defs,
            auto_execute=True,
        )
        self.assertEqual(json.loads(result), schema)
        self.assertIn("create_algo", revealed)
        self.assertEqual(tool_defs[0]["function"]["parameters"], schema)

    async def test_get_positions_prompt_completes_in_two_llm_calls(self):
        call_count = 0
        recorded_messages = []
        recorded_tools = []

        async def fake_llm(**kwargs):
            nonlocal call_count
            call_count += 1
            recorded_messages.append(kwargs.get("messages"))
            recorded_tools.append(kwargs.get("tools") or [])
            if call_count == 1:
                return SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            finish_reason="tool_calls",
                            message=SimpleNamespace(
                                role="assistant",
                                content=None,
                                tool_calls=[
                                    SimpleNamespace(
                                        id="call-pos-1",
                                        function=SimpleNamespace(
                                            name="get_positions",
                                            arguments="{}",
                                        ),
                                    )
                                ],
                            ),
                        )
                    ]
                )
            else:
                return SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            finish_reason="stop",
                            message=SimpleNamespace(
                                role="assistant",
                                content=json.dumps({
                                    "message": "You have 1 open position: AAPL.",
                                    "data": {"positions": [{"symbol": "AAPL"}]},
                                }),
                                tool_calls=None,
                            ),
                        )
                    ]
                )

        source_tools = [{
            "name": "get_positions",
            "description": "Get normalized open positions.",
            "inputSchema": {"type": "object", "properties": {}},
        }]

        timer = engine_brain.EvaluationTimer("chat")
        with (
            patch("builtins.print"),
            patch.object(engine_brain, "schedule_summary_update"),
            patch.object(engine_brain, "get_agent_settings", new=AsyncMock(return_value={
                "model": "test-model",
                "llm_api_key": "test-key",
            })),
            patch.object(engine_brain, "prepare_chat_session", new=AsyncMock(return_value={
                "session_id": "test-session",
                "chat_summary": None,
            })),
            patch.object(engine_brain, "get_recent_chat_exchanges", new=AsyncMock(return_value=[])),
            patch.object(engine_brain, "begin_chat_turn", new=AsyncMock(return_value={"turn_id": "t1"})),
            patch.object(engine_brain, "complete_chat_turn", new=AsyncMock()),
            patch.object(engine_brain, "fail_chat_turn", new=AsyncMock()),
            patch.object(engine_brain, "append_system_log", new=AsyncMock()),
            patch.object(engine_brain, "call_gogi_tool", new=AsyncMock(return_value='{"positions": [{"symbol": "AAPL"}]}')),
            patch.object(
                engine_brain.httpx,
                "AsyncClient",
                side_effect=lambda timeout: FakeMcpClient(source_tools),
            ),
            patch.object(engine_brain.litellm, "acompletion", side_effect=fake_llm),
        ):
            res = await engine_brain._process_chat_turn(
                "agent-1",
                "session-1",
                "get all open positions across all brokers",
                timer,
            )

        self.assertEqual(call_count, 2)
        self.assertIn("AAPL", res["reply"]["message"])
        # Check that reveal_tool_schema was dropped because every tool has real parameters.properties
        sent_tools = [t["function"]["name"] for t in recorded_tools[0]] if recorded_tools else []
        self.assertNotIn("reveal_tool_schema", sent_tools)
        # Check that the system prompt contained the visible-schema rule
        system_prompt_content = recorded_messages[0][0]["content"][0]["text"]
        self.assertIn(
            "If a tool's `parameters` already contains a `properties` field, its schema is visible — call the tool directly and never call `reveal_tool_schema` for it.",
            system_prompt_content,
        )

    def test_filter_tools_for_llm_conditionally_drops_or_keeps_reveal_tool_schema(self):
        visible_tools = [
            {"function": {"name": "get_policy", "parameters": {"type": "object", "properties": {}}}},
            {"function": {"name": "get_positions", "parameters": {"type": "object", "properties": {}}}},
            {"function": {"name": "reveal_tool_schema", "parameters": {"type": "object", "properties": {}}}},
        ]
        filtered = engine_brain.filter_tools_for_llm(visible_tools)
        filtered_names = [t["function"]["name"] for t in filtered]
        self.assertNotIn("reveal_tool_schema", filtered_names)
        self.assertEqual(filtered_names, ["get_policy", "get_positions"])

        hidden_tools = [
            {"function": {"name": "create_algo", "parameters": {"type": "object", "additionalProperties": True}}},
            {"function": {"name": "get_positions", "parameters": {"type": "object", "properties": {}}}},
            {"function": {"name": "reveal_tool_schema", "parameters": {"type": "object", "properties": {}}}},
        ]
        kept = engine_brain.filter_tools_for_llm(hidden_tools)
        kept_names = [t["function"]["name"] for t in kept]
        self.assertIn("reveal_tool_schema", kept_names)

    async def test_get_policy_prompt_completes_in_two_llm_calls_with_no_reveal_tool(self):
        call_count = 0
        recorded_tools = []

        async def fake_llm(**kwargs):
            nonlocal call_count
            call_count += 1
            recorded_tools.append(kwargs.get("tools") or [])
            if call_count == 1:
                return SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            finish_reason="tool_calls",
                            message=SimpleNamespace(
                                role="assistant",
                                content=None,
                                tool_calls=[
                                    SimpleNamespace(
                                        id="call-pol-1",
                                        function=SimpleNamespace(
                                            name="get_policy",
                                            arguments="{}",
                                        ),
                                    )
                                ],
                            ),
                        )
                    ]
                )
            else:
                return SimpleNamespace(
                    choices=[
                        SimpleNamespace(
                            finish_reason="stop",
                            message=SimpleNamespace(
                                role="assistant",
                                content=json.dumps({
                                    "message": "Policy limits: max daily loss $500.",
                                    "data": {"policy": {"max_daily_loss": 500}},
                                }),
                                tool_calls=None,
                            ),
                        )
                    ]
                )

        source_tools = [{
            "name": "get_policy",
            "description": "Get policy limits.",
            "inputSchema": {"type": "object", "properties": {}},
        }]

        timer = engine_brain.EvaluationTimer("chat")
        with (
            patch("builtins.print"),
            patch.object(engine_brain, "schedule_summary_update"),
            patch.object(engine_brain, "get_agent_settings", new=AsyncMock(return_value={
                "model": "test-model",
                "llm_api_key": "test-key",
            })),
            patch.object(engine_brain, "prepare_chat_session", new=AsyncMock(return_value={
                "session_id": "test-session",
                "chat_summary": None,
            })),
            patch.object(engine_brain, "get_recent_chat_exchanges", new=AsyncMock(return_value=[])),
            patch.object(engine_brain, "begin_chat_turn", new=AsyncMock(return_value={"turn_id": "t1"})),
            patch.object(engine_brain, "complete_chat_turn", new=AsyncMock()),
            patch.object(engine_brain, "fail_chat_turn", new=AsyncMock()),
            patch.object(engine_brain, "append_system_log", new=AsyncMock()),
            patch.object(engine_brain, "call_gogi_tool", new=AsyncMock(return_value='{"policy": {"max_daily_loss": 500}}')),
            patch.object(
                engine_brain.httpx,
                "AsyncClient",
                side_effect=lambda timeout: FakeMcpClient(source_tools),
            ),
            patch.object(engine_brain.litellm, "acompletion", side_effect=fake_llm),
        ):
            res = await engine_brain._process_chat_turn(
                "agent-1",
                "session-1",
                "what are my policies with this agent?",
                timer,
            )

        self.assertEqual(call_count, 2)
        self.assertIn("max daily loss $500", res["reply"]["message"])
        # reveal_tool_schema must be completely absent from tools sent to LLM
        tool_names = [t["function"]["name"] for t in recorded_tools[0]]
        self.assertNotIn("reveal_tool_schema", tool_names)
        self.assertIn("get_policy", tool_names)


class ChatSchemaMigrationTests(unittest.TestCase):
    def test_postgres_schema_has_idempotent_legacy_turn_backfill(self):
        self.assertIn("ADD COLUMN IF NOT EXISTS chat_summary", db.SCHEMA_SQL)
        self.assertIn("ADD COLUMN IF NOT EXISTS turn_id", db.SCHEMA_SQL)
        self.assertIn("SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END)", db.SCHEMA_SQL)
        self.assertIn("ALTER COLUMN turn_id SET NOT NULL", db.SCHEMA_SQL)
        self.assertIn("idx_chat_messages_session_seq_unique", db.SCHEMA_SQL)


class ContextBuildBenchmarkTests(unittest.TestCase):
    def test_benchmark_context_assembly_for_1000_stored_messages(self):
        stored = []
        for turn_number in range(1, 501):
            stored.extend(make_turn(turn_number, turn_number * 2))
        started = time.perf_counter()
        window = engine_brain.select_last_complete_exchanges(stored[-6:])
        messages = engine_brain.build_chat_messages(
            "system", "summary", window, "new prompt"
        )
        elapsed_ms = (time.perf_counter() - started) * 1000

        self.assertEqual(len(messages), 9)
        self.assertLess(elapsed_ms, 25)
        print(f"1000-message context assembly: {elapsed_ms:.3f} ms (window selection + payload build)")


if __name__ == "__main__":
    unittest.main()
