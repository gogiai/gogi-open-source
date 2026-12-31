import uvicorn

from src.config import get_validator_port


if __name__ == "__main__":
    uvicorn.run(
        "src.main:app",
        host="0.0.0.0",
        port=get_validator_port(),
    )
