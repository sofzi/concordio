"""Lightweight desktop wrapper for Concordio using pywebview."""

import os
from pathlib import Path
import sys
import threading
import time
import urllib.request

# Ensure project root is on sys.path when launched directly
ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

import uvicorn
import webview


def start_local_server(host: str = "127.0.0.1", port: int = 8000) -> None:
    """Run the FastAPI backend in a background thread."""
    uvicorn.run("backend.main:app", host=host, port=port, log_level="warning")


def wait_for_server(url: str, timeout: float = 10.0) -> None:
    """Poll until the local HTTP server responds."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1):
                return
        except Exception:
            time.sleep(0.15)


def main() -> None:
    remote_url = os.environ.get("CONCORDIO_URL")
    if not remote_url:
        host, port = "127.0.0.1", 8000
        thread = threading.Thread(
            target=start_local_server, args=(host, port), daemon=True
        )
        thread.start()
        target_url = f"http://{host}:{port}"
        wait_for_server(target_url)
    else:
        target_url = remote_url

    webview.create_window(
        "Concordio",
        target_url,
        width=1280,
        height=800,
        min_size=(940, 600),
        background_color="#1E1F22",
    )
    webview.start()


if __name__ == "__main__":
    main()
