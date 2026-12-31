"""Live status and rate-limit usage for research data providers."""

import ipaddress
import socket
import time
from urllib.parse import urlparse

import requests

UA = {"User-Agent": "gogi-research", "Accept": "application/json"}

# Published public caps. Binance is request weight per minute.
# CoinGecko's free demo tier is 30 calls per minute.
# Coinbase public market data is 10,000 calls per hour.
# Yahoo Finance has no published cap; 2,000/hour is the desk's soft ceiling.
CATALOG = [
    {
        "id": "binance",
        "limit": 6000,
        "window": "minute",
        "url": "https://data-api.binance.vision/api/v3/ping",
        "fallback": "https://api.binance.com/api/v3/ping",
    },
    {
        "id": "coingecko",
        "limit": 30,
        "window": "minute",
        "url": "https://api.coingecko.com/api/v3/ping",
    },
    {
        "id": "base",
        "limit": 10000,
        "window": "hour",
        "url": "https://api.coinbase.com/v2/prices/BTC-USD/spot",
    },
    {
        "id": "yahoo",
        "limit": 2000,
        "window": "hour",
        "url": "https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=1d&interval=1d",
    },
]

_calls: dict[str, list[float]] = {}
_cache: dict[str, tuple[float, dict]] = {}
CACHE_SECONDS = 20


def note(provider_id: str) -> None:
    now = time.time()
    bucket = _calls.setdefault(provider_id, [])
    bucket.append(now)
    cutoff = now - 3600
    _calls[provider_id] = [stamp for stamp in bucket if stamp >= cutoff]


def used_in_window(provider_id: str, window: str) -> int:
    span = 60 if window == "minute" else 3600
    now = time.time()
    return sum(1 for stamp in _calls.get(provider_id, []) if now - stamp < span)


def _header_int(headers, *names: str) -> int | None:
    for name in names:
        raw = headers.get(name)
        if raw is None:
            continue
        try:
            return int(float(str(raw).split(",")[0].strip()))
        except ValueError:
            continue
    return None


def _status_for(code: int) -> str:
    if code == 429:
        return "limited"
    if 200 <= code < 300:
        return "ok"
    return "down"


def _probe_once(provider_id: str, url: str, limit: int, window: str) -> dict:
    started = time.time()
    try:
        response = requests.get(url, timeout=8, headers=UA, allow_redirects=False)
        latency = int((time.time() - started) * 1000)
        status = _status_for(response.status_code)
        detail = "reachable" if status == "ok" else f"HTTP {response.status_code}"
        provider_used = None
        provider_limit = None
        remaining = None
        if provider_id == "binance":
            provider_used = _header_int(response.headers, "X-MBX-USED-WEIGHT-1m", "X-MBX-USED-WEIGHT-1M", "x-mbx-used-weight-1m")
        else:
            provider_limit = _header_int(
                response.headers,
                "x-ratelimit-limit",
                "X-RateLimit-Limit",
                "ratelimit-limit",
            )
            remaining = _header_int(
                response.headers,
                "x-ratelimit-remaining",
                "X-RateLimit-Remaining",
                "ratelimit-remaining",
            )
            provider_used = _header_int(response.headers, "x-ratelimit-used", "X-RateLimit-Used")
        desk = used_in_window(provider_id, window)
        if provider_id == "binance" and provider_used is not None:
            used = provider_used
            source = "provider"
            cap = limit
            left = max(cap - used, 0)
        elif remaining is not None and (provider_limit or limit):
            cap = provider_limit or limit
            left = remaining
            used = provider_used if provider_used is not None else max(cap - remaining, 0)
            source = "provider"
        else:
            cap = limit
            used = desk
            left = max(cap - used, 0)
            source = "desk"
        if provider_id == "yahoo" and status != "ok" and _yahoo_price_ok():
            status = "ok"
            detail = "reachable"
            if source == "desk":
                used = used_in_window(provider_id, window)
                left = max(cap - used, 0)
        if status == "ok" and left <= 0:
            status = "limited"
            detail = "at the published cap"
        return {
            "id": provider_id,
            "status": status,
            "detail": detail,
            "latency_ms": latency,
            "limit": cap,
            "window": window,
            "used": used,
            "remaining": left,
            "usage_source": source,
        }
    except requests.RequestException:
        return {
            "id": provider_id,
            "status": "down",
            "detail": "unreachable",
            "latency_ms": None,
            "limit": limit,
            "window": window,
            "used": used_in_window(provider_id, window),
            "remaining": max(limit - used_in_window(provider_id, window), 0),
            "usage_source": "desk",
        }


def _yahoo_price_ok() -> bool:
    import yfinance as yf

    note("yahoo")
    try:
        price = yf.Ticker("AAPL").fast_info.get("last_price")
        return isinstance(price, (int, float)) and price > 0
    except Exception:
        return False


def provider_snapshot(fresh: bool = False) -> list[dict]:
    from concurrent.futures import ThreadPoolExecutor

    now = time.time()
    rows_by_id: dict[str, dict] = {}
    pending = []
    for item in CATALOG:
        cached = _cache.get(item["id"])
        if not fresh and cached and now - cached[0] < CACHE_SECONDS:
            row = dict(cached[1])
            if row.get("usage_source") == "desk":
                row["used"] = used_in_window(item["id"], item["window"])
                row["remaining"] = max(row["limit"] - row["used"], 0)
            rows_by_id[item["id"]] = row
        else:
            pending.append(item)

    def run(item: dict) -> dict:
        note(item["id"])
        row = _probe_once(item["id"], item["url"], item["limit"], item["window"])
        fallback = item.get("fallback")
        if row["status"] != "ok" and isinstance(fallback, str):
            alt = _probe_once(item["id"], fallback, item["limit"], item["window"])
            if alt["status"] == "ok":
                return alt
        return row

    if pending:
        with ThreadPoolExecutor(max_workers=len(pending)) as pool:
            probed = list(pool.map(run, pending))
        stamped = time.time()
        for row in probed:
            _cache[row["id"]] = (stamped, row)
            rows_by_id[row["id"]] = row
    return [rows_by_id[item["id"]] for item in CATALOG]


def assert_public_https(url: str) -> str:
    cleaned = url.strip()
    if len(cleaned) > 300:
        raise ValueError("URL is too long")
    parsed = urlparse(cleaned)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Use an https URL with no userinfo")
    host = parsed.hostname.strip(".").lower()
    if host in {"localhost"} or host.endswith(".local") or host.endswith(".internal"):
        raise ValueError("That host is not allowed")
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        if not literal.is_global:
            raise ValueError("That host is not allowed")
        return cleaned
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except socket.gaierror as error:
        raise ValueError("That host did not resolve") from error
    for info in infos:
        address = ipaddress.ip_address(info[4][0])
        if not address.is_global:
            raise ValueError("That host is not allowed")
    return cleaned


def probe_custom(url: str, api_key: str = "", header: str = "Authorization") -> dict:
    target = assert_public_https(url)
    header_name = (header or "Authorization").strip()
    if not header_name.replace("-", "").isalnum() or header_name.lower() in {"host", "content-length", "transfer-encoding"}:
        raise ValueError("Header name is not allowed")
    if any(char in api_key for char in "\r\n"):
        raise ValueError("API key is not allowed")
    headers = dict(UA)
    if api_key:
        if header_name.lower() == "authorization" and not api_key.lower().startswith("bearer "):
            headers[header_name] = f"Bearer {api_key}"
        else:
            headers[header_name] = api_key
    started = time.time()
    try:
        response = requests.get(target, timeout=8, headers=headers, allow_redirects=False)
    except requests.RequestException:
        return {"status": "down", "detail": "unreachable", "latency_ms": None, "limit": None, "used": None, "remaining": None}
    latency = int((time.time() - started) * 1000)
    status = _status_for(response.status_code)
    limit = _header_int(response.headers, "x-ratelimit-limit", "X-RateLimit-Limit", "ratelimit-limit")
    remaining = _header_int(response.headers, "x-ratelimit-remaining", "X-RateLimit-Remaining", "ratelimit-remaining")
    used = _header_int(response.headers, "x-ratelimit-used", "X-RateLimit-Used")
    if used is None and limit is not None and remaining is not None:
        used = max(limit - remaining, 0)
    detail = "reachable" if status == "ok" else f"HTTP {response.status_code}"
    return {
        "status": status,
        "detail": detail,
        "latency_ms": latency,
        "limit": limit,
        "used": used,
        "remaining": remaining,
    }
