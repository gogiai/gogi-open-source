"""Google search for published trading-strategy PDFs.

The query always contains the word "pdf" so the result set is strategy
documents, not a generic web page list.
"""

import asyncio
import io
import re
from urllib.parse import parse_qs, unquote, urlparse

import requests
from bs4 import BeautifulSoup

MAX_RESULTS = 5
MAX_PDF_BYTES = 1_500_000
EXCERPT_CHARS = 1200

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}


def pdf_query(text: str, symbol: str = "", market_type: str = "") -> str:
    """Build a Google query that includes the word pdf."""
    cleaned = " ".join(text.split())
    if not cleaned:
        cleaned = " ".join(
            part
            for part in (
                symbol.strip(),
                market_type.strip(),
                "professional trading strategy equities futures forex commodities crypto rates options",
            )
            if part
        )
    cleaned = re.sub(r"\bpdf\b", "", cleaned, flags=re.I)
    cleaned = " ".join(cleaned.split())
    return f"{cleaned} pdf"


def _unwrap(href: str) -> str:
    if not href:
        return ""
    if href.startswith("/url?"):
        query = parse_qs(urlparse(href).query)
        href = (query.get("q") or query.get("url") or [""])[0]
    href = unquote(href)
    if not href.startswith("http"):
        return ""
    host = urlparse(href).netloc.lower()
    if "google." in host or host.endswith("gstatic.com"):
        return ""
    return href.split("#")[0]


def _looks_like_pdf(url: str, title: str = "") -> bool:
    path = urlparse(url).path.lower()
    if path.endswith(".pdf") or ".pdf" in path or "/pdf/" in path:
        return True
    return bool(title) and "pdf" in title.lower()


def _google_results(query: str) -> list[dict]:
    response = requests.get(
        "https://www.google.com/search",
        params={"q": query, "num": MAX_RESULTS, "hl": "en", "gbv": "1"},
        headers=_HEADERS,
        timeout=12,
    )
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    found: list[dict] = []
    seen: set[str] = set()
    for anchor in soup.select("a[href]"):
        url = _unwrap(anchor.get("href") or "")
        if not url or url in seen:
            continue
        title = anchor.get_text(" ", strip=True)[:180]
        if len(title) < 3:
            continue
        seen.add(url)
        found.append({"title": title, "url": url, "snippet": ""})
        if len(found) >= 20:
            break
    found.sort(key=lambda row: 0 if _looks_like_pdf(row["url"], row["title"]) else 1)
    return found[:MAX_RESULTS]


def _backup_results(query: str) -> list[dict]:
    from ddgs import DDGS

    rows = DDGS(timeout=8).text(query, max_results=MAX_RESULTS)
    found: list[dict] = []
    for row in rows:
        url = str(row.get("href") or row.get("url") or "")
        title = str(row.get("title") or "")[:180]
        if not url.startswith("http"):
            continue
        found.append({
            "title": title or url,
            "url": url,
            "snippet": str(row.get("body") or "")[:400],
        })
    return found


def _pdf_excerpt(url: str) -> str:
    if not _looks_like_pdf(url):
        return ""
    try:
        response = requests.get(url, headers=_HEADERS, timeout=12, stream=True)
        response.raise_for_status()
        content_type = response.headers.get("Content-Type", "").lower()
        chunks = bytearray()
        for chunk in response.iter_content(chunk_size=65536):
            chunks.extend(chunk)
            if len(chunks) > MAX_PDF_BYTES:
                break
        data = bytes(chunks[:MAX_PDF_BYTES])
        if "pdf" not in content_type and not data.startswith(b"%PDF"):
            return ""
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(data))
        pages = []
        for page in reader.pages[:2]:
            pages.append(page.extract_text() or "")
        text = " ".join(" ".join(pages).split())
        return text[:EXCERPT_CHARS]
    except Exception:
        return ""


def search_strategy_pdfs(query: str, symbol: str = "", market_type: str = "") -> dict:
    built = pdf_query(query, symbol, market_type)
    engine = "google"
    error = ""
    try:
        rows = _google_results(built)
    except Exception as exc:
        rows = []
        error = str(exc)
    if not rows:
        try:
            rows = _backup_results(built)
            engine = "backup index"
            error = ""
        except Exception as exc:
            if not error:
                error = str(exc)
    pdfs = []
    excerpts = 0
    for row in rows:
        excerpt = ""
        if excerpts < 2 and _looks_like_pdf(row["url"], row.get("title", "")):
            excerpt = _pdf_excerpt(row["url"])
            if excerpt:
                excerpts += 1
        pdfs.append({
            "title": row.get("title") or row["url"],
            "url": row["url"],
            "snippet": row.get("snippet") or "",
            "excerpt": excerpt,
        })
    return {
        "query": built,
        "engine": engine,
        "error": error,
        "pdfs": pdfs,
    }


async def fetch_strategy_pdfs(query: str, symbol: str = "", market_type: str = "") -> dict:
    return await asyncio.to_thread(search_strategy_pdfs, query, symbol, market_type)
