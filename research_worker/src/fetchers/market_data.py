import yfinance as yf
import requests
import feedparser

from src.fetchers.provider_status import note








def _fetch_news(symbol: str, market_type: str):
    """
    Fetches up to 3 latest news links for a symbol using free RSS feeds.
    """
    symbol_upper = symbol.upper()
    feed_url = None

    try:
        if market_type == "crypto":
            # CoinDesk RSS feed
            feed_url = "https://www.coindesk.com/arc/outboundfeeds/rss/"
        elif market_type == "forex":
            # Investing.com Forex RSS feed
            feed_url = "https://www.investing.com/rss/news_14.rss"
        elif market_type in ("stocks", "futures", "indexes", "options", "rates"):
            feed_url = f"https://finance.yahoo.com/rss/headline?s={symbol_upper}"
        elif market_type == "commodities":
            # Investing.com Commodities RSS feed
            feed_url = "https://www.investing.com/rss/news_11.rss"

        if not feed_url:
            return []

        feed = feedparser.parse(feed_url)
        news_items = []

        # Extract the title and link from the latest 3 entries
        for entry in feed.entries[:3]:
            news_items.append({
                "title": entry.title,
                "link": entry.link
            })

        return news_items

    except Exception as e:
        # Return an empty list if the feed fails, so it doesn't break the whole response
        return []


def fetch_market_data(symbol: str, market_type: str):
    """
    Routes based on market_type and fetches current price + 3 timeframes + news.
    """
    market_type = market_type.lower()
    symbol = symbol.upper()
    
    timeframes = ["5m", "15m", "1h"]
    result = {
        "current_price": None,
        "candles": {},
        "news": []  # Add the news field here
    }

    try:
        if market_type == "crypto":
            result["current_price"] = _get_crypto_price(symbol)
            coinbase = _get_coinbase_price(symbol)
            result["coinbase_price"] = coinbase.get("price")
            result["coinbase_as_of"] = coinbase.get("as_of")
            for tf in timeframes:
                result["candles"][tf] = _fetch_binance_candles(symbol, tf)
                
        elif market_type in ["stocks", "forex", "commodities", "futures", "indexes", "options", "rates"]:
            result["current_price"] = _get_yfinance_price(symbol, market_type)
            for tf in timeframes:
                result["candles"][tf] = _fetch_yfinance_candles(symbol, market_type, tf)
                
        else:
            result["error"] = f"Unsupported market_type: {market_type}"
            return result

        # Fetch news for all supported market types
        result["news"] = _fetch_news(symbol, market_type)
            
    except Exception as e:
        result["error"] = str(e)

    return result




# --- CRYPTO HELPERS (Binance Free API) ---

def _get_coinbase_price(symbol: str):
    note("base")
    pair = symbol.upper().replace("-USD", "").replace("USD", "")
    url = f"https://api.coinbase.com/v2/prices/{pair}-USD/spot"
    try:
        res = requests.get(url, timeout=10, headers={"User-Agent": "gogi-research"})
        body = res.json()
        amount = ((body.get("data") or {}).get("amount"))
        price = float(amount) if amount is not None else None
        return {"price": price, "as_of": res.headers.get("Date")}
    except Exception:
        return {"price": None, "as_of": None}


def _get_crypto_price(symbol: str):
    note("coingecko")
    # Map common symbols to CoinGecko IDs
    coin_id_map = {
        "BTC": "bitcoin",
        "ETH": "ethereum",
        "SOL": "solana",
        "BNB": "binancecoin",
        "XRP": "ripple"
    }
    coin_id = coin_id_map.get(symbol.upper(), symbol.lower())

    url = f"https://api.coingecko.com/api/v3/simple/price?ids={coin_id}&vs_currencies=usd"
    res = requests.get(url, timeout=10).json()
    return res.get(coin_id, {}).get("usd")

def _fetch_binance_candles(symbol: str, timeframe: str):
    note("coingecko")
    # Map symbols to CoinGecko IDs
    coin_id_map = {
        "BTC": "bitcoin",
        "ETH": "ethereum",
        "SOL": "solana",
        "BNB": "binancecoin"
    }
    coin_id = coin_id_map.get(symbol.upper(), symbol.lower())

    # CoinGecko only supports certain intervals (1h, 4h, 1d)
    # For testing, we default to '1h' if the requested timeframe is unsupported
    interval_map = {"1h": "1h", "4h": "4h", "1d": "1d"}
    interval = interval_map.get(timeframe, "1h")

    # 'days' parameter controls the amount of historical data
    days = "1" if interval == "1h" else "7" if interval == "4h" else "30"

    url = f"https://api.coingecko.com/api/v3/coins/{coin_id}/ohlc?vs_currency=usd&days={days}"
    res = requests.get(url, timeout=10).json()

    candles = []
    # CoinGecko returns a list of [timestamp, open, high, low, close]
    for c in res[:10]:  # Limit to 10 entries
        candles.append({
            "timestamp": c[0],
            "open": float(c[1]),
            "high": float(c[2]),
            "low": float(c[3]),
            "close": float(c[4]),
            "volume": None  # CoinGecko's OHLC endpoint does not return volume
        })
    return candles

# --- STOCKS / FOREX / COMMODITIES HELPERS (Yahoo Finance) ---

def _format_yf_symbol(symbol: str, market_type: str):
    # Handle specific formatting for Yahoo Finance
    if market_type == "forex" and "=X" not in symbol:
        return symbol.replace("/", "") + "=X"
    if market_type == "commodities":
        comm_map = {"GOLD": "GC=F", "SILVER": "SI=F", "OIL": "CL=F", "XAU": "GC=F", "XAUUSD": "GC=F"}
        return comm_map.get(symbol, symbol)
    if market_type == "futures" and "=F" not in symbol and not symbol.startswith("^"):
        futures_map = {"GOLD": "GC=F", "SILVER": "SI=F", "OIL": "CL=F", "ES": "ES=F", "NQ": "NQ=F", "CL": "CL=F", "GC": "GC=F"}
        return futures_map.get(symbol, f"{symbol}=F")
    if market_type == "indexes":
        index_map = {"SPX": "^GSPC", "SP500": "^GSPC", "NDX": "^NDX", "DJI": "^DJI", "VIX": "^VIX"}
        return index_map.get(symbol, symbol if symbol.startswith("^") else f"^{symbol}")
    if market_type == "rates":
        rates_map = {"US10Y": "^TNX", "US02Y": "^IRX", "TNX": "^TNX"}
        return rates_map.get(symbol, symbol)
    return symbol

def _get_yfinance_price(symbol: str, market_type: str):
    note("yahoo")
    yf_symbol = _format_yf_symbol(symbol, market_type)
    ticker = yf.Ticker(yf_symbol)
    # fast_info is the quickest way to get current price
    return ticker.fast_info.get("last_price", None)

def _fetch_yfinance_candles(symbol: str, market_type: str, timeframe: str):
    note("yahoo")
    yf_symbol = _format_yf_symbol(symbol, market_type)
    ticker = yf.Ticker(yf_symbol)
    
    # Map intervals for Yahoo Finance (Updated for 5m, 15m, 1h)
    interval_map = {"5m": "5m", "15m": "15m", "1h": "1h"}
    interval = interval_map.get(timeframe, "1h")
    
    # Keep period="5d" to ensure we pull enough intraday data to slice from
    df = ticker.history(period="5d", interval=interval)
    
    candles = []
    for index, row in df.iterrows():
        candles.append({
            "timestamp": index.isoformat(),
            "open": round(row["Open"], 4),
            "high": round(row["High"], 4),
            "low": round(row["Low"], 4),
            "close": round(row["Close"], 4),
            "volume": float(row["Volume"])
        })
        
    # Return only the last 10 entries
    return candles[-10:]
