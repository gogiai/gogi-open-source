import json, asyncio, websockets
from src.database import db

async def run_binance_stream(sub_queue: asyncio.Queue):
    while True:
        try:
            async with websockets.connect("wss://stream.binance.com:9443/ws", ping_interval=20) as ws:
                db.set_provider_status("binance", "connected")
                print("[Binance] Connected.")
                async def subscribe_worker():
                    while True:
                        sym = await sub_queue.get()
                        db.add_subscription("binance", sym)  # <--- ADD THIS LINE HERE
                        b_sym = f"{sym.lower()}usdt"
                        await ws.send(json.dumps({"method": "SUBSCRIBE", "params": [f"{b_sym}@trade"], "id": 1}))
                sub_task = asyncio.create_task(subscribe_worker())
                async for message in ws:
                    data = json.loads(message)
                    if data.get("e") == "trade":
                        db.update_price(data["s"].replace("USDT", ""), "binance", float(data["p"]))
        except Exception as e:
            db.log_reconnect("binance", str(e))
            print(f"[Binance] Error: {e} - Reconnecting...")
            await asyncio.sleep(5)
        finally:
            if 'sub_task' in locals(): sub_task.cancel()