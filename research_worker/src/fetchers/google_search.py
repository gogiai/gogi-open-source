import asyncio
import yfinance as yf


def _to_yf_symbol(symbol: str, market_type: str) -> str:
    s = symbol.upper().replace("/", "")
    mt = market_type.lower()
    if mt == "crypto":
        return f"{s}-USD" if not s.endswith("-USD") else s
    if mt == "forex":
        return f"{s}=X" if not s.endswith("=X") else s
    if mt == "futures" and not s.endswith("=F") and not s.startswith("^"):
        return f"{s}=F"
    if mt == "indexes" and not s.startswith("^"):
        return f"^{s}"
    return s


def _fetch_price(yf_symbol: str):
    """
    Try fast_info first. If it fails (common for forex), fall back
    to the last close from history, which is reliable.
    """
    ticker = yf.Ticker(yf_symbol)

    # Method 1: fast_info (fast, but unreliable for forex)
    try:
        price = ticker.fast_info.get("last_price")
        if price is not None:
            return float(price)
    except Exception:
        pass

    # Method 2: history (reliable for all asset classes)
    try:
        hist = ticker.history(period="1d", interval="1m")
        if not hist.empty:
            return float(hist["Close"].iloc[-1])
    except Exception:
        pass

    return None


async def fetch_google_search(symbol: str, market_type: str, num_results: int = 1):
    """
    Returns the current price of any symbol via Yahoo Finance.
    The function name is kept for compatibility, but it returns a
    price dict, not search links.
    """
    yf_symbol = _to_yf_symbol(symbol, market_type)

    try:
        price = await asyncio.to_thread(_fetch_price, yf_symbol)
        if price is None:
            return {"symbol": symbol, "error": "price not found"}
        return {
            "symbol": symbol,
            "price": round(price, 6),
            "source": f"yahoo:{yf_symbol}",
        }
    except Exception as e:
        return {"symbol": symbol, "error": str(e)}