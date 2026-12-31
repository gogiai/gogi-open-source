import json
import asyncio
import httpx
import datetime
import re
import litellm
import os
from typing import Any, Optional, Set
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.interval import IntervalTrigger
#algo_scheduler.py
from eval.timing import EvaluationTimer
from execution_queue import agent_execution_queue
from storage import (
    get_all_rules,
    append_system_log,
    append_action,
    update_latest_tape,
    get_agent_settings,
    get_recent_strategy_actions,
    deactivate_expired_rule,
    delete_rule,
    ID_TO_NAME,
    normalize_agent_id,
)
from engine_brain import (
    call_gogi_tool,
    fetch_gogi_tools,
    log_llm_tool_response,
    logged_llm_completion,
    normalize_model,
)

scheduler = AsyncIOScheduler()
_validator_tasks: Set[asyncio.Task] = set()

VALIDATOR_URL = os.getenv("VALIDATOR_URL", "http://127.0.0.1:8000").rstrip("/")


def summarize_execution_response(raw_response: str) -> str:
    try:
        outer = json.loads(raw_response)
    except (TypeError, json.JSONDecodeError):
        return json.dumps({"message": str(raw_response)[:1000]}, ensure_ascii=False)

    if not isinstance(outer, dict):
        return json.dumps({"message": "Execute Trade returned an unexpected response."})

    if isinstance(outer.get("error"), dict):
        error = outer["error"]
        return json.dumps({
            key: error[key]
            for key in ("code", "message")
            if key in error
        }, ensure_ascii=False)

    result = outer.get("result")
    if not isinstance(result, dict):
        return json.dumps({"message": "Execute Trade returned no result."})

    response_data = None
    content = result.get("content")
    for item in content if isinstance(content, list) else []:
        if not isinstance(item, dict) or not isinstance(item.get("text"), str):
            continue
        text = item["text"]
        try:
            response_data = json.loads(text)
        except json.JSONDecodeError:
            response_data = {"message": text}
        break

    if not isinstance(response_data, dict):
        response_data = {"message": str(response_data or "No execution details returned.")}

    response_fields = (
        "id",
        "symbol",
        "side",
        "quantity",
        "filled_qty",
        "price",
        "execution_price",
        "total_value",
        "status",
        "reject_reason",
        "rejection_reason",
        "error",
        "error_message",
        "message",
        "success",
        "order_id",
        "filled_at",
        "broker_name",
    )
    summary = {
        key: response_data[key]
        for key in response_fields
        if key in response_data
    }
    if not summary:
        message = response_data.get("message") or response_data.get("error")
        summary = {
            "message": str(message)[:1000]
            if message
            else "Execution tool returned no standard status fields."
        }
    if result.get("isError"):
        summary["isError"] = True
    return json.dumps(summary, ensure_ascii=False)


def parse_gogi_mcp_response(raw_text: str) -> dict:
    try:
        if not raw_text or not raw_text.strip():
            return {}
        outer = json.loads(raw_text)
        if "result" not in outer:
            print(f"[Scheduler] Gogi returned an error: {raw_text[:200]}")
            return {}
        inner_text = outer["result"]["content"][0]["text"]
        return json.loads(inner_text)
    except Exception as e:
        print(f"[Scheduler] Parse error: {e}")
        return {}

def select_rule_indicators(rule: dict, indicators: dict) -> dict:
    if not isinstance(rule, dict) or not isinstance(indicators, dict):
        return {}

    available = {
        str(name).strip().lower(): name
        for name in indicators
        if isinstance(name, str) and name.strip()
    }
    indicator_types = {
        name.split("_", 1)[0]
        for name in available
        if "_" in name
    }
    requested = set()
    broad_types = set()
    specific_types = set()

    def period_name(value):
        if isinstance(value, bool) or value is None:
            return None
        if isinstance(value, (int, float)):
            return str(int(value)) if float(value).is_integer() else None
        value = str(value).strip()
        return value if re.fullmatch(r"\d+", value) else None

    def add_indicator(name, period=None):
        token = re.sub(r"[^a-z0-9_]+", "_", str(name).strip().lower()).strip("_")
        if not token:
            return
        if token in available:
            requested.add(token)
            specific_types.add(token.split("_", 1)[0])
            return
        if token not in indicator_types:
            return
        normalized_period = period_name(period)
        if normalized_period:
            requested.add(f"{token}_{normalized_period}")
            specific_types.add(token)
        else:
            broad_types.add(token)

    def collect(node):
        if isinstance(node, dict):
            descriptor = node.get("indicator") or node.get("indicator_type")
            if not descriptor:
                candidate = node.get("type")
                if isinstance(candidate, str) and candidate.strip().lower() in indicator_types:
                    descriptor = candidate
            if isinstance(descriptor, str):
                add_indicator(descriptor, node.get("period"))

            for key, value in node.items():
                normalized_key = str(key).strip().lower()
                if normalized_key in available:
                    requested.add(normalized_key)
                    specific_types.add(normalized_key.split("_", 1)[0])

                if normalized_key in {
                    "field", "indicator_key", "market_data_key", "metric", "key"
                } and isinstance(value, str):
                    field_name = value.strip().lower()
                    if field_name in available:
                        requested.add(field_name)
                        specific_types.add(field_name.split("_", 1)[0])

                match = re.fullmatch(r"(?:fast|slow)_(.+)", normalized_key)
                if match and match.group(1) in indicator_types:
                    indicator_type = match.group(1)
                    period = value
                    if isinstance(value, dict):
                        nested_type = value.get("type")
                        if isinstance(nested_type, str) and nested_type.strip().lower() in indicator_types:
                            indicator_type = nested_type.strip().lower()
                        period = value.get("period")
                    add_indicator(indicator_type, period)
                elif normalized_key in indicator_types and isinstance(value, (int, float, str)):
                    add_indicator(normalized_key, value)

                collect(value)
        elif isinstance(node, list):
            for value in node:
                collect(value)

    collect(rule)
    for indicator_type in broad_types - specific_types:
        requested.update(
            name for name in available
            if name.startswith(f"{indicator_type}_")
        )

    return {
        original_name: indicators[original_name]
        for normalized_name, original_name in available.items()
        if normalized_name in requested
    }


def _normalize_timeframe(value: Any) -> str:
    normalized = re.sub(r"[^a-z0-9]", "", str(value).strip().lower())
    return {
        "1": "1m",
        "1m": "1m",
        "1min": "1m",
        "1minute": "1m",
        "5": "5m",
        "5m": "5m",
        "5min": "5m",
        "5minute": "5m",
        "15": "15m",
        "15m": "15m",
        "15min": "15m",
        "15minute": "15m",
        "30": "30m",
        "30m": "30m",
        "30min": "30m",
        "30minute": "30m",
        "60m": "1h",
        "1h": "1h",
        "1hour": "1h",
        "240m": "4h",
        "4h": "4h",
        "4hour": "4h",
        "1d": "1d",
        "1day": "1d",
        "daily": "1d",
        "1w": "1w",
        "1week": "1w",
        "weekly": "1w",
    }.get(normalized, normalized)


def get_available_market_indicators(market_data: dict, timeframe: str) -> dict:
    indicators = market_data.get("indicators")
    available = dict(indicators) if isinstance(indicators, dict) else {}

    indicators_by_timeframe = market_data.get("indicators_by_timeframe")
    if not isinstance(indicators_by_timeframe, dict):
        return available

    target_timeframe = _normalize_timeframe(timeframe)
    for data_timeframe, values in indicators_by_timeframe.items():
        if (
            _normalize_timeframe(data_timeframe) == target_timeframe
            and isinstance(values, dict)
        ):
            available.update(values)
            break
    return available


def rule_requires_indicators(rule: Any) -> bool:
    serialized_rule = json.dumps(rule, default=str).lower()
    if re.search(
        r'"(?:indicator|indicators|indicator_type|market_indicator|market_indicators)"\s*:',
        serialized_rule,
    ):
        return True
    return bool(
        re.search(
            r"(?<![a-z0-9])(?:ema|sma|wma|dema|tema|rsi|macd|adx|atr|"
            r"stoch(?:astic)?|cci|obv|mfi|vwap|bollinger(?:[\s_]+bands?)?)"
            r"(?![a-z0-9])|"
            r"(?<![a-z0-9])(?:exponential|simple|weighted)[\s_]+moving[\s_]+average"
            r"(?![a-z0-9])|"
            r"(?<![a-z0-9])relative[\s_]+strength[\s_]+index(?![a-z0-9])|"
            r"(?<![a-z0-9])moving[\s_]+average[\s_]+convergence[\s_]+divergence"
            r"(?![a-z0-9])",
            serialized_rule,
        )
    )


def is_strategy_expired(expires_at: Any) -> bool:
    if expires_at is None:
        return False
    if isinstance(expires_at, str):
        expires_at = datetime.datetime.fromisoformat(
            expires_at.replace("Z", "+00:00")
        )
    if not isinstance(expires_at, datetime.datetime):
        raise TypeError("Strategy expires_at must be a datetime or ISO timestamp.")
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=datetime.timezone.utc)
    return expires_at <= datetime.datetime.now(datetime.timezone.utc)


def get_matching_positions(positions_data: dict, symbol: str, broker_id: str) -> list:
    positions = positions_data.get("positions", [])
    clean_symbol = symbol.replace("/", "").replace("-", "").upper()
    clean_broker_id = str(broker_id).strip()
    matches = []

    for p in positions:
        if not isinstance(p, dict):
            continue
        pos_sym = str(p.get("symbol", "")).replace("/", "").replace("-", "").upper()
        if pos_sym != clean_symbol:
            continue

        pos_broker = p.get("broker_account_id", p.get("account_ref"))
        if pos_broker is None or str(pos_broker).strip() != clean_broker_id:
            continue

        matches.append(p)

    return matches


def has_open_position(positions_data: dict, symbol: str, broker_id: str) -> bool:
    return bool(get_matching_positions(positions_data, symbol, broker_id))


def parse_wakeup_decision(final_text: str) -> tuple[Optional[str], Optional[str]]:
    if not isinstance(final_text, str) or not final_text.strip():
        return None, None

    decoder = json.JSONDecoder()
    for index, character in enumerate(final_text):
        if character != "{":
            continue
        try:
            data, _ = decoder.raw_decode(final_text[index:])
        except json.JSONDecodeError:
            continue
        if not isinstance(data, dict):
            continue

        decision = str(data.get("decision", "")).strip().upper()
        if decision not in {"BUY", "SELL", "WAIT"}:
            continue
        reason = str(data.get("reason", "")).strip()
        return decision, reason or None

    decision_match = re.search(
        r'"decision"\s*:\s*"([^"]+)"',
        final_text,
        re.IGNORECASE,
    )
    reason_match = re.search(
        r'"reason"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"',
        final_text,
        re.IGNORECASE,
    )
    if not decision_match:
        return None, None

    decision = decision_match.group(1).strip().upper()
    if decision not in {"BUY", "SELL", "WAIT"}:
        return None, None
    reason = reason_match.group(1).strip() if reason_match else None
    return decision, reason


def reconcile_wakeup_decision(
    decision: Optional[str],
    *,
    executed_actions: list[str],
) -> Optional[str]:
    if executed_actions:
        return executed_actions[-1]
    return decision if decision in {"BUY", "SELL", "WAIT"} else None


def apply_configured_trade_amount(
    args: dict,
    execution_rules: dict,
    side: str,
    tool_schema: dict,
) -> tuple[dict, Optional[str]]:
    if execution_rules.get("mode") != "user_defined_amounts":
        return args, None

    side_rules = execution_rules.get(side, {})
    if not isinstance(side_rules, dict):
        return args, f"No configured {side.upper()} amount is available; order was not sent."

    amount = side_rules.get("amount")
    amount_unit = str(side_rules.get("amount_unit", "")).strip().lower()
    if not isinstance(amount, (int, float)) or isinstance(amount, bool) or amount <= 0:
        return args, f"No valid configured {side.upper()} amount is available; order was not sent."

    if amount_unit == "quantity":
        candidates = ("quantity", "qty", "size", "units", "amount")
    elif amount_unit == "notional":
        candidates = ("notional", "amount", "quote_amount", "order_value")
    else:
        return args, f"The configured {side.upper()} amount unit is invalid; order was not sent."

    properties = tool_schema.get("function", {}).get("parameters", {}).get("properties", {})
    amount_key = next((name for name in candidates if name in properties), None)
    if amount_key is None:
        return args, (
            f"Configured {side.upper()} {amount_unit} amount cannot be represented by "
            "the Execute Trade tool schema; order was not sent."
        )

    updated_args = dict(args)
    for key in ("quantity", "qty", "size", "units", "notional", "amount", "quote_amount", "order_value"):
        if key != amount_key:
            updated_args.pop(key, None)
    updated_args[amount_key] = amount
    return updated_args, None


def normalize_tool_call_message(message: Any) -> dict:
    tool_calls = getattr(message, "tool_calls", None)
    normalized_calls = []
    for tool_call in tool_calls or []:
        function = getattr(tool_call, "function", None)
        normalized_calls.append(
            {
                "id": getattr(tool_call, "id", None),
                "type": getattr(tool_call, "type", "function"),
                "function": {
                    "name": getattr(function, "name", None),
                    "arguments": getattr(function, "arguments", "{}"),
                },
            }
        )
    return {
        "role": getattr(message, "role", "assistant"),
        "content": getattr(message, "content", None),
        "tool_calls": normalized_calls,
    }


async def ping_validator(agent_id: str, symbol: str, price: float, market_type: str = "crypto"):
    clean_symbol = symbol.upper()
    if market_type == "crypto" and clean_symbol.endswith("USD") and clean_symbol not in ["XAUUSD", "XAGUSD"]:
        clean_symbol = clean_symbol[:-3]

    async with httpx.AsyncClient() as http:
        try:
            res = await http.post(f"{VALIDATOR_URL}/api/validate", json={
                "agent_id": agent_id, "action": "compare", "symbol": clean_symbol,
                "market_type": market_type, "price": price, "gogi_price": price,
                "gogi_chart_price": price, "trend": "up"
            }, timeout=60)
            res.raise_for_status()
            return res.json()
        except Exception as e:
            print(f"[Scheduler] Validator error: {e}")
            return None


def schedule_validator(agent_id: str, symbol: str, price: float, market_type: str = "crypto"):
    task = asyncio.create_task(ping_validator(agent_id, symbol, price, market_type))
    _validator_tasks.add(task)
    task.add_done_callback(_validator_tasks.discard)
    return task

async def execute_symbol_check(agent_id: str, symbol: str):
    timer = EvaluationTimer("wake", agent_id=agent_id)
    try:
        async with agent_execution_queue(normalize_agent_id(agent_id)):
            await _execute_symbol_check(agent_id, symbol, timer)
    finally:
        timer.print_summary()


async def _execute_symbol_check(agent_id: str, symbol: str, timer: EvaluationTimer):
    with timer.phase("rules_db"):
        rules = await get_all_rules()
    key = f"{agent_id}_{symbol.upper()}"
    if key not in rules:
        alt_key = f"{ID_TO_NAME.get(agent_id, agent_id)}_{symbol.upper()}"
        if alt_key in rules:
            key = alt_key
        else:
            return 
        
    rule_config = rules[key]
    rule = rule_config.get("rule", {})
    strategy_id = rule_config.get("id")
    expires_at = rule_config.get("expires_at")

    # Strategy name resolution with clean identifier for ANY strategy
    def resolve_strategy_name(r: dict, rc: dict) -> str:
        for k in ["strategy_name", "strategy_type", "strategy", "name", "title", "type"]:
            v = r.get(k)
            if v and isinstance(v, str) and v.strip() and v.strip().lower() != "ema crossover":
                return v.strip()
        ind = r.get("indicator")
        if ind and isinstance(ind, str) and ind.strip():
            period = r.get("period", "")
            return f"{ind.strip().upper()}_{period}".rstrip("_")
        fast = r.get("indicator_fast")
        slow = r.get("indicator_slow")
        if fast and slow:
            f_name = fast if isinstance(fast, str) else f"{fast.get('type', 'MA')}_{fast.get('period', '')}"
            s_name = slow if isinstance(slow, str) else f"{slow.get('type', 'MA')}_{slow.get('period', '')}"
            return f"{f_name}_{s_name}_CROSSOVER"
        for k in ["strategy_name", "strategy_type", "strategy", "name"]:
            v = rc.get(k)
            if v and isinstance(v, str) and v.strip() and v.strip().lower() != "ema crossover":
                return v.strip()
        cond_str = json.dumps(r).upper()
        if "RSI" in cond_str:
            return "RSI_OVERSOLD_OVERBOUGHT" if ("30" in cond_str or "70" in cond_str) else "RSI_STRATEGY"
        if "MACD" in cond_str:
            return "MACD_CROSSOVER"
        if "SMA" in cond_str:
            return "SMA_CROSSOVER"
        if "EMA" in cond_str:
            return "EMA_CROSSOVER"
        return r.get("strategy_name") or rc.get("strategy_name") or "STRATEGY"

    strategy_clean = resolve_strategy_name(rule, rule_config).replace("/", "_").replace("-", "_").replace(" ", "_").upper()
    raw_tf = str(rule_config.get("timeframe", "15m")).lower().strip()

    if is_strategy_expired(expires_at):
        await deactivate_expired_rule(agent_id, symbol)
        await delete_rule(agent_id, symbol)
        if scheduler.get_job(f"job_{key}"):
            scheduler.remove_job(f"job_{key}")
        reason = f"Strategy duration expired at {expires_at.isoformat() if hasattr(expires_at, 'isoformat') else expires_at}. Execution halted and strategy deleted."
        with timer.phase("action_db"):
            await append_action(
                agent_id,
                strategy_id=strategy_id,
                strategy_name=strategy_clean,
                decision="WAIT",
                reason=reason,
                symbol=symbol,
                timeframe=raw_tf,
                position_state="Flat",
            )
        await append_system_log(
            agent_id,
            f"Strategy {strategy_id} for {symbol} expired; execution halted, final WAIT logged, and strategy deleted.",
        )
        return
    execution_rules = rule_config.get("execution_rules") or {
        "mode": "continuous_trend",
        "buy": {"condition": "the stored bullish strategy condition", "behavior": "evaluate on every wake-up"},
        "sell": {"condition": "the stored bearish strategy condition", "behavior": "evaluate on every wake-up"},
    }
    if not isinstance(execution_rules, dict):
        print(f"[{symbol}] Invalid execution_rules for strategy {strategy_id}; wake-up skipped.")
        return
    
    # --- EXACT BROKER FOR THIS SPECIFIC STRATEGY ---
    broker_id = str(rule_config.get("broker_account_id", ""))
    market_type = rule_config.get("market_type", "crypto")

    with timer.phase("settings_db"):
        db_settings = await get_agent_settings(agent_id) or {}
    raw_model = db_settings.get("model") or rule_config.get("model", "claude-3-5-sonnet-20241022")
    raw_api_key = db_settings.get("llm_api_key") or rule_config.get("api_key", None)
    gogi_key = db_settings.get("gogi_api_key")
    gogi_mcp_url = db_settings.get("gogi_mcp_url")

    model, api_key = normalize_model(raw_model, raw_api_key)

    # Strategy name resolution with clean identifier for ANY strategy
    def resolve_strategy_name(r: dict, rc: dict) -> str:
        for k in ["strategy_name", "strategy_type", "strategy", "name", "title", "type"]:
            v = r.get(k)
            if v and isinstance(v, str) and v.strip() and v.strip().lower() != "ema crossover":
                return v.strip()
        ind = r.get("indicator")
        if ind and isinstance(ind, str) and ind.strip():
            period = r.get("period", "")
            return f"{ind.strip().upper()}_{period}".rstrip("_")
        fast = r.get("indicator_fast")
        slow = r.get("indicator_slow")
        if fast and slow:
            f_name = fast if isinstance(fast, str) else f"{fast.get('type', 'MA')}_{fast.get('period', '')}"
            s_name = slow if isinstance(slow, str) else f"{slow.get('type', 'MA')}_{slow.get('period', '')}"
            return f"{f_name}_{s_name}_CROSSOVER"
        for k in ["strategy_name", "strategy_type", "strategy", "name"]:
            v = rc.get(k)
            if v and isinstance(v, str) and v.strip() and v.strip().lower() != "ema crossover":
                return v.strip()
        cond_str = json.dumps(r).upper()
        if "RSI" in cond_str:
            return "RSI_OVERSOLD_OVERBOUGHT" if ("30" in cond_str or "70" in cond_str) else "RSI_STRATEGY"
        if "MACD" in cond_str:
            return "MACD_CROSSOVER"
        if "SMA" in cond_str:
            return "SMA_CROSSOVER"
        if "EMA" in cond_str:
            return "EMA_CROSSOVER"
        return r.get("strategy_name") or rc.get("strategy_name") or "STRATEGY"

    strategy_clean = resolve_strategy_name(rule, rule_config).replace("/", "_").replace("-", "_").replace(" ", "_").upper()

    # Timeframe mapping
    raw_tf = str(rule_config.get("timeframe", "15m")).lower().strip()
    TF_ALIASES = {
        "1m": "1min", "1min": "1min", "1": "1min",
        "5m": "5min", "5min": "5min", "5": "5min",
        "15m": "15min", "15min": "15min", "15": "15min",
        "30m": "30min", "30min": "30min", "30": "30min",
        "1h": "1hour", "1hour": "1hour", "60m": "1hour",
        "4h": "4hour", "4hour": "4hour", "240m": "4hour",
        "1d": "1day", "1day": "1day", "daily": "1day",
        "1w": "weekly", "1week": "weekly", "weekly": "weekly",
    }
    gogi_tf = TF_ALIASES.get(raw_tf, "1day")
    
    print(f"\n[{symbol}] Waking up. TF: {gogi_tf} | Locked Broker: {broker_id}")
    now = datetime.datetime.now().strftime("%I:%M:%S %p")
    await append_system_log(
        agent_id,
        f"{now} LLM wake-up triggered | Strategy ID: {strategy_id} | Symbol: {symbol}",
    )
    
    try:
        # 1. Fetch Market Data
        with timer.phase("mcp:get_market_data"):
            raw_mcp = await call_gogi_tool("get_market_data", {
                "symbol": symbol,
                "timeframe": gogi_tf
            }, gogi_key=gogi_key, mcp_url=gogi_mcp_url)
        market_data = parse_gogi_mcp_response(raw_mcp)
        if not market_data: 
            print(f"[{symbol}] No market data returned.")
            return

        price = market_data.get("price")
        indicators = get_available_market_indicators(market_data, gogi_tf)
        selected_indicators = select_rule_indicators(rule, indicators)
        if not selected_indicators and indicators:
            print(
                f"[{symbol}] Rule indicator names did not match feed keys; "
                f"providing all available indicators: {list(indicators)}"
            )
        elif not indicators:
            print(f"[{symbol}] Market data returned no indicators for {gogi_tf}.")
            if rule_requires_indicators(rule):
                reason = (
                    f"WAIT: the strategy requires market indicators, but the {gogi_tf} "
                    "market-data response contained none. No order was submitted."
                )
                await update_latest_tape(agent_id, symbol, price, {}, gogi_tf)
                await append_action(
                    agent_id,
                    strategy_id=strategy_id,
                    strategy_name=strategy_clean,
                    decision="WAIT",
                    reason=reason,
                    symbol=symbol,
                    timeframe=raw_tf,
                    position_state="Unavailable",
                )
                await append_system_log(agent_id, f"{symbol}: {reason}")
                return

        # 2. Fetch Current Positions
        with timer.phase("mcp:get_positions"):
            raw_positions = await call_gogi_tool("get_positions", {}, gogi_key=gogi_key, mcp_url=gogi_mcp_url)
        positions_data = parse_gogi_mcp_response(raw_positions)
        matching_positions = get_matching_positions(positions_data, symbol, broker_id)
        positions_text = json.dumps(matching_positions, indent=2)

        is_long = bool(matching_positions)
        
        print(f"[{symbol}] Price: {price} | Has Open Position: {is_long}")

        # 3. Update UI Tape & Trigger Validator
        with timer.phase("tape_db"):
            await update_latest_tape(agent_id, symbol, price, indicators, gogi_tf)
        
        with timer.phase("validator_send"):
            schedule_validator(agent_id, symbol, price, market_type)
        
        # 4. Wake the LLM
        with timer.phase("mcp_tools_list"):
            gogi_tools = await fetch_gogi_tools(
                ["execute_trade"],
                gogi_key=gogi_key,
                mcp_url=gogi_mcp_url,
            )

        with timer.phase("strategy_decisions_db"):
            recent_actions = await get_recent_strategy_actions(
                agent_id,
                strategy_id,
                limit=3,
            )
        decisions_text = "\n".join(
            f"- Strategy: {action['strategy_name']} | Decision: {action['decision']} | "
            f"Reason: {action['reason']} | "
            f"Symbol: {action['symbol']} | TF: {action['timeframe']} | "
            f"Pos: {action['position_state']}"
            for action in reversed(recent_actions)
        ) or "No previous decisions for this strategy."
        
        prompt = f"""
        You are the Autonomous Trading Execution Agent.
        
        STRATEGY: {strategy_clean}
        SYMBOL: {symbol}
        TIMEFRAME: {raw_tf} (Data feed: {gogi_tf})
        BROKER: {broker_id}
        CURRENT PRICE: ${price}
        
        RULE DEFINITION:
        {json.dumps(rule, indent=2)}

        PERSISTED EXECUTION RULES:
        {json.dumps(execution_rules, indent=2)}
        
        AVAILABLE MARKET INDICATORS:
        {json.dumps(indicators, indent=2)}
        
        MATCHING OPEN POSITION FOR THIS STRATEGY:
        Symbol: {symbol}
        Broker account: {broker_id}
        {positions_text}
        Has matching open position: {"YES" if is_long else "NO"}

        LAST 3 LLM DECISIONS FOR THIS STRATEGY:
        {decisions_text}
        
        Does the CURRENT MARKET DATA match the RULE?
        Retrieve and follow the persisted execution rules above on every wake-up. Evaluate the
        market rule, trend, execution limits, and the matching open positions together.
        Match the indicators referenced by the rule to the available feed keys even if their
        spelling differs (for example EMA 9, EMA(9), and ema_9 refer to the same value).
        Evaluate only the indicators required by this strategy. Do not invent missing values;
        if a required market value is unavailable, choose WAIT and explain what is missing.
        Include the relevant indicator names and values in your reason.
        Only consider the matching open position for this exact symbol and broker account.
        Ignore every other symbol and broker account. Position state is context for the strategy,
        not an automatic prohibition on either side. The broker may reject an order; let the
        Execute Trade tool return that response.
        Choose exactly one decision: BUY, SELL, or WAIT.
        - BUY: The configured bullish BUY condition is met and the execution rules call for
          buying. Call 'execute_trade' with side: buy; in user_defined_amounts mode use the
          configured BUY amount and unit.
        - SELL: The configured bearish SELL condition is met and the execution rules call for
          selling. Call 'execute_trade' with side: sell even if there is no matching open
          position; the broker decides whether the order is executable. In
          user_defined_amounts mode use the configured SELL amount and unit.
        - WAIT: The configured condition is not met or an execution rule/limit calls for waiting.
        Do not call a trade tool for WAIT.
        
        CRITICAL OUTPUT INSTRUCTIONS:
        At the end of your response, you MUST output a JSON block exactly like this:
        {{"decision": "BUY", "reason": "Specific explanation citing indicator values vs rule conditions."}}
        Use "BUY", "SELL", or "WAIT" exactly as the decision value.
        Do not output generic text like "Market indicators evaluate". Explain why the condition was or was not met.
        """
        
        messages = [{"role": "user", "content": prompt}]
        
        llm_call = 1
        with timer.phase(f"llm_call_{llm_call}"):
            response = await logged_llm_completion(
                f"wake_agent_{agent_id}_strategy_{strategy_id}_call_{llm_call}",
                model=model, api_key=api_key, max_tokens=1500, messages=messages, tools=gogi_tools
            )
        timer.record_llm_usage(f"llm_call_{llm_call}", response)

        # 6. Handle tool execution with the strategy's configured rules.
        max_iterations = 1
        iteration = 0
        executed_actions = []
        execution_block_reasons = []
        while response.choices[0].finish_reason == "tool_calls" and iteration < max_iterations:
            iteration += 1
            message = response.choices[0].message
            messages.append(normalize_tool_call_message(message))
            
            for tool_call in message.tool_calls:
                func_name = tool_call.function.name
                func_args = json.loads(tool_call.function.arguments)
                
                print(f"[{symbol}] ⚡ LLM requested tool: {func_name}")
                result_content = ""

                with timer.phase(f"tool:{func_name}"):
                    await append_system_log(
                        agent_id,
                        f"Tool called during LLM wake-up: {func_name} | "
                        f"Strategy ID: {strategy_id} | Symbol: {symbol}",
                    )
                    if func_name == "execute_trade":
                        if is_strategy_expired(expires_at):
                            await deactivate_expired_rule(agent_id, symbol)
                            await delete_rule(agent_id, symbol)
                            if scheduler.get_job(f"job_{key}"):
                                scheduler.remove_job(f"job_{key}")
                            reason = f"Strategy duration expired at {expires_at.isoformat() if hasattr(expires_at, 'isoformat') else expires_at}. Trade aborted and strategy deleted."
                            with timer.phase("action_db"):
                                await append_action(
                                    agent_id,
                                    strategy_id=strategy_id,
                                    strategy_name=strategy_clean,
                                    decision="WAIT",
                                    reason=reason,
                                    symbol=symbol,
                                    timeframe=raw_tf,
                                    position_state="Long" if is_long else "Flat",
                                )
                            await append_system_log(
                                agent_id,
                                f"Strategy {strategy_id} for {symbol} expired before order submission; trade aborted and strategy deleted.",
                            )
                            return
                        func_args["broker_account_id"] = broker_id
                        func_args["symbol"] = symbol.upper()
                        side = str(func_args.get("side", "")).strip().lower()
                        if side not in {"buy", "sell"}:
                            result_content = "Execution not sent: Execute Trade requires side 'buy' or 'sell'."
                            execution_block_reasons.append(result_content)
                        else:
                            tool_schema = next(
                                (
                                    tool for tool in gogi_tools
                                    if tool.get("function", {}).get("name") == "execute_trade"
                                ),
                                {},
                            )
                            func_args, amount_error = apply_configured_trade_amount(
                                func_args, execution_rules, side, tool_schema
                            )
                            if amount_error:
                                result_content = amount_error
                                execution_block_reasons.append(amount_error)
                            else:
                                print(f"[{symbol}] Sending {side.upper()} request to broker {broker_id}.")
                                with timer.phase(f"mcp_call:{func_name}"):
                                    raw_result = await call_gogi_tool(
                                        func_name, func_args, gogi_key=gogi_key, mcp_url=gogi_mcp_url
                                    )
                                executed_actions.append(side.upper())
                                result_content = summarize_execution_response(raw_result)

                    else:
                        # Other tools (like log_event) pass through directly
                        with timer.phase(f"mcp_call:{func_name}"):
                            result_content = await call_gogi_tool(func_name, func_args, gogi_key=gogi_key, mcp_url=gogi_mcp_url)

                messages.append({
                    "role": "tool",
                    "tool_call_id": tool_call.id,
                    "name": func_name,
                    "content": str(result_content)
                })
                log_llm_tool_response(
                    f"wake_agent_{agent_id}_strategy_{strategy_id}_call_1",
                    func_name,
                    tool_call.id,
                    str(result_content),
                )

            if executed_actions:
                break

        # A broker order attempt always gets a separate post-execution LLM verdict.
        if executed_actions:
            decision_hint = executed_actions[-1]
            messages.append(
                {
                    "role": "user",
                    "content": (
                        "This is the mandatory final verdict after the Execute Trade tool "
                        f"returned for a {decision_hint} request. Review its tool result. "
                        "Respond with one JSON object only: "
                        '{"decision":"BUY|SELL|WAIT","reason":"..."} '
                        f'The decision must be "{decision_hint}", because that order was '
                        "attempted. In the reason, explain the strategy signal and what the "
                        "broker reported (filled, partially filled, rejected, or errored). "
                        "Do not claim success unless the tool result confirms it. Do not copy "
                        "raw JSON or unrelated metadata."
                    ),
                }
            )
            llm_call += 1
            with timer.phase(f"llm_call_{llm_call}"):
                response = await logged_llm_completion(
                    f"wake_agent_{agent_id}_strategy_{strategy_id}_call_{llm_call}",
                    model=model,
                    api_key=api_key,
                    max_tokens=500,
                    messages=messages,
                    response_format={"type": "json_object"},
                )
            timer.record_llm_usage(f"llm_call_{llm_call}", response)
            final_text = response.choices[0].message.content or ""
            decision, reason = parse_wakeup_decision(final_text)
            if not reason:
                reason = final_text.strip() or (
                    f"The {decision_hint} order was sent, but the final LLM reason was unavailable."
                )
            decision = reconcile_wakeup_decision(
                decision,
                executed_actions=executed_actions,
            )
        else:
            final_text = response.choices[0].message.content or ""
            decision, reason = parse_wakeup_decision(final_text)
            if execution_block_reasons:
                decision = "WAIT"
                reason = "WAIT: " + "; ".join(execution_block_reasons)
            elif not decision:
                decision = "WAIT"
                reason = final_text.strip() or (
                    "WAIT: no valid trade decision was returned; no order was submitted."
                )
            elif not reason:
                reason = final_text.strip() or "No additional reason was returned."

        if not decision:
            print(f"[{symbol}] LLM output did not include a valid decision; decision was not logged.")
            print(f"[{symbol}] LLM response: {final_text[:1000]}")
            return

        if not reason and executed_actions:
            reason = final_text.strip() or f"Executed {executed_actions[-1]} after the strategy conditions were met."
        if not reason:
            reason = final_text.strip()
        if not reason:
            print(f"[{symbol}] LLM returned no decision output; decision was not logged.")
            return

        print(f"[{symbol}] {reason}")
        with timer.phase("action_db"):
            await append_action(
                agent_id,
                strategy_id=strategy_id,
                strategy_name=strategy_clean,
                decision=decision,
                reason=reason,
                symbol=symbol,
                timeframe=raw_tf,
                position_state="Long" if is_long else "Flat",
            )

    except Exception as e:
        print(f"[{symbol}] Check failed: {e}")

async def sync_scheduler_with_rules():
    rules = await get_all_rules()
    scheduler.remove_all_jobs()
    
    for key, config in rules.items():
        if is_strategy_expired(config.get("expires_at")):
            await deactivate_expired_rule(config.get("agent_id"), config.get("symbol"))
            await delete_rule(config.get("agent_id"), config.get("symbol"))
            continue
        if "_" not in key:
            continue
        agent_id = config.get("agent_id")
        if not agent_id:
            agent_id, symbol = key.rsplit("_", 1)
        else:
            symbol = config.get("symbol", key.rsplit("_", 1)[1])
        seconds = config.get("check_interval_seconds", 60) 
        
        scheduler.add_job(
            execute_symbol_check,
            trigger=IntervalTrigger(seconds=seconds),
            args=[agent_id, symbol],
            id=f"job_{key}",
            replace_existing=True
        )
    print(f"[Scheduler] Synced {len(scheduler.get_jobs())} active rules.")