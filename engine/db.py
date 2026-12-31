import os
import json
import urllib.parse
from typing import Optional
import asyncpg

AGENT_DBS_FILE = "agent_dbs.json"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS agents (
  agent_id       text PRIMARY KEY,
  name           text NOT NULL,
  model          text,
  llm_api_key    text,
  gogi_api_key   text,
  gogi_mcp_url   text,
  tokens         integer DEFAULT 1024,
  updated_at     timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  session_id           text PRIMARY KEY,
  agent_id             text NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  title                text,
  chat_summary         text,
  summary_covers_seq   integer NOT NULL DEFAULT 0,
  summary_updated_at   timestamptz,
  summary_token_count  integer,
  closed               boolean NOT NULL DEFAULT false,
  next_session_id      text,
  created_at           timestamptz DEFAULT now(),
  updated_at           timestamptz DEFAULT now()
);
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS title text;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS chat_summary text;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS summary_covers_seq integer NOT NULL DEFAULT 0;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS summary_updated_at timestamptz;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS summary_token_count integer;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS closed boolean NOT NULL DEFAULT false;
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS next_session_id text;
CREATE INDEX IF NOT EXISTS idx_chat_sessions_agent_updated
  ON chat_sessions(agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id            bigserial PRIMARY KEY,
  session_id    text NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
  seq           integer NOT NULL,
  turn_id       text,
  role          text NOT NULL,
  content       text,
  tool_calls    jsonb,
  tool_call_id  text,
  name          text,
  status        text NOT NULL DEFAULT 'complete',
  created_at    timestamptz DEFAULT now()
);
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS turn_id text;
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'complete';
WITH numbered AS (
  SELECT id, session_id,
         SUM(CASE WHEN role = 'user' THEN 1 ELSE 0 END)
           OVER (PARTITION BY session_id ORDER BY seq ROWS UNBOUNDED PRECEDING) AS turn_number
  FROM chat_messages
), assigned AS (
  SELECT id, session_id || ':legacy:' || turn_number::text AS turn_id
  FROM numbered
)
UPDATE chat_messages AS message
SET turn_id = assigned.turn_id
FROM assigned
WHERE message.id = assigned.id AND message.turn_id IS NULL;
ALTER TABLE chat_messages ALTER COLUMN turn_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_session_seq_unique
  ON chat_messages(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session_turn
  ON chat_messages(session_id, turn_id, seq);
CREATE INDEX IF NOT EXISTS idx_chat_messages_recent_user_turn
  ON chat_messages(session_id, seq DESC)
  WHERE role = 'user' AND status = 'complete';

CREATE TABLE IF NOT EXISTS system_logs (
  id          bigserial PRIMARY KEY,
  agent_id    text NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  message     text NOT NULL,
  created_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_system_logs_agent ON system_logs(agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS strategy_rules (
  id                      bigserial PRIMARY KEY,
  agent_id                text NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  symbol                  text NOT NULL,
  broker_account_id       text,
  timeframe               text,
  check_interval_seconds  integer,
  strategy_name           text,
  market_type             text DEFAULT 'crypto',
  rule                    jsonb,
  execution_rules         jsonb NOT NULL DEFAULT '{}'::jsonb,
  duration_mode           text NOT NULL DEFAULT 'until_stopped',
  duration_minutes        integer,
  expires_at              timestamptz,
  enabled                 boolean DEFAULT true,
  created_at              timestamptz DEFAULT now(),
  updated_at              timestamptz DEFAULT now(),
  UNIQUE (agent_id, symbol)
);
ALTER TABLE strategy_rules
  ADD COLUMN IF NOT EXISTS execution_rules jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE strategy_rules
  ADD COLUMN IF NOT EXISTS duration_mode text NOT NULL DEFAULT 'until_stopped';
ALTER TABLE strategy_rules
  ADD COLUMN IF NOT EXISTS duration_minutes integer;
ALTER TABLE strategy_rules
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE TABLE IF NOT EXISTS actions (
  id             bigserial PRIMARY KEY,
  agent_id       text NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  strategy_id    bigint NOT NULL,
  strategy_name  text NOT NULL,
  decision       text NOT NULL,
  reason         text NOT NULL,
  symbol         text NOT NULL,
  timeframe      text,
  position_state text,
  created_at     timestamptz DEFAULT now()
);
ALTER TABLE actions DROP CONSTRAINT IF EXISTS actions_strategy_id_fkey;
ALTER TABLE actions ADD COLUMN IF NOT EXISTS strategy_name text;
UPDATE actions a
SET strategy_name = r.strategy_name
FROM strategy_rules r
WHERE a.strategy_id = r.id AND a.strategy_name IS NULL;
ALTER TABLE actions ALTER COLUMN strategy_name SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_actions_strategy ON actions(agent_id, strategy_id, created_at DESC);
UPDATE actions
SET reason = rtrim(split_part(reason, E'\\nExecution response:', 1))
WHERE strpos(reason, E'\\nExecution response:') > 0;

CREATE TABLE IF NOT EXISTS agent_tape (
  id          bigserial PRIMARY KEY,
  agent_id    text NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  at          timestamptz NOT NULL,
  symbol      text NOT NULL,
  timeframe   text,
  price       numeric,
  qty         numeric,
  side        text,
  unrealized  numeric,
  indicators  jsonb
);
CREATE INDEX IF NOT EXISTS idx_agent_tape_agent ON agent_tape(agent_id, at DESC);
"""

_pools: dict[str, asyncpg.Pool] = {}
_pool_dsns: dict[str, str] = {}


def _resolve_file_path() -> str:
    if os.path.exists(AGENT_DBS_FILE):
        return AGENT_DBS_FILE
    engine_dir = os.path.dirname(os.path.abspath(__file__))
    engine_file = os.path.join(engine_dir, AGENT_DBS_FILE)
    if os.path.exists(engine_file):
        return engine_file
    return AGENT_DBS_FILE


def load_agent_dbs() -> dict[str, str]:
    path = _resolve_file_path()
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        try:
            return json.load(f)
        except Exception:
            return {}


def save_agent_dbs(d: dict[str, str]):
    path = _resolve_file_path()
    with open(path, "w", encoding="utf-8") as f:
        json.dump(d, f, indent=2)


def register_db_url(agent_id: str, db_url: str):
    dbs = load_agent_dbs()
    dbs[str(agent_id).strip()] = db_url.strip()
    save_agent_dbs(dbs)


def get_db_url(agent_id: str) -> Optional[str]:
    database_url = os.getenv("DATABASE_URL")
    if database_url:
        return database_url
    dbs = load_agent_dbs()
    sid = str(agent_id).strip()
    if sid in dbs:
        return dbs[sid]
    try:
        from storage import ID_TO_NAME
        for k, v in ID_TO_NAME.items():
            if v.lower() == sid.lower() and k in dbs:
                return dbs[k]
            if k == sid and v in dbs:
                return dbs[v]
    except ImportError:
        pass
    return os.getenv(
        "DATABASE_URL",
        "postgresql://gogi_user:karan-gogi@localhost:5432/gogi_agent_1",
    )


def find_agent_by_dbname(dbname: str) -> Optional[str]:
    dbs = load_agent_dbs()
    target = dbname.strip().lstrip("/").lower()
    for agent_id, url in dbs.items():
        parts = urllib.parse.urlsplit(url)
        parsed_name = parts.path.strip().lstrip("/").lower()
        if parsed_name == target:
            return str(agent_id)
    return None


def mask_dsn(db_url: str) -> str:
    try:
        parts = urllib.parse.urlsplit(db_url)
        if parts.password:
            user = parts.username or ""
            host = parts.hostname or ""
            port = f":{parts.port}" if parts.port else ""
            netloc = f"{user}:***@{host}{port}"
            return urllib.parse.urlunsplit(parts._replace(netloc=netloc))
        return db_url
    except Exception:
        return db_url


async def ensure_schema(pool: asyncpg.Pool, agent_id: str):
    await pool.execute(SCHEMA_SQL)


async def get_pool(agent_id: str) -> asyncpg.Pool:
    sid = str(agent_id).strip()
    db_url = get_db_url(sid)
    if not db_url:
        raise RuntimeError(f"No db_url registered for agent {sid}")

    if sid in _pools:
        if _pool_dsns.get(sid) == db_url:
            return _pools[sid]
        try:
            await _pools[sid].close()
        except Exception:
            pass
        _pools.pop(sid, None)
        _pool_dsns.pop(sid, None)

    pool = await asyncpg.create_pool(dsn=db_url)
    await ensure_schema(pool, sid)
    _pools[sid] = pool
    _pool_dsns[sid] = db_url
    return pool


async def close_all_pools():
    for pool in list(_pools.values()):
        try:
            await pool.close()
        except Exception:
            pass
    _pools.clear()
    _pool_dsns.clear()
