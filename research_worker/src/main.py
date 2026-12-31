from contextlib import asynccontextmanager
from typing import Literal, Optional
import asyncio
import os

# 1. Load .env BEFORE importing modules that may read env at import time
from dotenv import load_dotenv
load_dotenv()

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from src.manager.connection_pool import pool
from src.database import db
from src.logger import logger

# 4. Serialize pool start/restart
_pool_lock = asyncio.Lock()


# 2. Replace deprecated on_event with lifespan
@asynccontextmanager
async def lifespan(app: FastAPI):
    database_url = os.getenv("DATABASE_URL", "").strip()
    if database_url:
        try:
            await db.configure(database_url)
            logger.info("Database configured from DATABASE_URL.")
        except Exception:
            logger.exception("Failed to configure database from DATABASE_URL")

    # 3. Auto-start the pool if keys are already configured in .env
    finnhub = os.getenv("FINNHUB_API_KEY", "").strip()
    tiingo = os.getenv("TIINGO_API_KEY", "").strip()
    if finnhub and tiingo:
        logger.info("API keys found in environment. Starting connection pool...")
        pool.start()
    else:
        logger.warning(
            "System paused. Waiting for frontend server and database configuration..."
        )
    yield
    # 6. Stop both pools on shutdown
    if pool.started:
        try:
            await pool.stop()          # add this method to ConnectionPool if missing
        except Exception:
            logger.exception("Error stopping connection pool")
    await db.close_pool()


app = FastAPI(title="Live Price Connection Pool", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class PriceRequest(BaseModel):
    symbol: str = Field(..., min_length=1, max_length=32)
    asset_type: Literal["stock", "crypto", "forex", "etf"]   # 10. validate


class ApiKeysRequest(BaseModel):
    finnhub_key: str = Field(..., min_length=1)
    tiingo_key: str = Field(..., min_length=1)


class AgentSettingsRequest(BaseModel):
    agent_id: str
    name: str = "Research"
    server_url: Optional[str] = ""
    db_url: str
    model: Optional[str] = ""
    llm_api_key: Optional[str] = ""
    gogi_api_key: Optional[str] = ""
    gogi_mcp_url: Optional[str] = ""
    tokens: Optional[int] = 1024


@app.post("/api/agents/{agent_id}/settings")
async def save_agent_settings(agent_id: str, req: AgentSettingsRequest):
    # 9. Reject path/body mismatch
    if req.agent_id and req.agent_id != agent_id:
        raise HTTPException(
            status_code=400, detail="agent_id in path does not match body"
        )

    try:
        await db.configure(req.db_url, req.server_url or "", agent_id, req.name)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))

    # 7. Persist extra fields — requires db.configure() to accept them
    #    (see note below). If you cannot change db.configure, remove this block
    #    and drop these fields from AgentSettingsRequest instead.
    await db.update_settings_extra(
        agent_id,
        model=req.model or "",
        llm_api_key=req.llm_api_key or "",
        gogi_api_key=req.gogi_api_key or "",
        gogi_mcp_url=req.gogi_mcp_url or "",
        tokens=req.tokens or 1024,
    )

    await db.add_log("info", f"Research agent {agent_id} connected to PostgreSQL")
    return {
        "status": "success",
        "configured": True,
        "db_url_masked": db.mask_dsn(req.db_url),
    }


@app.get("/api/agents/{agent_id}/settings")
async def get_agent_settings(agent_id: str):
    row = await db.get_settings(agent_id)
    if not row:
        raise HTTPException(status_code=404, detail="Agent database is not configured")
    # 8. Return persisted values instead of hard-coded defaults
    return {
        "agent_id": row["agent_id"],
        "name": row["name"],
        "server_url": row["server_url"] or "",
        "model": row.get("model", "") if hasattr(row, "get") else "",
        "llm_api_key": row.get("llm_api_key", "") if hasattr(row, "get") else "",
        "gogi_api_key": row.get("gogi_api_key", "") if hasattr(row, "get") else "",
        "gogi_mcp_url": row.get("gogi_mcp_url", "") if hasattr(row, "get") else "",
        "tokens": (row.get("tokens", 1024) if hasattr(row, "get") else 1024),
        "db_url_masked": db.mask_dsn(row["db_url"]),
    }


@app.get("/api/agents/{agent_id}/status")
async def get_agent_status(agent_id: str):
    row = await db.get_settings(agent_id)
    if row:
        return {"ready": True, "missing": [], "connected": True}
    return {"ready": False, "missing": ["db_url"], "connected": False}


@app.post("/api/setup-keys")
async def setup_keys(req: ApiKeysRequest):
    """Accepts Finnhub and Tiingo keys from the frontend, updates memory, and starts the pool."""
    finnhub = req.finnhub_key.strip()
    tiingo = req.tiingo_key.strip()
    if not finnhub or not tiingo:
        raise HTTPException(status_code=400, detail="Both keys are required.")

    async with _pool_lock:                       # 4. atomic start
        os.environ["FINNHUB_API_KEY"] = finnhub
        os.environ["TIINGO_API_KEY"] = tiingo

        if not pool.started:
            logger.info("🔑 API Keys received from frontend. Starting Connection Pool now...")
            pool.start()
            message = "Keys applied. System is running."
        else:
            # 5. Warn that the running pool still holds the old keys
            logger.warning(
                "🔄 API Keys updated, but pool is already running. "
                "Restart the pool for the new keys to take effect."
            )
            # If ConnectionPool exposes restart():
            # await pool.restart()
            message = "Keys updated in environment. Pool restart required for new keys."

    return {"status": "success", "message": message}


@app.post("/api/price")
async def get_live_price(req: PriceRequest):
    if not pool.started:
        raise HTTPException(
            status_code=503,
            detail="System is waiting for API keys. Please POST to /api/setup-keys first.",
        )

    logger.info(f"REQUEST: {req.symbol} ({req.asset_type})")
    data = await pool.get_price(req.symbol, req.asset_type)

    if not data or not data.get("prices"):
        # 12. Timeout is not a 200
        raise HTTPException(
            status_code=504,
            detail=f"Timeout waiting for price for {req.symbol}",
        )

    response = {
        "symbol": req.symbol.upper(),
        "type": req.asset_type,
        "prices": data["prices"],
        "status": "live",
    }
    logger.info(f"DELIVERED: {response}")
    return response


@app.get("/api/providers/health")
async def provider_health():
    return {"providers": db.get_provider_health()}


@app.get("/api/logs")
async def get_logs():
    return {"logs": await db.get_logs(50)}


@app.get("/health")
async def health():
    return {
        "status": "healthy",
        "pool_started": pool.started,
        "database_connected": db.is_configured(),
    }