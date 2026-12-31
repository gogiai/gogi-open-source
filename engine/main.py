import os
import urllib.parse
from datetime import datetime, timezone
from typing import List, Optional
import asyncpg
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

import db
from engine_brain import process_chat
from storage import (
    get_thread_history, get_recent_logs, get_latest_tape,
    get_all_rules, get_actions_page, ID_TO_NAME, list_chat_sessions,
    get_chat_session, get_chat_messages, delete_chat_session, rename_chat_session
)

try:
    from algo_scheduler import scheduler, sync_scheduler_with_rules
except ImportError:
    scheduler = None

app = FastAPI(title="Agent Engine")
from fastapi.middleware.cors import CORSMiddleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class AgentSettingsRequest(BaseModel):
    agent_id: str
    name: str
    db_url: str                 # postgresql://user:pass@host:port/dbname
    model: str
    llm_api_key: str
    gogi_api_key: str
    gogi_mcp_url: str
    tokens: int = 1024


class ChatRequest(BaseModel):
    agent_id: str
    session_id: str
    message: str


class RenameChatSessionRequest(BaseModel):
    agent_id: str
    title: str


def mask_key(k: Optional[str]) -> str:
    if not k or not k.strip():
        return ""
    trimmed = k.strip()
    if len(trimmed) <= 4:
        return "••••"
    return f"••••{trimmed[-4:]}"


# --- Startup & Shutdown Events ---
@app.on_event("startup")
async def startup_event():
    print("[Server] Booting up Agent Engine...")
    if scheduler:
        scheduler.start()
        try:
            await sync_scheduler_with_rules()
            print("[Server] 24/7 Scheduler started.")
        except Exception as e:
            print(f"[Server] Failed to sync rules on startup: {e}")


@app.on_event("shutdown")
async def shutdown_event():
    print("[Server] Shutting down Agent Engine...")
    await db.close_all_pools()


# --- Agent Settings Endpoints ---
@app.post("/api/agents/{agent_id}/settings")
async def save_agent_settings(agent_id: str, req: AgentSettingsRequest):
    aid = str(agent_id).strip()
    if req.agent_id and str(req.agent_id).strip() != aid:
        print(f"[Warning] Mismatch in save_agent_settings: path '{aid}' vs body '{req.agent_id}'")

    db_url = req.db_url.strip() if req.db_url else ""
    if not db_url or "***" in db_url:
        existing_dsn = db.get_db_url(aid)
        if existing_dsn:
            db_url = existing_dsn

    parts = urllib.parse.urlsplit(db_url)
    dbname = parts.path.strip().lstrip("/")
    if not dbname:
        raise HTTPException(status_code=400, detail="db_url must include a database name")

    owner = db.find_agent_by_dbname(dbname)
    if owner is not None and owner != aid:
        raise HTTPException(
            status_code=409,
            detail=f"database '{dbname}' is already used by agent {owner}"
        )

    db.register_db_url(aid, db_url)

    try:
        pool = await db.get_pool(aid)
    except asyncpg.InvalidCatalogNameError:
        raise HTTPException(
            status_code=400,
            detail=f"database '{dbname}' does not exist on the Postgres server"
        )
    except (asyncpg.InvalidPasswordError, asyncpg.CannotConnectNowError, asyncpg.PostgresError, OSError) as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

    existing = await pool.fetchrow(
        "SELECT llm_api_key, gogi_api_key FROM agents WHERE agent_id = $1", aid
    )
    new_llm_key = req.llm_api_key.strip() if req.llm_api_key else ""
    if (not new_llm_key or new_llm_key.startswith("••••")) and existing and existing["llm_api_key"]:
        new_llm_key = existing["llm_api_key"]

    new_gogi_key = req.gogi_api_key.strip() if req.gogi_api_key else ""
    if (not new_gogi_key or new_gogi_key.startswith("••••")) and existing and existing["gogi_api_key"]:
        new_gogi_key = existing["gogi_api_key"]

    await pool.execute(
        """
        INSERT INTO agents (agent_id, name, model, llm_api_key, gogi_api_key, gogi_mcp_url, tokens, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, now())
        ON CONFLICT (agent_id) DO UPDATE SET
          name = EXCLUDED.name,
          model = EXCLUDED.model,
          llm_api_key = EXCLUDED.llm_api_key,
          gogi_api_key = EXCLUDED.gogi_api_key,
          gogi_mcp_url = EXCLUDED.gogi_mcp_url,
          tokens = EXCLUDED.tokens,
          updated_at = now()
        """,
        aid, req.name, req.model, new_llm_key, new_gogi_key, req.gogi_mcp_url, req.tokens
    )

    return {
        "status": "success",
        "configured": True,
        "db_url_masked": db.mask_dsn(db_url),
    }


@app.get("/api/agents/{agent_id}/settings")
async def get_agent_settings(agent_id: str):
    aid = str(agent_id).strip()
    db_url = db.get_db_url(aid)
    if not db_url:
        raise HTTPException(status_code=404, detail=f"Agent '{aid}' not registered")
    try:
        pool = await db.get_pool(aid)
        row = await pool.fetchrow(
            "SELECT agent_id, name, model, llm_api_key, gogi_api_key, gogi_mcp_url, tokens, updated_at FROM agents WHERE agent_id = $1",
            aid
        )
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    if not row:
        raise HTTPException(status_code=404, detail=f"Agent '{aid}' not configured")

    return {
        "agent_id": row["agent_id"],
        "name": row["name"],
        "model": row["model"] or "",
        "llm_api_key": mask_key(row["llm_api_key"]),
        "gogi_api_key": mask_key(row["gogi_api_key"]),
        "gogi_mcp_url": row["gogi_mcp_url"] or "",
        "tokens": row["tokens"] or 1024,
        "db_url_masked": db.mask_dsn(db_url),
        "updated_at": row["updated_at"].isoformat() if row["updated_at"] else "",
    }


@app.get("/api/agents/{agent_id}/status")
async def get_agent_status(agent_id: str):
    aid = str(agent_id).strip()
    db_url = db.get_db_url(aid)
    if not db_url:
        return {"ready": False, "missing": ["db_url", "model", "llm_api_key", "gogi_mcp_url"]}

    try:
        pool = await db.get_pool(aid)
        row = await pool.fetchrow(
            "SELECT model, llm_api_key, gogi_mcp_url FROM agents WHERE agent_id = $1",
            aid
        )
    except Exception:
        row = None

    missing = []
    if not row:
        missing = ["model", "llm_api_key", "gogi_mcp_url"]
    else:
        if not (row["model"] and row["model"].strip()):
            missing.append("model")
        if not (row["llm_api_key"] and row["llm_api_key"].strip()):
            missing.append("llm_api_key")
        if not (row["gogi_mcp_url"] and row["gogi_mcp_url"].strip()):
            missing.append("gogi_mcp_url")

    return {
        "ready": len(missing) == 0,
        "missing": missing
    }


# --- Chat & Telemetry Endpoints ---
@app.post("/api/chat")
async def chat_endpoint(req: ChatRequest):
    """Receives a user chat and resolves model, API keys, MCP, and limits from the agent DB row."""
    try:
        result = await process_chat(
            agent_id=req.agent_id,
            session_id=req.session_id,
            user_message=req.message
        )
        return result
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/chat/sessions")
async def chat_sessions(agent_id: str):
    return {"sessions": await list_chat_sessions(agent_id)}


@app.get("/api/chat/sessions/{session_id}")
async def chat_session_details(session_id: str, agent_id: str):
    session = await get_chat_session(agent_id, session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="Chat session not found")
    return session


@app.get("/api/chat/sessions/{session_id}/messages")
async def chat_session_messages(
    session_id: str,
    agent_id: str,
    limit: int = 50,
    before_seq: Optional[int] = None,
):
    return {
        "messages": await get_chat_messages(agent_id, session_id, limit, before_seq)
    }


@app.delete("/api/chat/sessions/{session_id}")
async def remove_chat_session(session_id: str, agent_id: str):
    deleted = await delete_chat_session(agent_id, session_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Chat session not found")
    return {"status": "success"}


@app.patch("/api/chat/sessions/{session_id}")
async def update_chat_session_title(
    session_id: str, req: RenameChatSessionRequest
):
    try:
        session = await rename_chat_session(req.agent_id, session_id, req.title)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if session is None:
        raise HTTPException(status_code=404, detail="Chat session not found")
    return session


@app.get("/api/chat/{session_id}")
async def get_chat(session_id: str, agent_id: Optional[str] = None):
    """Fetches the entire chat thread (for reloading old chats)."""
    messages = await get_thread_history(agent_id or "", session_id)
    return {"messages": messages}


@app.get("/api/logs/{agent_id}")
async def get_logs(agent_id: str):
    """Fetches the background system logs (executions/errors)."""
    logs = await get_recent_logs(agent_id, limit=50)
    return {"logs": logs}


@app.get("/api/actions/{agent_id}")
async def get_actions(
    agent_id: str,
    page: int = 1,
    strategy_id: Optional[int] = None,
):
    if page < 1:
        raise HTTPException(status_code=400, detail="page must be greater than or equal to 1")
    if strategy_id is not None and strategy_id < 1:
        raise HTTPException(status_code=400, detail="strategy_id must be greater than or equal to 1")

    return await get_actions_page(
        agent_id=agent_id,
        page=page,
        page_size=6,
        strategy_id=strategy_id,
    )


@app.get("/health")
async def health_check():
    return {"status": "ok", "scheduler_running": scheduler is not None}


@app.get("/api/agent/state/{agent_id}")
async def get_agent_state(agent_id: str):
    tape = await get_latest_tape(agent_id)
    logs = await get_recent_logs(agent_id)
    return {
        "tape": tape,
        "logs": logs,
        "activityLabel": "Watching" if tape or logs else "Idle"
    }


@app.get("/api/agent/policy/{agent_id}")
@app.get("/api/policy")
async def get_agent_policy(agent_id: Optional[str] = None):
    """Returns active risk rules, broker limits, and policy configuration for the agent."""
    rules = await get_all_rules()
    symbols = []
    if agent_id:
        target_id = ID_TO_NAME.get(str(agent_id).strip(), str(agent_id).strip())
        for k in rules:
            if k.startswith(f"{target_id}_") or k.startswith(f"{agent_id}_"):
                symbols.append(k.rsplit("_", 1)[1])
    else:
        for k in rules:
            parts = k.rsplit("_", 1)
            if len(parts) > 1:
                symbols.append(parts[1])

    return {
        "is_active": True,
        "mcp_require_confirm": False,
        "max_order_size": 10000,
        "max_daily_loss": 500,
        "max_total_capital": 50000,
        "total_ai_trading_power_usd": 25000,
        "allowed_side": "both",
        "allowed_symbols": list(set(symbols)) if symbols else ["BTCUSD", "ETHUSD", "SOLUSD"],
        "allowed_days": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
        "trading_hours_start": "00:00",
        "trading_hours_end": "23:59",
        "timezone": "UTC",
        "updated_at": datetime.now(timezone.utc).isoformat()
    }
