from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import Optional
import json
from typing import Any

from src.api.validator import validate_intent
from src.config import (
    load_research_worker_url,
    set_research_worker_url,
)
from src.storage.memory import (
    list_validations,
    get_validation,
    configure,
    get_settings,
    close_pool,
    mask_dsn,
    is_configured,
)

app = FastAPI(title="Validator Agent")

from fastapi.middleware.cors import CORSMiddleware
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

class IntentRequest(BaseModel):
    agent_id: str
    action: str
    symbol: str
    market_type: str
    price: Optional[float] = None
    gogi_price: Optional[float] = None
    gogi_chart_price: Optional[float] = None
    trend: Optional[str] = None

class AgentSettingsRequest(BaseModel):
    agent_id: str
    name: str = "Validator"
    server_url: Optional[str] = ""
    db_url: str
    research_worker_url: Optional[str] = ""
    research_worker_api: Optional[str] = ""
    researchWorkerUrl: Optional[str] = ""
    researchWorkerApi: Optional[str] = ""
    model: Optional[str] = ""
    llm_api_key: Optional[str] = ""
    gogi_api_key: Optional[str] = ""
    gogi_mcp_url: Optional[str] = ""
    tokens: Optional[int] = 1024

@app.on_event("shutdown")
async def shutdown_event():
    await close_pool()

@app.post("/api/agents/{agent_id}/settings")
async def save_agent_settings(agent_id: str, req: AgentSettingsRequest):
    try:
        research_worker_url = (
            req.research_worker_url
            or req.research_worker_api
            or req.researchWorkerUrl
            or req.researchWorkerApi
        )
        if research_worker_url:
            set_research_worker_url(research_worker_url)
        await configure(req.db_url, req.server_url or "", agent_id, req.name)
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))
    return {
        "status": "success",
        "configured": True,
        "db_url_masked": mask_dsn(req.db_url),
        "research_worker_url": load_research_worker_url(),
    }


@app.post("/api/research-worker")
async def save_research_worker(payload: dict[str, Any]):
    research_worker_url = (
        payload.get("research_worker_url")
        or payload.get("research_worker_api")
        or payload.get("research_api_url")
        or payload.get("researchWorkerUrl")
        or payload.get("researchWorkerApi")
        or payload.get("url")
    )
    if not isinstance(research_worker_url, str):
        raise HTTPException(status_code=400, detail="research_worker_url is required")
    try:
        saved_url = set_research_worker_url(research_worker_url)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    return {"status": "success", "research_worker_url": saved_url}


@app.get("/api/research-worker")
async def get_research_worker():
    return {"research_worker_url": load_research_worker_url()}


@app.post("/api/agents/{agent_id}/research-worker")
async def save_agent_research_worker(agent_id: str, payload: dict[str, Any]):
    return await save_research_worker(payload)


@app.get("/api/agents/{agent_id}/research-worker")
async def get_agent_research_worker(agent_id: str):
    return await get_research_worker()

@app.get("/api/agents/{agent_id}/settings")
async def get_agent_settings(agent_id: str):
    row = await get_settings(agent_id)
    if not row:
        raise HTTPException(status_code=404, detail="Agent database is not configured")
    return {
        "agent_id": row["agent_id"],
        "name": row["name"],
        "server_url": row["server_url"] or "",
        "research_worker_url": load_research_worker_url(),
        "model": "",
        "llm_api_key": "",
        "gogi_api_key": "",
        "gogi_mcp_url": "",
        "tokens": 1024,
        "db_url_masked": mask_dsn(row["db_url"]),
    }

@app.get("/api/agents/{agent_id}/status")
async def get_agent_status(agent_id: str):
    row = await get_settings(agent_id)
    if row:
        research_worker_url = load_research_worker_url()
        missing = [] if research_worker_url else ["research_worker_url"]
        return {"ready": not missing, "missing": missing, "connected": True}
    return {"ready": False, "missing": ["db_url"], "connected": False}

@app.post("/api/validate")
async def validate(request: IntentRequest):
    if not is_configured():
        raise HTTPException(status_code=503, detail="Validator database is not configured")

    intent = request.model_dump()
    
    # LOG: What was requested
    print("\n" + "="*50)
    print(f"📥 VALIDATOR REQUEST RECEIVED from {intent.get('agent_id')}:")
    print(json.dumps(intent, indent=2))
    
    # Process the validation
    result = await validate_intent(intent)
    
    # LOG: What was delivered
    print(f"📤 VALIDATOR DELIVERED RESPONSE:")
    print(json.dumps(result, indent=2))
    print("="*50 + "\n")
    
    return result

@app.get("/api/validations")
async def get_all():
    if not is_configured():
        raise HTTPException(status_code=503, detail="Validator database is not configured")
    return await list_validations()

@app.get("/api/validations/{validation_id}")
async def get_one(validation_id: str):
    if not is_configured():
        raise HTTPException(status_code=503, detail="Validator database is not configured")
    v = await get_validation(validation_id)
    return v if v else {"error": "not found"}

@app.get("/health")
async def health():
    database_connected = is_configured()
    return {
        "status": "ok" if database_connected else "degraded",
        "database_connected": database_connected,
    }