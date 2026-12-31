import json, asyncio, websockets
from src.database import db

async def run_coinbase_stream(sub_queue: asyncio.Queue):
    while True:
        try:
            async with websockets.connect("wss://advanced-trade-ws.coinbase.com", ping_interval=20) as ws:
                db.set_provider_status("coinbase", "connected")
                print("[Coinbase] Connected.")
                async def subscribe_worker():
                    while True:
                        sym = await sub_queue.get()
                        db.add_subscription("coinbase", sym)  # <--- ADD THIS LINE HERE
                        sub = {"type": "subscribe", "product_ids": [f"{sym.upper()}-USD"], "channel": "ticker"}
                        await ws.send(json.dumps(sub))
                sub_task = asyncio.create_task(subscribe_worker())
                async for message in ws:
                    data = json.loads(message)
                    if data.get("channel") == "ticker":
                        for event in data.get("events", []):
                            for ticker in event.get("tickers", []):
                                sym = ticker["product_id"].replace("-USD", "")
                                db.update_price(sym, "coinbase", float(ticker["price"]))
        except Exception as e:
            db.log_reconnect("coinbase", str(e))
            print(f"[Coinbase] Error: {e} - Reconnecting...")
            await asyncio.sleep(5)
        finally:
            if 'sub_task' in locals(): sub_task.cancel()