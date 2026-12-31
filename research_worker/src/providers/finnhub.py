import os, json, asyncio, websockets
from dotenv import load_dotenv
from src.database import db
load_dotenv()

async def run_finnhub_stream(sub_queue: asyncio.Queue):
    api_key = os.getenv("FINNHUB_API_KEY")
    url = f"wss://ws.finnhub.io?token={api_key}"

    while True:
        try:
            async with websockets.connect(url, ping_interval=20) as ws:
                db.set_provider_status("finnhub", "connected")
                print("[Finnhub] Connected.")
                async def subscribe_worker():
                    while True:
                        sym = await sub_queue.get()
                        db.add_subscription("finnhub", sym)  # <--- ADD THIS LINE HERE
                        await ws.send(json.dumps({"type": "subscribe", "symbol": sym}))
                sub_task = asyncio.create_task(subscribe_worker())
                async for message in ws:
                    data = json.loads(message)
                    if data.get("type") == "trade":
                        for trade in data.get("data", []):
                            db.update_price(trade["s"], "finnhub", float(trade["p"]))
        except Exception as e:
            db.log_reconnect("finnhub", str(e))
            print(f"[Finnhub] Error: {e} - Reconnecting...")
            await asyncio.sleep(5)
        finally:
            if 'sub_task' in locals(): sub_task.cancel()