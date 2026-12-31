import asyncio
import uuid
import httpx
from datetime import datetime, timezone

from src.config import Config
from src.mcp.client import get_policy
from src.storage.memory import save_validation

async def _call_research_worker(symbol: str, market_type: str) -> dict:
    
    """
    Calls research-worker's live connection pool endpoint.
    Returns the flat payload with the "prices" dictionary.
    """
    # Clean BTCUSD -> BTC (but leave XAUUSD alone)
    clean_symbol = symbol.upper()
    if clean_symbol.endswith("USD") and clean_symbol not in ["XAUUSD", "XAGUSD"]:
        clean_symbol = clean_symbol[:-3]

    research_worker_url = Config.RESEARCH_WORKER_URL.strip().rstrip("/")
    if not research_worker_url:
        return {
            "error": "Research Worker URL is not configured",
            "payload": {"symbol": clean_symbol, "asset_type": market_type},
        }

    url = f"{research_worker_url}/api/price"
    payload = {"symbol": clean_symbol, "asset_type": market_type}
    
    try:
        async with httpx.AsyncClient(timeout=Config.HTTP_TIMEOUT) as client:
            r = await client.post(url, json=payload)
            r.raise_for_status()
            return r.json()
    except Exception as e:
         return {
            "error": f"{type(e).__name__}: {e or '(no message)'}",
            "url": url,
            "payload": payload,
        }

def _compare_prices(intent: dict, research: dict) -> dict:
    """
    Compares the Gogi price against all live sources fetched by the Research Worker.
    """
    # Get Gogi price from the Agent's intent
    gogi_price = intent.get("gogi_price")
    if not isinstance(gogi_price, (int, float)):
        gogi_price = intent.get("price") # Fallback to 'price' if 'gogi_price' is missing
        
    gogi_price = float(gogi_price) if isinstance(gogi_price, (int, float)) else None
    
    # Get all live prices from the Research Worker
    research_prices = research.get("prices", {})
    
    sources_comparison = {}
    overall_match = False
    has_valid_data = False

    for provider, ext_price in research_prices.items():
        if not isinstance(ext_price, (int, float)):
            continue
            
        ext_price = float(ext_price)
        has_valid_data = True
        
        # Calculate gap
        gap = round(ext_price - gogi_price, 4) if gogi_price else None
        
        # Determine if this specific source matches Gogi (within 0.1%)
        is_match = False
        if gap is not None and gogi_price > 0:
            is_match = (abs(gap) / gogi_price) <= 0.001
            
        if is_match:
            overall_match = True

        sources_comparison[provider] = {
            "price": ext_price,
            "gap": gap,
            "match": is_match
        }

    # Overall status logic
    status = "unavailable"
    if gogi_price and has_valid_data:
        # If ANY source matches Gogi, we consider it a match.
        status = "match" if overall_match else "Gap"
    elif not gogi_price:
        status = "no_gogi_price"

    return {
        "gogi_price": gogi_price,
        "sources": sources_comparison,
        "status": status
    }

async def validate_intent(intent: dict) -> dict:
    """
    Core validator flow:
      1. Extract symbol + market_type from agent intent
      2. Call research-worker (Live Connection Pool) for the live prices
      3. Fetch Gogi policy via MCP
      4. Compare Gogi price against all live sources
    """
    symbol = intent.get("symbol", "").upper()
    market_type = intent.get("market_type", "").lower()

    if not symbol or not market_type:
        return {"error": "Intent must include 'symbol' and 'market_type'"}

    research = await _call_research_worker(symbol, market_type)
    
    try:
        policy = await asyncio.wait_for(get_policy(), timeout=12)
    except Exception as error:
        policy = {"error": f"{type(error).__name__}: {error or '(no message)'}"}
        
    comparison = _compare_prices(intent, research)

    validation = {
        "validation_id": f"val_{uuid.uuid4().hex[:8]}",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "intent": intent,
        "research": research,
        "policy": policy,
        "comparison": comparison,
        "status": comparison["status"],
    }

    await save_validation(validation)
    return validation