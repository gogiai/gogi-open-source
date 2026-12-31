import asyncio
import json
import time
from typing import Optional

import asyncpg

_state_db = {}
_pool: Optional[asyncpg.Pool] = None
_database_url: Optional[str] = None
_server_url: Optional[str] = None

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS research_agent_settings (
  agent_id text PRIMARY KEY,
  name text NOT NULL,
  server_url text,
  db_url text NOT NULL,
  model text NOT NULL DEFAULT '',
  llm_api_key text NOT NULL DEFAULT '',
  gogi_api_key text NOT NULL DEFAULT '',
  gogi_mcp_url text NOT NULL DEFAULT '',
  tokens integer NOT NULL DEFAULT 1024,
  updated_at timestamptz DEFAULT now()
);
ALTER TABLE research_agent_settings
  ADD COLUMN IF NOT EXISTS model text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS llm_api_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gogi_api_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS gogi_mcp_url text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS tokens integer NOT NULL DEFAULT 1024;
CREATE TABLE IF NOT EXISTS research_price_snapshots (
  id bigserial PRIMARY KEY,
  symbol text NOT NULL,
  asset_type text NOT NULL,
  prices jsonb NOT NULL DEFAULT '{}'::jsonb,
  observed_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_research_price_symbol ON research_price_snapshots(symbol, observed_at DESC);
CREATE TABLE IF NOT EXISTS research_provider_health (
  provider text PRIMARY KEY,
  status text,
  reconnects integer DEFAULT 0,
  messages_received integer DEFAULT 0,
  last_message_time double precision,
  subscribed_symbols jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS research_logs (
  id bigserial PRIMARY KEY,
  level text NOT NULL,
  message text NOT NULL,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_research_logs_created ON research_logs(created_at DESC);
"""


def mask_dsn(db_url: str) -> str:
    try:
        from urllib.parse import urlsplit, urlunsplit
        parts = urlsplit(db_url)
        if parts.password:
            host = parts.hostname or ""
            port = f":{parts.port}" if parts.port else ""
            netloc = f"{parts.username or ''}:***@{host}{port}"
            return urlunsplit(parts._replace(netloc=netloc))
    except Exception:
        pass
    return db_url


async def configure(database_url: str, server_url: str = "", agent_id: str = "1", name: str = "Research") -> asyncpg.Pool:
    global _pool, _database_url, _server_url
    database_url = database_url.strip()
    if not database_url:
        raise RuntimeError("db_url is required")
    if _pool is not None and _database_url == database_url:
        return _pool
    if _pool is not None:
        await _pool.close()
    pool = await asyncpg.create_pool(dsn=database_url, min_size=1, max_size=5)
    await pool.execute(SCHEMA_SQL)
    await pool.execute(
        """
        INSERT INTO research_agent_settings (agent_id, name, server_url, db_url, updated_at)
        VALUES ($1, $2, $3, $4, now())
        ON CONFLICT (agent_id) DO UPDATE SET
          name = EXCLUDED.name,
          server_url = EXCLUDED.server_url,
          db_url = EXCLUDED.db_url,
          updated_at = now()
        """,
        agent_id, name, server_url.strip(), database_url,
    )
    _pool = pool
    _database_url = database_url
    _server_url = server_url.strip()
    return pool


async def get_settings(agent_id: str = "1"):
    if _pool is None:
        return None
    return await _pool.fetchrow(
        "SELECT * FROM research_agent_settings WHERE agent_id = $1",
        agent_id,
    )


def is_configured() -> bool:
    return _database_url is not None


async def update_settings_extra(
    agent_id: str,
    model: str = "",
    llm_api_key: str = "",
    gogi_api_key: str = "",
    gogi_mcp_url: str = "",
    tokens: int = 1024,
):
    if _pool is None:
        raise RuntimeError("Database is not configured")
    await _pool.execute(
        """
        UPDATE research_agent_settings
        SET model = $2,
            llm_api_key = $3,
            gogi_api_key = $4,
            gogi_mcp_url = $5,
            tokens = $6,
            updated_at = now()
        WHERE agent_id = $1
        """,
        agent_id,
        model,
        llm_api_key,
        gogi_api_key,
        gogi_mcp_url,
        tokens,
    )


async def close_pool():
    global _pool, _database_url
    if _pool is not None:
        await _pool.close()
    _pool = None
    _database_url = None


def _schedule(coro):
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(coro)
    except RuntimeError:
        pass

# Enhanced Provider Tracking
_provider_stats = {
    "binance": {
        "status": "disconnected",
        "reconnects": 0,
        "messages_received": 0,
        "last_message_time": None,
        "subscribed_symbols": set() # Using a set for O(1) lookups
    },
    "coinbase": {
        "status": "disconnected",
        "reconnects": 0,
        "messages_received": 0,
        "last_message_time": None,
        "subscribed_symbols": set()
    },
    "finnhub": {
        "status": "disconnected",
        "reconnects": 0,
        "messages_received": 0,
        "last_message_time": None,
        "subscribed_symbols": set()
    },
    "tiingo": {
        "status": "disconnected",
        "reconnects": 0,
        "messages_received": 0,
        "last_message_time": None,
        "subscribed_symbols": set()
    },
    "bayse": {
        "status": "disconnected",
        "reconnects": 0,
        "messages_received": 0,
        "last_message_time": None,
        "subscribed_symbols": set()
    },
}

def save_connection(symbol: str, asset_type: str):
    symbol = symbol.upper()
    if symbol not in _state_db:
        _state_db[symbol] = {
            "type": asset_type,
            "prices": {},
            "timestamp": time.time()
        }
    _schedule(log_connection(symbol, asset_type))

def get_connection(symbol: str):
    return _state_db.get(symbol.upper())

def update_price(symbol: str, provider: str, price: float):
    symbol = symbol.upper()
    if symbol in _state_db and price is not None:
        _state_db[symbol]["prices"][provider] = price
        _state_db[symbol]["timestamp"] = time.time()
        
        # Update Provider Activity Metrics
        if provider in _provider_stats:
            _provider_stats[provider]["messages_received"] += 1
            _provider_stats[provider]["last_message_time"] = time.time()
        _schedule(persist_snapshot(symbol, dict(_state_db[symbol])))
        _schedule(persist_provider_health())

def get_all_active_symbols():
    return list(_state_db.keys())

# --- Provider Health & Tracking ---

def set_provider_status(provider: str, status: str):
    """Set status to 'connected', 'reconnecting', etc."""
    if provider in _provider_stats:
        _provider_stats[provider]["status"] = status
        _schedule(persist_provider_health())

def log_reconnect(provider: str, error_msg: str = None):
    """Increment reconnect counter and log the error."""
    if provider in _provider_stats:
        _provider_stats[provider]["reconnects"] += 1
        _provider_stats[provider]["status"] = f"reconnecting: {error_msg[:30] if error_msg else 'unknown error'}"
        _schedule(persist_provider_health())

def add_subscription(provider: str, symbol: str):
    """Track which symbols we asked this provider for."""
    if provider in _provider_stats:
        _provider_stats[provider]["subscribed_symbols"].add(symbol.upper())
        _schedule(persist_provider_health())

def get_provider_health():
    """Returns a JSON-serializable health report for all providers."""
    now = time.time()
    health_report = {}
    
    for provider, stats in _provider_stats.items():
        # Calculate seconds since last message
        time_since_last = None
        if stats["last_message_time"]:
            time_since_last = round(now - stats["last_message_time"], 1)
            
        # Determine "True" Health
        effective_status = stats["status"]
        if stats["status"] == "connected" and time_since_last and time_since_last > 60:
            effective_status = "zombie (no data in 60s)"

        health_report[provider] = {
            "status": effective_status,
            "reconnects": stats["reconnects"],
            "messages_received": stats["messages_received"],
            "seconds_since_last_tick": time_since_last,
            "subscribed_symbols": list(stats["subscribed_symbols"]) # Convert set to list for JSON
        }
        
    return health_report


async def log_connection(symbol: str, asset_type: str):
    if _pool is None:
        return
    await _pool.execute(
        "INSERT INTO research_logs (level, message) VALUES ('info', $1)",
        f"Subscribing to {symbol} ({asset_type})",
    )


async def persist_snapshot(symbol: str, snapshot: dict):
    if _pool is None:
        return
    await _pool.execute(
        """
        INSERT INTO research_price_snapshots (symbol, asset_type, prices, observed_at)
        VALUES ($1, $2, $3::jsonb, now())
        """,
        symbol, snapshot["type"], json.dumps(snapshot["prices"]),
    )


async def persist_provider_health():
    if _pool is None:
        return
    async with _pool.acquire() as conn:
        async with conn.transaction():
            for provider, stats in _provider_stats.items():
                await conn.execute(
                    """
                    INSERT INTO research_provider_health
                    (provider, status, reconnects, messages_received, last_message_time, subscribed_symbols, updated_at)
                    VALUES ($1, $2, $3, $4, $5, $6::jsonb, now())
                    ON CONFLICT (provider) DO UPDATE SET
                      status = EXCLUDED.status,
                      reconnects = EXCLUDED.reconnects,
                      messages_received = EXCLUDED.messages_received,
                      last_message_time = EXCLUDED.last_message_time,
                      subscribed_symbols = EXCLUDED.subscribed_symbols,
                      updated_at = now()
                    """,
                    provider,
                    stats["status"],
                    stats["reconnects"],
                    stats["messages_received"],
                    stats["last_message_time"],
                    json.dumps(sorted(stats["subscribed_symbols"])),
                )


async def add_log(level: str, message: str):
    if _pool is None:
        return
    await _pool.execute(
        "INSERT INTO research_logs (level, message) VALUES ($1, $2)",
        level, message,
    )


async def get_logs(limit: int = 50):
    if _pool is None:
        return []
    rows = await _pool.fetch(
        "SELECT level, message, created_at FROM research_logs ORDER BY created_at DESC LIMIT $1",
        limit,
    )
    return [
        f"[{row['created_at'].isoformat()}] [{row['level'].upper()}] {row['message']}"
        for row in rows
    ]