import os, json, asyncio, websockets
from dotenv import load_dotenv
from src.database import db

load_dotenv()

async def run_tiingo_stream(sub_queue: asyncio.Queue):
    token = os.getenv("TIINGO_API_KEY")
    url = "wss://api.tiingo.com/iex"

    while True:
        try:
            async with websockets.connect(url, ping_interval=20) as ws:
                db.set_provider_status("tiingo", "connected")
                print("[Tiingo] Connected.")
                
                async def subscribe_worker():
                    while True:
                        sym = await sub_queue.get()
                        db.add_subscription("tiingo", sym)
                        sub = {
                            "eventName": "subscribe", 
                            "authorization": token, 
                            "eventData": {"thresholdLevel": 6, "tickers": [sym]}
                        }
                        await ws.send(json.dumps(sub))
                        
                sub_task = asyncio.create_task(subscribe_worker())
                
                async for message in ws:
                    data = json.loads(message)
                    
                    if data.get("messageType") == "A":
                        raw_data = data.get("data", [])
                        # Tiingo sends [timestamp, ticker, price] at thresholdLevel 6
                        if len(raw_data) >= 3:
                            ticker_symbol = raw_data[1].upper() # Converts "aapl" to "AAPL"
                            last_price = raw_data[2]
                            
                            if last_price is not None:
                                print(f"[Tiingo] Live Price: {ticker_symbol} = {last_price}")
                                db.update_price(ticker_symbol, "tiingo", float(last_price))

        except Exception as e:
            db.log_reconnect("tiingo", str(e))
            print(f"[Tiingo] Error: {e} - Reconnecting in 5s...")
            await asyncio.sleep(5)
        finally:
            if 'sub_task' in locals(): 
                sub_task.cancel()