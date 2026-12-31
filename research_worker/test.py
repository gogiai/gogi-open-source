import asyncio
import json
import websockets

async def test_kraken():
    print("--- Testing Kraken (BTC/USD) ---")
    try:
        async with websockets.connect("wss://ws.kraken.com/") as ws:
            print("✅ CONNECTED to Kraken")
            # Subscribe to ticker for BTC/USD
            sub = {
                "event": "subscribe",
                "pair": ["BTC/USD"],
                "subscription": {"name": "ticker"}
            }
            await ws.send(json.dumps(sub))
            msg = await asyncio.wait_for(ws.recv(), timeout=10.0)
            print(f"📥 DATA: {msg[:200]}...\n")
    except Exception as e:
        print(f"❌ Kraken Error: {e}\n")

if __name__ == "__main__":
    asyncio.run(test_kraken())