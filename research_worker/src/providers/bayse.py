import json
import asyncio
import websockets
from src.database import db

async def run_bayse_stream(sub_queue: asyncio.Queue):
    url = "wss://socket.bayse.markets/ws/v1/realtime"
    
    while True:
        try:
            async with websockets.connect(url, ping_interval=20) as ws:
                db.set_provider_status("bayse", "connected")
                print("[Bayse] Connected.")
                
                async def subscribe_worker():
                    while True:
                        sym = await sub_queue.get()
                        db.add_subscription("bayse", sym) # <--- Tracking added here
                        clean_sym = sym.replace("/", "").upper()
                        msg = {
                            "type": "subscribe",
                            "channel": "asset_prices",
                            "symbols": [clean_sym]
                        }
                        await ws.send(json.dumps(msg))
                        print(f"[Bayse] Subscribed to {clean_sym}")

                sub_task = asyncio.create_task(subscribe_worker())
                
                async for message in ws:
                    for line in message.split("\n"):
                        if not line.strip():
                            continue
                        data = json.loads(line)
                        if data.get("type") == "asset_price":
                            price_data = data.get("data", {})
                            raw_sym = price_data.get("symbol", "")
                            price = price_data.get("price")
                            if price is not None:
                                db.update_price(raw_sym, "bayse", float(price))

        except Exception as e:
            db.log_reconnect("bayse", str(e))
            print(f"[Bayse] Error: {e} - Reconnecting in 5s...")
            await asyncio.sleep(5)
        finally:
            if 'sub_task' in locals():
                sub_task.cancel()