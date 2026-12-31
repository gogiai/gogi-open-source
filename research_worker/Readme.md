
---

# research_worker/README.md

```markdown
# Research Worker

An aggregation service that pulls data from four independent sources for a given 
symbol and returns one structured JSON payload. Designed to be called by the Validator 
before it approves a trade intent.

Sources:
1. **Google search** — recent web mentions via DDGS (DuckDuckGo, free, no key)
2. **API data** — current price + historical candles (REST, free APIs)
3. **News** — RSS headlines from major financial publications
4. **Market Data service** — live candles/tick stream over WebSocket

---

## Requirements

- Python 3.11+
- pip
- The **market-data** service running on `127.0.0.1:8000`

## Install

```powershell
cd E:\Gogi_Workspace\research_worker
pip install -r requirements.txt
pip freeze > requirements.txt



Key dependencies:

fastapi, uvicorn — HTTP server

ddgs — DuckDuckGo search

feedparser — RSS parsing

yfinance — Stocks/forex data

requests — CoinGecko and REST calls

websockets — Live connection to market-data

Run
powershell
python -m uvicorn src.main1:app --host 127.0.0.1 --port 8001
--reload is fine here; if it restarts, the background WebSocket task reconnects in ~5s.

HTTP API
Single endpoint.

POST /api/research/aggregate
Body:

json
{
  "symbol": "BTC",
  "market_type": "crypto",
  "timeframes": "1m,5m,15m"
}
Field	Required	Default	Notes
symbol	✅	—	Any ticker
market_type	✅	—	crypto, stocks, forex
timeframes	❌	1m,5m,15m	Passed through to market-data
Response shape
json
{
  "symbol": "BTC",
  "market_type": "crypto",
  "sources": {
    "google_data": [ { "title": "...", "url": "...", "description": "..." } ],
    "api_data": {
      "current_price": 79463,
      "historical_candles": { "5m": [...], "15m": [...], "1h": [...] }
    },
    "news": [ { "title": "...", "link": "..." } ],
    "market_data_service": { "1m": {...}, "5m": {...}, "15m": {...} }
  }
}
How each source is fetched
1. google_data — DDGS (DuckDuckGo)
Runs query "<symbol> <market_type> price news" and returns top 3 results.

Auth: none

Cost: free

Limit: DuckDuckGo does not publish a hard rate limit, but aggressive querying
(more than ~1 every 2 seconds) triggers temporary blocks.

Fallback: empty array on error — request still succeeds.

2. api_data — REST fetchers
Routes by market_type:

Market	Source	Auth	Candle support
crypto	CoinGecko /coins/{id}/ohlc	none	1h, 4h, 1d only
stocks	Yahoo Finance via yfinance	none	1m, 5m, 15m, 1h, 1d
forex	Yahoo Finance (EURUSD=X)	none	1m, 5m, 15m, 1h, 1d
Limit: CoinGecko free tier — ~10–30 calls/min. yfinance — no published limit but throttled
after heavy use.

Returned: 10 most recent candles per timeframe.

3. news — RSS feeds
Market	Feed	Limit
crypto	CoinDesk	3 latest entries
forex	Investing.com	3 latest
stocks	Yahoo Finance ticker feed	3 latest
Auth: none

Cost: free

RSS feeds are unfiltered by symbol for crypto/forex (return general market news).
For stocks, the Yahoo feed can be symbol-specific.

4. market_data_service — WebSocket to market-data
Connects to ws://127.0.0.1:8000/ws/market with the requested symbol and timeframes.

This is the live source. api_data is for historical context, market_data_service
is what the scanner will use for real-time decisions.

How the WebSocket connection works (background task + cache)
src/fetchers/market_ws.py maintains a persistent background task per unique key.

On the first request for a key
Say POST /api/research/aggregate with {"symbol":"BTC","market_type":"crypto","timeframes":"1m,5m,15m"}:

Key is BTC:crypto:1m,5m,15m

Not in _live_tasks → create a background asyncio task

Task calls websockets.connect(...) to market-data

Task runs async for message in ws forever — updating _live_cache[key][timeframe] on every message

HTTP request waits (up to 5s) for 1m, 5m, 15m keys to all appear in cache

Returns cached data as market_data_service

The HTTP request does not own the connection — the background task does. The request only
reads from the cache.

On any subsequent request (even an hour later)
Key is in _live_tasks and the task is still running → skip creation entirely

Cache already has 1m, 5m, 15m → return instantly

Total round-trip: ~5ms instead of ~2s

If the connection drops
The background task's except branch catches the error, logs it, waits 5 seconds, and
reconnects automatically. The cache keeps the last-known value until new data arrives.

If market-data itself goes down
The WS reconnect loop keeps trying every 5s. Every HTTP request during this time returns
stale cache (or empty if never filled) but doesn't fail.

Local memory (to be moved to Azure DB)
Currently _live_cache and _live_tasks are module-level dictionaries in
market_ws.py. These hold:

Variable	Key	Value
_live_cache	<SYMBOL>:<market_type>:<timeframes>	{"1m": {...}, "5m": {...}, ...}
_live_tasks	same key	asyncio.Task object
Both are lost on process restart. The task reconnects on the next request, but the cache
starts empty again.

For production, consider persisting:

Latest candle per timeframe per symbol → store in Redis (fast) or Postgres (durable).

Subscriber registrations → already handled by market-data's DB.

For now, the cache is intentionally in-memory because:

Candles are time-sensitive and cheap to re-fetch (~2s)

Persisting them would require a TTL strategy anyway

The market-data service is the source of truth for what's streaming

Mock response (for validator integration testing)
Use this to fake the research worker's output when the validator is being tested
without the real endpoint:

json
{
  "symbol": "BTC",
  "market_type": "crypto",
  "sources": {
    "google_data": [
      {
        "title": "Bitcoin ETF inflows hit record $2.1B",
        "url": "https://example.com/btc-etf",
        "description": "Institutional demand continues to accelerate..."
      }
    ],
    "api_data": {
      "current_price": 79463.0,
      "historical_candles": {
        "5m": [
          {"timestamp": 1793025000000, "open": 79602, "high": 80086, "low": 79504, "close": 79761, "volume": null},
          {"timestamp": 1793026800000, "open": 79740, "high": 80293, "low": 79614, "close": 80286, "volume": null}
        ]
      }
    },
    "news": [
      {
        "title": "Now is the time to accumulate bitcoin, Galaxy says",
        "link": "https://www.coindesk.com/markets/2026/10/27/..."
      }
    ],
    "market_data_service": {
      "1m": {
        "provider": "binance",
        "symbol": "BTCUSDT",
        "timeframe": "1m",
        "open": 80286.0,
        "high": 80301.0,
        "low": 80270.0,
        "close": 80295.0,
        "volume": 3.2,
        "is_closed": false,
        "timestamp": 1793026860000
      },
      "5m": {
        "provider": "binance",
        "symbol": "BTCUSDT",
        "timeframe": "5m",
        "open": 79740.0,
        "high": 80293.0,
        "low": 79614.0,
        "close": 80295.0,
        "volume": 41.7,
        "is_closed": false,
        "timestamp": 1793026800000
      },
      "15m": {
        "provider": "binance",
        "symbol": "BTCUSDT",
        "timeframe": "15m",
        "open": 79740.0,
        "high": 80293.0,
        "low": 79614.0,
        "close": 80295.0,
        "volume": 41.7,
        "is_closed": false,
        "timestamp": 1793026800000
      }
    }
  }
}
Provider limits summary
Source	Auth	Cost	Rate limit	Notes
DDGS (Google search)	None	Free	~1 query/2s before throttling	Returns 3 results
CoinGecko (crypto OHLC)	None	Free	~10–30 req/min	No volume in OHLC
yfinance (stocks/forex)	None	Free	Soft-throttled	10 candles per timeframe
CoinDesk RSS (crypto news)	None	Free	Unlimited	3 latest
Investing.com RSS (forex news)	None	Free	Unlimited	3 latest
Yahoo Finance RSS (stocks news)	None	Free	Unlimited	3 latest, symbol-specific
market-data WS	None (internal)	Free	No limit	Live candles/ticks
File structure
text
src/
├── main.py                        # FastAPI app + POST /api/research/aggregate
├── config.py                      # Env vars and symbol config
├── formatter.py                   # Legacy JSON builder (not used by /aggregate)
├── llm/
│   └── agent.py                   # Claude prompt → JSON symbol extraction (LLM stubbed)
├── filterquery/
│   └── getquery.py                # Legacy endpoint (superseded by /aggregate)
├── fetchers/
│   ├── market_data.py             # REST: CoinGecko + yfinance + RSS
│   ├── market_ws.py               # Live WS to market-data, background cache
│   ├── google_search.py           # DDGS search
│   └── rss_fetcher.py             # (legacy, unused)
└── __init__.py
Environment variables
Create .env in research_worker/:

text
# Optional API keys for later expansion
ALPHA_VANTAGE_KEY=
MARKETAUX_KEY=
FCS_API_KEY=

# Not needed yet — Anthropic key for the LLM symbol extraction
ANTHROPIC_API_KEY=
Currently no API keys are required for the /api/research/aggregate endpoint.
DDGS, CoinGecko, yfinance, RSS, and the internal market-data WS are all free and keyless.

Known limitations
Crypto api_data timeframes. CoinGecko's OHLC endpoint only supports 1h, 4h, 1d.
If a caller asks for 5m or 15m, the code falls back to 1h data — meaning all three
timeframes in api_data may look identical. market_data_service has the correct per-timeframe
data (Binance supports all).

Forex and stocks return timeframe: "tick" from market_data_service, not 1m/5m/15m.
Bayse and Finnhub only publish ticks on their free tiers.

Google search returns page-level results, not symbol-filtered news. Filtering is left
to the LLM that consumes this data.

No caching of the full response. Each call re-runs DDGS, yfinance, and the REST fetchers.
Only the WS data is cached. Add a short TTL (30s) if request volume grows.

_live_cache grows unbounded. Every unique (symbol, market_type, timeframes) adds an
entry that never expires. For production, add an LRU with a 10-minute idle eviction.