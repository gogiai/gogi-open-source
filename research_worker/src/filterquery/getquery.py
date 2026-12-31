from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from src.fetchers.market_data import fetch_market_data
from src.llm.agent import generate_query_json

app = FastAPI(title="Research Worker Query API")

class PromptRequest(BaseModel):
    prompt: str

@app.post("/api/research/query")
def get_query(request: PromptRequest):
    if not request.prompt:
        raise HTTPException(status_code=400, detail="Prompt cannot be empty")

    # 1. Send the raw text to the LLM to extract symbols and market types
    llm_output = generate_query_json(request.prompt)
    
    if not llm_output:
        raise HTTPException(status_code=500, detail="LLM failed to extract symbols or returned invalid JSON")

    combined_results = []
    
    # 2. Loop through the LLM's JSON array
    for item in llm_output:
        symbol = item.get("symbol")
        market_type = item.get("market_type")
        
        if not symbol or not market_type:
            continue
            
        # 3. Fetch market data for each extracted symbol
        data = fetch_market_data(symbol, market_type)
        
        combined_results.append({
            "symbol": symbol.upper(),
            "market_type": market_type.lower(),
            "data": data
        })
        
    return {
        "status": "success",
        "llm_extracted_queries": llm_output,
        "results": combined_results
    }

@app.get("/health")
def health_check():
    return {"status": "healthy"}