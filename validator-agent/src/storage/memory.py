import json
from datetime import datetime
from typing import Dict, List, Optional

import asyncpg

_pool: Optional[asyncpg.Pool] = None
_database_url: Optional[str] = None

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS validator_agent_settings (
  agent_id text PRIMARY KEY,
  name text NOT NULL,
  server_url text,
  db_url text NOT NULL,
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS validator_logs (
  validation_id text PRIMARY KEY,
  timestamp timestamptz,
  intent jsonb NOT NULL,
  research jsonb NOT NULL,
  policy jsonb NOT NULL,
  comparison jsonb NOT NULL,
  status text,
  created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_validator_logs_created ON validator_logs(created_at DESC);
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


async def configure(database_url: str, server_url: str = "", agent_id: str = "3", name: str = "Validator"):
    global _pool, _database_url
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
        INSERT INTO validator_agent_settings (agent_id, name, server_url, db_url, updated_at)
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
    return pool


async def get_settings(agent_id: str = "3"):
    if _pool is None:
        return None
    return await _pool.fetchrow(
        "SELECT * FROM validator_agent_settings WHERE agent_id = $1",
        agent_id,
    )


async def close_pool():
    global _pool, _database_url
    if _pool is not None:
        await _pool.close()
    _pool = None
    _database_url = None


def is_configured() -> bool:
    return _pool is not None


async def save_validation(validation: Dict) -> None:
    if _pool is None:
        raise RuntimeError("Validator database is not configured")
    timestamp = validation["timestamp"]
    if isinstance(timestamp, str):
        timestamp = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    if not isinstance(timestamp, datetime):
        raise TypeError("validation timestamp must be a datetime or ISO 8601 string")
    await _pool.execute(
        """
        INSERT INTO validator_logs
        (validation_id, timestamp, intent, research, policy, comparison, status)
        VALUES ($1, $2::timestamptz, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7)
        ON CONFLICT (validation_id) DO UPDATE SET
          intent = EXCLUDED.intent,
          research = EXCLUDED.research,
          policy = EXCLUDED.policy,
          comparison = EXCLUDED.comparison,
          status = EXCLUDED.status
        """,
        validation["validation_id"],
        timestamp,
        json.dumps(validation["intent"]),
        json.dumps(validation["research"]),
        json.dumps(validation["policy"]),
        json.dumps(validation["comparison"]),
        validation["status"],
    )


async def get_validation(validation_id: str):
    if _pool is None:
        raise RuntimeError("Validator database is not configured")
    row = await _pool.fetchrow(
        "SELECT * FROM validator_logs WHERE validation_id = $1",
        validation_id,
    )
    return _row_to_dict(row) if row else None


async def list_validations(limit: int = 50) -> List[Dict]:
    if _pool is None:
        raise RuntimeError("Validator database is not configured")
    rows = await _pool.fetch(
        "SELECT * FROM validator_logs ORDER BY created_at DESC LIMIT $1",
        limit,
    )
    return [_row_to_dict(row) for row in rows]


def _row_to_dict(row):
    return {
        "validation_id": row["validation_id"],
        "timestamp": row["timestamp"].isoformat() if row["timestamp"] else "",
        "intent": _decode_json(row["intent"]),
        "research": _decode_json(row["research"]),
        "policy": _decode_json(row["policy"]),
        "comparison": _decode_json(row["comparison"]),
        "status": row["status"],
    }


def _decode_json(value):
    return json.loads(value) if isinstance(value, str) else value