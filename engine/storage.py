import json
import os
import asyncio
import uuid
from datetime import datetime, timezone
from typing import Optional, List, Dict, Any
import db

ID_TO_NAME = {
    "2": "Trading 1",
    "6": "Trading 2",
    "3": "Validator",
    "1": "Research",
}


def _client_safe_chat_content(content: Any) -> Any:
    if not isinstance(content, str):
        return content
    try:
        response = json.loads(content)
    except json.JSONDecodeError:
        return content
    if not isinstance(response, dict):
        return content
    data = response.get("data")
    if not isinstance(data, dict) or "_pending_tool_confirmation" not in data:
        return content
    data = dict(data)
    data.pop("_pending_tool_confirmation", None)
    response = dict(response)
    response["data"] = data or None
    return json.dumps(response, ensure_ascii=False)


def sanitize_action_reason(reason: str) -> str:
    marker = "\nExecution response:"
    if marker in reason:
        return reason.split(marker, 1)[0].rstrip()
    return reason


def resolve_agent_key(agent_id: str, data: dict) -> str:
    """Finds matching key in dict, resolving numeric ID to agent name when available."""
    sid = str(agent_id).strip()
    if sid in data:
        return sid
    
    # Check mapped name
    named = ID_TO_NAME.get(sid)
    if named and named in data:
        return named
    
    # Check reverse mapping (name -> id)
    for num_id, n_name in ID_TO_NAME.items():
        if n_name.lower() == sid.lower() and num_id in data:
            return num_id

    # Check case/whitespace normalization
    clean = sid.lower().replace("_", " ").replace("-", " ")
    for k in data.keys():
        if k.strip().lower().replace("_", " ").replace("-", " ") == clean:
            return k

    return named or sid

def normalize_agent_id(agent_id: str) -> str:
    sid = str(agent_id).strip()
    dbs = db.load_agent_dbs()
    if sid in dbs:
        return sid
    for num_id, n_name in ID_TO_NAME.items():
        if n_name.lower() == sid.lower() and num_id in dbs:
            return num_id
    named = ID_TO_NAME.get(sid)
    if named and named in dbs:
        return named
    for num_id, n_name in ID_TO_NAME.items():
        if n_name.lower() == sid.lower():
            return num_id
    return sid

# --- 1. CHAT THREADS ---
async def load_all_threads(agent_id: str) -> Dict[str, Any]:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return {}
    rows = await pool.fetch(
        """
        SELECT m.session_id, m.seq, m.role, m.content, m.tool_calls, m.tool_call_id, m.name
        FROM chat_messages m
        JOIN chat_sessions s ON m.session_id = s.session_id
        WHERE s.agent_id = $1
        ORDER BY m.session_id, m.seq ASC
        """,
        norm_id
    )
    threads: Dict[str, list] = {}
    for r in rows:
        sid = r["session_id"]
        if sid not in threads:
            threads[sid] = []
        msg: Dict[str, Any] = {
            "role": r["role"],
            "content": _client_safe_chat_content(r["content"]),
        }
        if r["tool_calls"] is not None:
            tc = r["tool_calls"]
            msg["tool_calls"] = json.loads(tc) if isinstance(tc, str) else tc
        if r["tool_call_id"] is not None:
            msg["tool_call_id"] = r["tool_call_id"]
        if r["name"] is not None:
            msg["name"] = r["name"]
        threads[sid].append(msg)
    return threads


async def get_thread_history(agent_id: str, session_id: str) -> list:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return []
    rows = await pool.fetch(
        """
        SELECT m.seq, m.role, m.content, m.tool_calls, m.tool_call_id, m.name
        FROM chat_messages m
        JOIN chat_sessions s ON m.session_id = s.session_id
        WHERE s.agent_id = $1 AND m.session_id = $2
        ORDER BY m.seq ASC
        """,
        norm_id, session_id
    )
    if not rows:
        rows = await pool.fetch(
            """
            SELECT seq, role, content, tool_calls, tool_call_id, name
            FROM chat_messages
            WHERE session_id = $1
            ORDER BY seq ASC
            """,
            session_id
        )
    messages = []
    for r in rows:
        msg: Dict[str, Any] = {
            "role": r["role"],
            "content": _client_safe_chat_content(r["content"]),
        }
        if r["tool_calls"] is not None:
            tc = r["tool_calls"]
            msg["tool_calls"] = json.loads(tc) if isinstance(tc, str) else tc
        if r["tool_call_id"] is not None:
            msg["tool_call_id"] = r["tool_call_id"]
        if r["name"] is not None:
            msg["name"] = r["name"]
        messages.append(msg)
    return messages


async def prepare_chat_session(agent_id: str, session_id: str) -> Dict[str, Any]:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    requested_session_id = str(session_id or "").strip() or uuid.uuid4().hex
    async with pool.acquire() as conn:
        async with conn.transaction():
            session = await conn.fetchrow(
                """
                SELECT session_id, agent_id, title, chat_summary, summary_covers_seq,
                       summary_updated_at, summary_token_count, closed, next_session_id,
                       created_at, updated_at
                FROM chat_sessions
                WHERE session_id = $1
                FOR UPDATE
                """,
                requested_session_id
            )
            if session is not None and session["agent_id"] != norm_id:
                raise PermissionError("Chat session does not belong to this agent")
            if session is None:
                await conn.execute(
                    """
                    INSERT INTO chat_sessions (session_id, agent_id)
                    VALUES ($1, $2)
                    """,
                    requested_session_id, norm_id
                )
                session = await conn.fetchrow(
                    """
                    SELECT session_id, agent_id, title, chat_summary, summary_covers_seq,
                           summary_updated_at, summary_token_count, closed, next_session_id,
                           created_at, updated_at
                    FROM chat_sessions
                    WHERE session_id = $1
                    """,
                    requested_session_id
                )
            elif session["closed"]:
                next_session_id = session["next_session_id"]
                if next_session_id is None:
                    next_session_id = uuid.uuid4().hex
                    await conn.execute(
                        """
                        INSERT INTO chat_sessions (session_id, agent_id)
                        VALUES ($1, $2)
                        """,
                        next_session_id, norm_id
                    )
                    await conn.execute(
                        """
                        UPDATE chat_sessions
                        SET next_session_id = $2
                        WHERE session_id = $1
                        """,
                        requested_session_id, next_session_id
                    )
                    await conn.execute(
                        """
                        INSERT INTO system_logs (agent_id, message)
                        VALUES ($1, $2)
                        """,
                        norm_id,
                        "session_rotated "
                        f"old_session_id={requested_session_id} "
                        f"new_session_id={next_session_id} "
                        f"summary_tokens={session['summary_token_count'] or 0}",
                    )
                session = await conn.fetchrow(
                    """
                    SELECT session_id, agent_id, title, chat_summary, summary_covers_seq,
                           summary_updated_at, summary_token_count, closed, next_session_id,
                           created_at, updated_at
                    FROM chat_sessions
                    WHERE session_id = $1 AND agent_id = $2
                    """,
                    next_session_id, norm_id
                )
    return dict(session)


async def get_recent_chat_exchanges(
    agent_id: str, session_id: str, limit: int = 3
) -> list:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    bounded_limit = max(1, min(int(limit), 10))
    rows = await pool.fetch(
        """
        WITH recent_turns AS (
            SELECT user_message.turn_id
            FROM chat_messages AS user_message
            WHERE user_message.session_id = $1
              AND user_message.role = 'user'
              AND user_message.status = 'complete'
              AND EXISTS (
                  SELECT 1
                  FROM chat_messages AS assistant_message
                  WHERE assistant_message.session_id = user_message.session_id
                    AND assistant_message.turn_id = user_message.turn_id
                    AND assistant_message.role = 'assistant'
                    AND assistant_message.status = 'complete'
                    AND assistant_message.tool_calls IS NULL
              )
            ORDER BY user_message.seq DESC
            LIMIT $2
        )
        SELECT message.seq, message.turn_id, message.role, message.content,
               message.tool_calls, message.tool_call_id, message.name,
               message.status, message.created_at
        FROM chat_messages AS message
        JOIN recent_turns AS recent ON recent.turn_id = message.turn_id
        WHERE message.session_id = $1
          AND message.status = 'complete'
          AND (
              message.role = 'user'
              OR (message.role = 'assistant' AND message.tool_calls IS NULL)
          )
        ORDER BY message.seq ASC
        """,
        session_id, bounded_limit
    )
    return [dict(row) for row in rows]


async def begin_chat_turn(
    agent_id: str, session_id: str, user_message: str
) -> Dict[str, Any]:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    turn_id = uuid.uuid4().hex
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.fetchrow(
                """
                SELECT session_id
                FROM chat_sessions
                WHERE session_id = $1 AND agent_id = $2
                FOR UPDATE
                """,
                session_id, norm_id
            )
            seq = await conn.fetchval(
                """
                SELECT COALESCE(MAX(seq), -1) + 1
                FROM chat_messages
                WHERE session_id = $1
                """,
                session_id
            )
            await conn.execute(
                """
                INSERT INTO chat_messages (session_id, seq, turn_id, role, content, status)
                VALUES ($1, $2, $3, 'user', $4, 'pending')
                """,
                session_id, seq, turn_id, user_message
            )
            await conn.execute(
                """
                UPDATE chat_sessions
                SET title = COALESCE(title, LEFT($2, 80)), updated_at = now()
                WHERE session_id = $1
                """,
                session_id, user_message.strip() or "New chat"
            )
    return {"turn_id": turn_id, "user_seq": seq}


async def complete_chat_turn(
    agent_id: str, session_id: str, turn_id: str, assistant_content: str
) -> int:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.fetchrow(
                """
                SELECT session_id
                FROM chat_sessions
                WHERE session_id = $1 AND agent_id = $2
                FOR UPDATE
                """,
                session_id, norm_id
            )
            seq = await conn.fetchval(
                """
                SELECT COALESCE(MAX(seq), -1) + 1
                FROM chat_messages
                WHERE session_id = $1
                """,
                session_id
            )
            updated = await conn.execute(
                """
                UPDATE chat_messages
                SET status = 'complete'
                WHERE session_id = $1 AND turn_id = $2
                  AND role = 'user' AND status = 'pending'
                """,
                session_id, turn_id
            )
            if updated != "UPDATE 1":
                raise RuntimeError(f"Pending user message missing for turn {turn_id}")
            await conn.execute(
                """
                INSERT INTO chat_messages (session_id, seq, turn_id, role, content, status)
                VALUES ($1, $2, $3, 'assistant', $4, 'complete')
                """,
                session_id, seq, turn_id, assistant_content
            )
            await conn.execute(
                "UPDATE chat_sessions SET updated_at = now() WHERE session_id = $1",
                session_id
            )
    return seq


async def fail_chat_turn(
    agent_id: str, session_id: str, turn_id: str, status: str
) -> None:
    if status not in {"error", "interrupted"}:
        raise ValueError(f"Invalid failed-turn status: {status}")
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    await pool.execute(
        """
        UPDATE chat_messages
        SET status = $3
        WHERE session_id = $1 AND turn_id = $2
          AND role = 'user' AND status = 'pending'
        """,
        session_id, turn_id, status
    )


async def list_chat_sessions(agent_id: str) -> list:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    rows = await pool.fetch(
        """
        SELECT session.session_id AS id,
               COALESCE(
                   session.title,
                   (
                       SELECT LEFT(message.content, 80)
                       FROM chat_messages AS message
                       WHERE message.session_id = session.session_id
                         AND message.role = 'user'
                       ORDER BY message.seq ASC
                       LIMIT 1
                   ),
                   'New chat'
               ) AS title,
               session.created_at, session.updated_at,
               COUNT(message.id)::integer AS message_count,
               LEFT(session.chat_summary, 200) AS summary_preview
        FROM chat_sessions AS session
        LEFT JOIN chat_messages AS message
          ON message.session_id = session.session_id
        WHERE session.agent_id = $1
        GROUP BY session.session_id
        ORDER BY session.updated_at DESC, session.created_at DESC
        """,
        norm_id
    )
    return [dict(row) for row in rows]


async def get_chat_session(agent_id: str, session_id: str) -> Optional[Dict[str, Any]]:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    row = await pool.fetchrow(
        """
        SELECT session_id AS id, title, created_at, updated_at, chat_summary,
               summary_covers_seq
        FROM chat_sessions
        WHERE session_id = $1 AND agent_id = $2
        """,
        session_id, norm_id
    )
    return dict(row) if row else None


async def get_chat_messages(
    agent_id: str, session_id: str, limit: int = 50, before_seq: Optional[int] = None
) -> list:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    bounded_limit = max(1, min(int(limit), 200))
    rows = await pool.fetch(
        """
        SELECT seq, role, content, name AS tool_name, tool_call_id, created_at, status
        FROM (
            SELECT message.seq, message.role, message.content, message.name,
                   message.tool_call_id, message.created_at, message.status
            FROM chat_messages AS message
            JOIN chat_sessions AS session
              ON session.session_id = message.session_id
            WHERE message.session_id = $1
              AND session.agent_id = $4
              AND ($2::integer IS NULL OR message.seq < $2)
            ORDER BY message.seq DESC
            LIMIT $3
        ) AS page
        ORDER BY seq ASC
        """,
        session_id, before_seq, bounded_limit, norm_id
    )
    messages = [dict(row) for row in rows]
    for message in messages:
        message["content"] = _client_safe_chat_content(message["content"])
    return messages


async def delete_chat_session(agent_id: str, session_id: str) -> bool:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                """
                UPDATE chat_sessions
                SET next_session_id = NULL
                WHERE next_session_id = $1 AND agent_id = $2
                """,
                session_id, norm_id
            )
            result = await conn.execute(
                "DELETE FROM chat_sessions WHERE session_id = $1 AND agent_id = $2",
                session_id, norm_id
            )
    return result == "DELETE 1"


async def rename_chat_session(
    agent_id: str, session_id: str, title: str
) -> Optional[Dict[str, Any]]:
    normalized_title = title.strip()
    if not normalized_title:
        raise ValueError("title must not be empty")
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    row = await pool.fetchrow(
        """
        UPDATE chat_sessions
        SET title = $3, updated_at = now()
        WHERE session_id = $1 AND agent_id = $2
        RETURNING session_id AS id, title, created_at, updated_at,
                  chat_summary, summary_covers_seq
        """,
        session_id, norm_id, normalized_title[:120]
    )
    return dict(row) if row else None


async def get_next_unsummarized_exchange(
    agent_id: str, session_id: str, summary_covers_seq: int
) -> Optional[Dict[str, Any]]:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    row = await pool.fetchrow(
        """
        WITH recent_turns AS (
            SELECT user_message.seq
            FROM chat_messages AS user_message
            WHERE user_message.session_id = $1
              AND user_message.role = 'user'
              AND user_message.status = 'complete'
              AND EXISTS (
                  SELECT 1
                  FROM chat_messages AS assistant_message
                  WHERE assistant_message.session_id = user_message.session_id
                    AND assistant_message.turn_id = user_message.turn_id
                    AND assistant_message.role = 'assistant'
                    AND assistant_message.status = 'complete'
                    AND assistant_message.tool_calls IS NULL
              )
            ORDER BY user_message.seq DESC
            LIMIT 3
        ),
        window_start AS (
            SELECT MIN(seq) AS seq FROM recent_turns
        )
        SELECT user_message.turn_id,
               assistant_message.seq AS covers_seq,
               user_message.content AS user_content,
               assistant_message.content AS assistant_content
        FROM chat_messages AS user_message
        JOIN chat_messages AS assistant_message
          ON assistant_message.session_id = user_message.session_id
         AND assistant_message.turn_id = user_message.turn_id
         AND assistant_message.role = 'assistant'
         AND assistant_message.status = 'complete'
         AND assistant_message.tool_calls IS NULL
        WHERE user_message.session_id = $1
          AND user_message.role = 'user'
          AND user_message.status = 'complete'
          AND assistant_message.seq > $2
          AND user_message.seq < (SELECT seq FROM window_start)
        ORDER BY user_message.seq ASC
        LIMIT 1
        """,
        session_id, summary_covers_seq
    )
    if not row:
        return None
    return dict(row)


async def update_chat_summary(
    agent_id: str,
    session_id: str,
    summary: str,
    covers_seq: int,
    token_count: int,
    token_threshold: int,
) -> Dict[str, Any]:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    async with pool.acquire() as conn:
        async with conn.transaction():
            session = await conn.fetchrow(
                """
                SELECT summary_covers_seq, closed
                FROM chat_sessions
                WHERE session_id = $1 AND agent_id = $2
                FOR UPDATE
                """,
                session_id, norm_id
            )
            if session is None:
                raise RuntimeError(f"Chat session not found: {session_id}")
            if covers_seq <= session["summary_covers_seq"]:
                return {"updated": False, "closed": session["closed"]}
            became_closed = token_count > token_threshold and not session["closed"]
            next_session_id = uuid.uuid4().hex if became_closed else None
            if became_closed:
                await conn.execute(
                    """
                    INSERT INTO chat_sessions (session_id, agent_id)
                    VALUES ($1, $2)
                    """,
                    next_session_id, norm_id
                )
                await conn.execute(
                    """
                    UPDATE chat_sessions
                    SET chat_summary = $2,
                        summary_covers_seq = $3,
                        summary_updated_at = now(),
                        summary_token_count = $4,
                        closed = true,
                        next_session_id = $5
                    WHERE session_id = $1
                    """,
                    session_id, summary, covers_seq, token_count, next_session_id
                )
                await conn.execute(
                    """
                    INSERT INTO system_logs (agent_id, message)
                    VALUES ($1, $2)
                    """,
                    norm_id,
                    "session_rotated "
                    f"old_session_id={session_id} "
                    f"new_session_id={next_session_id} "
                    f"summary_tokens={token_count}",
                )
            else:
                await conn.execute(
                    """
                    UPDATE chat_sessions
                    SET chat_summary = $2,
                        summary_covers_seq = $3,
                        summary_updated_at = now(),
                        summary_token_count = $4
                    WHERE session_id = $1
                    """,
                    session_id, summary, covers_seq, token_count
                )
    return {
        "updated": True,
        "closed": became_closed,
        "next_session_id": next_session_id,
    }


async def get_thread_summary(agent_id: str, session_id: str) -> Optional[Dict[str, Any]]:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    row = await pool.fetchrow(
        """
        SELECT chat_summary, summary_covers_seq, summary_token_count, closed
        FROM chat_sessions
        WHERE session_id = $1 AND agent_id = $2
        """,
        session_id, norm_id
    )
    return dict(row) if row else None

# --- 2. SYSTEM LOGS ---
async def load_all_logs(agent_id: str) -> Dict[str, list]:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return {}
    rows = await pool.fetch(
        "SELECT message FROM system_logs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 50",
        norm_id
    )
    agent_name = ID_TO_NAME.get(norm_id, norm_id)
    return {agent_name: [r["message"] for r in rows]}

async def append_system_log(agent_id: str, message: str):
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception as e:
        print(f"[Storage] Could not append log for {agent_id}: {e}")
        return
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                """
                INSERT INTO agents (agent_id, name, updated_at)
                VALUES ($1, $2, now())
                ON CONFLICT (agent_id) DO NOTHING
                """,
                norm_id, ID_TO_NAME.get(norm_id, norm_id)
            )
            await conn.execute(
                "INSERT INTO system_logs (agent_id, message) VALUES ($1, $2)",
                norm_id, message
            )
            await conn.execute(
                """
                DELETE FROM system_logs
                WHERE agent_id = $1 AND id NOT IN (
                    SELECT id FROM system_logs
                    WHERE agent_id = $1
                    ORDER BY created_at DESC
                    LIMIT 50
                )
                """,
                norm_id
            )

async def get_recent_logs(agent_id: str, limit: int = 10) -> list:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return []
    rows = await pool.fetch(
        "SELECT message FROM system_logs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2",
        norm_id, limit
    )
    return [r["message"] for r in rows]


async def append_action(
    agent_id: str,
    strategy_id: int,
    strategy_name: str,
    decision: str,
    reason: str,
    symbol: str,
    timeframe: str,
    position_state: str,
):
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                """
                INSERT INTO actions (
                    agent_id, strategy_id, strategy_name, decision, reason,
                    symbol, timeframe, position_state
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                """,
                norm_id,
                strategy_id,
                strategy_name,
                decision,
                reason,
                symbol.upper(),
                timeframe,
                position_state,
            )


async def get_recent_strategy_actions(
    agent_id: str,
    strategy_id: int,
    limit: int = 3,
) -> list:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return []
    rows = await pool.fetch(
        """
        SELECT strategy_name, decision, reason, symbol, timeframe, position_state, created_at
        FROM actions
        WHERE agent_id = $1 AND strategy_id = $2
        ORDER BY created_at DESC
        LIMIT $3
        """,
        norm_id, strategy_id, limit
    )
    return [dict(r) for r in rows]


async def get_actions_page(
    agent_id: str,
    page: int = 1,
    page_size: int = 6,
    strategy_id: Optional[int] = None,
) -> dict:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    offset = (page - 1) * page_size

    def public_action(row) -> dict:
        action = dict(row)
        reason = action.get("reason")
        if isinstance(reason, str):
            action["reason"] = sanitize_action_reason(reason)
        return action

    if strategy_id is None:
        total = await pool.fetchval(
            "SELECT COUNT(*) FROM actions WHERE agent_id = $1",
            norm_id,
        )
        rows = await pool.fetch(
            """
            SELECT id, agent_id, strategy_id, strategy_name, decision, reason,
                   symbol, timeframe, position_state, created_at
            FROM actions
            WHERE agent_id = $1
            ORDER BY created_at DESC, id DESC
            LIMIT $2 OFFSET $3
            """,
            norm_id,
            page_size,
            offset,
        )
    else:
        total = await pool.fetchval(
            """
            SELECT COUNT(*)
            FROM actions
            WHERE agent_id = $1 AND strategy_id = $2
            """,
            norm_id,
            strategy_id,
        )
        rows = await pool.fetch(
            """
            SELECT id, agent_id, strategy_id, strategy_name, decision, reason,
                   symbol, timeframe, position_state, created_at
            FROM actions
            WHERE agent_id = $1 AND strategy_id = $2
            ORDER BY created_at DESC, id DESC
            LIMIT $3 OFFSET $4
            """,
            norm_id,
            strategy_id,
            page_size,
            offset,
        )

    total_pages = (total + page_size - 1) // page_size
    return {
        "actions": [public_action(row) for row in rows],
        "pagination": {
            "page": page,
            "page_size": page_size,
            "total_items": total,
            "total_pages": total_pages,
            "has_previous": page > 1,
            "has_next": page < total_pages,
        },
    }

# --- 3. STRATEGY RULES ---
async def save_rule(agent_id: str, symbol: str, rule_json: dict) -> dict:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    
    broker_account_id = rule_json.get("broker_account_id")
    timeframe = rule_json.get("timeframe")
    check_interval_seconds = rule_json.get("check_interval_seconds")
    strategy_name = rule_json.get("strategy_name")
    market_type = rule_json.get("market_type", "crypto")
    rule_payload = rule_json.get("rule", rule_json)
    execution_rules = rule_json.get("execution_rules", {})
    duration_mode = rule_json.get("duration_mode", "until_stopped")
    duration_minutes = rule_json.get("duration_minutes")
    if duration_mode not in {"duration", "until_stopped"}:
        raise ValueError("duration_mode must be 'duration' or 'until_stopped'.")
    if duration_mode == "duration":
        if (
            isinstance(duration_minutes, bool)
            or not isinstance(duration_minutes, int)
            or duration_minutes <= 0
        ):
            raise ValueError("duration_minutes must be a positive integer for timed strategies.")
    else:
        duration_minutes = None
    rule_str = json.dumps(rule_payload)
    execution_rules_str = json.dumps(execution_rules)

    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                """
                INSERT INTO agents (agent_id, name, updated_at)
                VALUES ($1, $2, now())
                ON CONFLICT (agent_id) DO NOTHING
                """,
                norm_id, ID_TO_NAME.get(norm_id, norm_id)
            )
            saved_rule = await conn.fetchrow(
                """
                INSERT INTO strategy_rules (
                    agent_id, symbol, broker_account_id, timeframe,
                    check_interval_seconds, strategy_name, market_type,
                    rule, execution_rules, duration_mode, duration_minutes,
                    expires_at, updated_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11,
                    CASE WHEN $10 = 'duration'
                         THEN now() + make_interval(mins => $11)
                         ELSE NULL
                    END,
                    now()
                )
                ON CONFLICT (agent_id, symbol) DO UPDATE SET
                    broker_account_id = EXCLUDED.broker_account_id,
                    timeframe = EXCLUDED.timeframe,
                    check_interval_seconds = EXCLUDED.check_interval_seconds,
                    strategy_name = EXCLUDED.strategy_name,
                    market_type = EXCLUDED.market_type,
                    rule = EXCLUDED.rule,
                    execution_rules = EXCLUDED.execution_rules,
                    duration_mode = EXCLUDED.duration_mode,
                    duration_minutes = EXCLUDED.duration_minutes,
                    expires_at = EXCLUDED.expires_at,
                    updated_at = now()
                RETURNING duration_mode, duration_minutes, expires_at
                """,
                norm_id, symbol.upper(), broker_account_id, timeframe,
                check_interval_seconds, strategy_name, market_type, rule_str,
                execution_rules_str, duration_mode, duration_minutes
            )

    try:
        from algo_scheduler import sync_scheduler_with_rules
        import inspect
        if inspect.iscoroutinefunction(sync_scheduler_with_rules):
            await sync_scheduler_with_rules()
        else:
            sync_scheduler_with_rules()
    except ImportError:
        pass
    return dict(saved_rule)


async def deactivate_expired_rule(agent_id: str, symbol: str) -> bool:
    norm_id = normalize_agent_id(agent_id)
    pool = await db.get_pool(norm_id)
    result = await pool.execute(
        """
        UPDATE strategy_rules
        SET enabled = false, updated_at = now()
        WHERE agent_id = $1 AND UPPER(symbol) = UPPER($2)
          AND enabled = true AND expires_at IS NOT NULL AND expires_at <= now()
        """,
        norm_id,
        symbol,
    )
    return result.endswith(" 1")

async def get_all_rules() -> dict:
    dbs = db.load_agent_dbs()
    all_rules = {}
    for agent_id in dbs:
        try:
            pool = await db.get_pool(agent_id)
            rows = await pool.fetch(
                """
                SELECT r.id, r.agent_id, r.symbol, r.broker_account_id, r.timeframe,
                       r.check_interval_seconds, r.strategy_name, r.market_type,
                       r.rule, r.execution_rules, r.duration_mode, r.duration_minutes,
                       r.expires_at, r.enabled, a.name as agent_name, a.model,
                       a.llm_api_key
                FROM strategy_rules r
                LEFT JOIN agents a ON r.agent_id = a.agent_id
                WHERE r.enabled = true
                """
            )
            for row in rows:
                agent_name = row["agent_name"] or ID_TO_NAME.get(str(agent_id).strip(), str(agent_id).strip())
                symbol = row["symbol"].upper()
                key = f"{agent_name}_{symbol}"
                rule_data = row["rule"]
                execution_rules = row["execution_rules"]
                if isinstance(rule_data, str):
                    try:
                        rule_data = json.loads(rule_data)
                    except Exception:
                        pass
                if isinstance(execution_rules, str):
                    try:
                        execution_rules = json.loads(execution_rules)
                    except Exception:
                        pass
                all_rules[key] = {
                    "id": row["id"],
                    "agent_id": row["agent_id"],
                    "symbol": row["symbol"],
                    "broker_account_id": row["broker_account_id"],
                    "timeframe": row["timeframe"],
                    "check_interval_seconds": row["check_interval_seconds"],
                    "strategy_name": row["strategy_name"],
                    "market_type": row["market_type"],
                    "rule": rule_data,
                    "execution_rules": execution_rules,
                    "duration_mode": row["duration_mode"],
                    "duration_minutes": row["duration_minutes"],
                    "expires_at": row["expires_at"],
                    "enabled": row["enabled"],
                    "model": row["model"],
                    "api_key": row["llm_api_key"],
                }
        except Exception as e:
            print(f"[Storage] get_all_rules error for agent {agent_id}: {e}")
    return all_rules

async def delete_rule(agent_id: str, symbol: str) -> bool:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return False
    res = await pool.execute(
        "DELETE FROM strategy_rules WHERE agent_id = $1 AND UPPER(symbol) = UPPER($2)",
        norm_id, symbol
    )
    deleted = False
    if res and res.startswith("DELETE "):
        try:
            count = int(res.split(" ")[1])
            deleted = count > 0
        except Exception:
            pass
    if deleted:
        try:
            from algo_scheduler import sync_scheduler_with_rules
            import inspect
            if inspect.iscoroutinefunction(sync_scheduler_with_rules):
                await sync_scheduler_with_rules()
            else:
                sync_scheduler_with_rules()
        except ImportError:
            pass
    return deleted

async def load_state() -> dict:
    return {}

async def update_latest_tape(agent_id: str, symbol: str, price: float, indicators: dict, timeframe: str = "1m"):
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception as e:
        print(f"[Storage] Could not update tape for {agent_id}: {e}")
        return
    ind_str = json.dumps(indicators) if indicators is not None else None
    async with pool.acquire() as conn:
        async with conn.transaction():
            await conn.execute(
                """
                INSERT INTO agents (agent_id, name, updated_at)
                VALUES ($1, $2, now())
                ON CONFLICT (agent_id) DO NOTHING
                """,
                norm_id, ID_TO_NAME.get(norm_id, norm_id)
            )
            await conn.execute(
                """
                INSERT INTO agent_tape (agent_id, at, symbol, timeframe, price, qty, side, unrealized, indicators)
                VALUES ($1, now(), $2, $3, $4, NULL, NULL, NULL, $5::jsonb)
                """,
                norm_id, symbol, timeframe, price, ind_str
            )
            await conn.execute(
                """
                DELETE FROM agent_tape
                WHERE agent_id = $1 AND id NOT IN (
                    SELECT id FROM agent_tape WHERE agent_id = $1 ORDER BY at DESC LIMIT 40
                )
                """,
                norm_id
            )

async def get_latest_tape(agent_id: str) -> list:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return []
    rows = await pool.fetch(
        """
        SELECT at, symbol, timeframe, price, qty, side, unrealized, indicators
        FROM agent_tape
        WHERE agent_id = $1
        ORDER BY at DESC
        LIMIT 40
        """,
        norm_id
    )
    tape = []
    for r in rows:
        at_val = r["at"]
        at_str = at_val.isoformat() if hasattr(at_val, "isoformat") else str(at_val)
        inds = r["indicators"]
        if isinstance(inds, str):
            try:
                inds = json.loads(inds)
            except Exception:
                pass
        tape.append({
            "at": at_str,
            "symbol": r["symbol"],
            "timeframe": r["timeframe"],
            "price": float(r["price"]) if r["price"] is not None else None,
            "qty": float(r["qty"]) if r["qty"] is not None else None,
            "side": r["side"],
            "unrealized": float(r["unrealized"]) if r["unrealized"] is not None else None,
            "indicators": inds,
        })
    return tape

async def get_agent_settings(agent_id: str) -> Optional[dict]:
    norm_id = normalize_agent_id(agent_id)
    try:
        pool = await db.get_pool(norm_id)
    except Exception:
        return None
    row = await pool.fetchrow(
        "SELECT model, llm_api_key, gogi_api_key, gogi_mcp_url, tokens FROM agents WHERE agent_id = $1",
        norm_id
    )
    if not row:
        return None
    return {
        "model": row["model"],
        "llm_api_key": row["llm_api_key"],
        "gogi_api_key": row["gogi_api_key"],
        "gogi_mcp_url": row["gogi_mcp_url"],
        "tokens": row["tokens"],
    }
