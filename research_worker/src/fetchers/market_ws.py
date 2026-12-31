import asyncio
import json
import websockets

# Global cache: key -> {timeframe: latest_candle}
_live_cache = {}
# Global background tasks: key -> asyncio.Task
_live_tasks = {}


async def _maintain_connection(key: str, url: str):
    """
    Background task: keeps the WS alive forever, updates the cache on each message.
    Reconnects automatically if the connection drops.
    """
    while True:
        try:
            async with websockets.connect(url) as ws:
                print(f"[WS {key}] Connected")
                async for message in ws:
                    data = json.loads(message)
                    tf = data.get("timeframe")
                    if tf:
                        _live_cache.setdefault(key, {})[tf] = data
        except Exception as e:
            print(f"[WS {key}] Error: {e} - reconnecting in 5s")
            await asyncio.sleep(5)


async def fetch_live_market_data(symbol: str, market_type: str):
    """
    Returns the latest cached candles for the requested symbol.

    - On first call for a symbol: starts a background WS task that stays connected
      forever and keeps the cache warm.
    - On subsequent calls: returns cached data instantly (no new WS connection).
    - Waits up to 5s for the first candle to arrive if the cache is still empty.
    """
    key = f"{symbol.upper()}:{market_type.lower()}"

    if key not in _live_tasks or _live_tasks[key].done():
        url = (
            f"ws://127.0.0.1:8000/ws/market"
            f"?symbol={symbol}"
            f"&market_type={market_type}"
            f"&subscriber=research_worker"
        )
        _live_tasks[key] = asyncio.create_task(_maintain_connection(key, url))
        print(f"[Cache {key}] Started background task")

    # Wait up to 5s for at least one timeframe to arrive
    for _ in range(50):
        if key in _live_cache and _live_cache[key]:
            return dict(_live_cache[key])
        await asyncio.sleep(0.1)

    # Return whatever we have (may be empty if provider is slow)
    return dict(_live_cache.get(key, {}))