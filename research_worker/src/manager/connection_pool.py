import asyncio
from src.database import db
from src.providers.finnhub import run_finnhub_stream
from src.providers.tiingo import run_tiingo_stream
from src.providers.binance import run_binance_stream
from src.providers.coinbase import run_coinbase_stream
from src.providers.bayse import run_bayse_stream

# Define which providers must respond for each asset class
EXPECTED_PROVIDERS = {
    "crypto": {"binance", "coinbase"},
    "stocks": {"finnhub", "tiingo"},
    "forex": {"bayse"},
    "commodity": {"bayse"},
}

class ConnectionPool:
    def __init__(self):
        self.queues = {
            "finnhub": asyncio.Queue(), "tiingo": asyncio.Queue(),
            "binance": asyncio.Queue(), "coinbase": asyncio.Queue(),
            "bayse": asyncio.Queue()
        }
        self.started = False

    def start(self):
        if not self.started:
            asyncio.create_task(run_finnhub_stream(self.queues["finnhub"]))
            asyncio.create_task(run_tiingo_stream(self.queues["tiingo"]))
            asyncio.create_task(run_binance_stream(self.queues["binance"]))
            asyncio.create_task(run_coinbase_stream(self.queues["coinbase"]))
            asyncio.create_task(run_bayse_stream(self.queues["bayse"]))
            self.started = True

    async def get_price(self, symbol: str, asset_type: str):
        symbol = symbol.upper()
        asset_type = asset_type.lower()
        expected = EXPECTED_PROVIDERS.get(asset_type, set())

        conn = db.get_connection(symbol)
        if not conn:
            db.save_connection(symbol, asset_type)
            print(f"[Pool] Subscribing to {symbol} ({asset_type})")

            if asset_type == "stocks":
                await self.queues["finnhub"].put(symbol)
                await self.queues["tiingo"].put(symbol)
            elif asset_type == "crypto":
                await self.queues["binance"].put(symbol)
                await self.queues["coinbase"].put(symbol)
            elif asset_type in ["forex", "commodity"]:
                await self.queues["bayse"].put(symbol)

        # Wait until ALL expected providers have returned a price, or 8 seconds timeout
        conn = db.get_connection(symbol)
        for _ in range(80):  # 80 * 0.1s = 8 seconds
            conn = db.get_connection(symbol)
            received = set(conn["prices"].keys()) if conn else set()
            if expected and expected.issubset(received):
                break  # All providers reported, stop waiting
            await asyncio.sleep(0.1)

        return conn

# Singleton instance
pool = ConnectionPool()