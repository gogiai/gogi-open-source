import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from dotenv import load_dotenv

load_dotenv()

RESEARCH_WORKER_CONFIG_PATH = Path(__file__).resolve().parent.parent / "research_worker.json"


def load_research_worker_url() -> str:
    try:
        if RESEARCH_WORKER_CONFIG_PATH.exists():
            data = json.loads(RESEARCH_WORKER_CONFIG_PATH.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                value = (
                    data.get("research_worker_url")
                    or data.get("research_worker_api")
                    or data.get("research_api_url")
                    or data.get("researchWorkerUrl")
                    or data.get("researchWorkerApi")
                    or data.get("url")
                )
                if isinstance(value, str) and value.strip():
                    return value.strip().rstrip("/")
    except (OSError, json.JSONDecodeError):
        pass
    return ""


def save_research_worker_url(url: str) -> str:
    url = (url or "").strip().rstrip("/")
    if not url:
        raise ValueError("research_worker_url is required")
    if not url.startswith(("http://", "https://")):
        raise ValueError("research_worker_url must start with http:// or https://")

    RESEARCH_WORKER_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=str(RESEARCH_WORKER_CONFIG_PATH.parent),
            delete=False,
        ) as temp_file:
            json.dump({"research_worker_url": url}, temp_file, indent=2)
            temp_file.write("\n")
            temp_path = Path(temp_file.name)
        temp_path.replace(RESEARCH_WORKER_CONFIG_PATH)
    finally:
        if temp_path is not None and temp_path.exists():
            temp_path.unlink()
    return url


def set_research_worker_url(url: str) -> str:
    url = save_research_worker_url(url)
    Config.RESEARCH_WORKER_URL = url
    return url


def get_validator_port() -> int:
    value = os.getenv("PORT") or os.getenv("VALIDATOR_PORT") or "8000"
    try:
        port = int(value)
    except ValueError as error:
        raise RuntimeError("PORT/VALIDATOR_PORT must be an integer") from error
    if not 1 <= port <= 65535:
        raise RuntimeError("PORT/VALIDATOR_PORT must be between 1 and 65535")
    return port


class Config:
    RESEARCH_WORKER_CONFIG_PATH = RESEARCH_WORKER_CONFIG_PATH
    # The local JSON file is the runtime source of truth.
    RESEARCH_WORKER_URL = load_research_worker_url()
    HTTP_TIMEOUT = 30