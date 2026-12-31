import httpx
import json

GOGI_API_KEY = "gogi_live_m2EbvLIofvv0JfNoDiVvNpDYAArXqgoM8XOGwliI62g"
URL = "https://api.gogi.ai/api/mcp/stream"

headers = {
    "Authorization": f"Bearer {GOGI_API_KEY}",
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream"
}

with httpx.Client(timeout=15) as client:
    print("1. Initializing session...")
    init_payload = {
        "jsonrpc": "2.0", "method": "initialize", "id": 1,
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "test", "version": "1.0"}
        }
    }
    res = client.post(URL, headers=headers, json=init_payload)
    session_id = res.headers.get("mcp-session-id")
    print(f"   Session ID: {session_id}")

    if not session_id:
        print("Failed to get session ID. Stopping.")
        exit(1)

    # Add session ID to headers for all future requests
    headers["mcp-session-id"] = session_id

    print("2. Sending initialized notification...")
    client.post(URL, headers=headers, json={"jsonrpc": "2.0", "method": "notifications/initialized"})

    print("3. Calling get_market_data for BTC-USD...")
    tool_payload = {
        "jsonrpc": "2.0", "method": "tools/call", "id": 2,
        "params": {"name": "get_market_data", "arguments": {"symbol": "BTC-USD"}}
    }
    res = client.post(URL, headers=headers, json=tool_payload)
    
    print("\n--- RAW RESPONSE ---")
    print(res.text)