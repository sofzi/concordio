"""Security utilities: rate limiting, input validation, and HTTP security headers."""

from collections import defaultdict, deque
import re
import time
from typing import Deque, Dict

from fastapi import HTTPException, Request, Response
from starlette.middleware.base import BaseHTTPMiddleware

HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
USERNAME_RE = re.compile(r"^[a-zA-Z0-9_.-]{2,32}$")

ALLOWED_UPLOAD_EXTENSIONS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".mp4",
    ".webm",
    ".mp3",
    ".ogg",
    ".wav",
    ".txt",
    ".pdf",
    ".zip",
}
MAX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB


class SlidingWindowRateLimiter:
    """Simple in-memory sliding-window rate limiter keyed by (bucket, client_key)."""

    def __init__(self) -> None:
        self._hits: Dict[str, Deque[float]] = defaultdict(deque)
        self._checks: int = 0

    def check(self, key: str, max_hits: int, window_seconds: int) -> None:
        now = time.monotonic()
        cutoff = now - window_seconds
        bucket = self._hits[key]
        while bucket and bucket[0] < cutoff:
            bucket.popleft()
        if len(bucket) >= max_hits:
            raise HTTPException(
                status_code=429,
                detail="Muitas requisições em sequência. Aguarde alguns segundos.",
            )
        bucket.append(now)
        self._checks += 1
        if self._checks >= 500:
            self._checks = 0
            stale = [k for k, dq in self._hits.items() if not dq or dq[-1] < now - 300]
            for k in stale:
                self._hits.pop(k, None)


rate_limiter = SlidingWindowRateLimiter()


def get_client_ip(request: Request) -> str:
    """Extract client IP, respecting X-Forwarded-For behind Render/proxies."""
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def validate_hex_color(color: str, default: str = "#5865F2") -> str:
    """Ensure color is a strict #RRGGBB hex string to prevent CSS injection."""
    cleaned = (color or "").strip()
    if HEX_COLOR_RE.match(cleaned):
        return cleaned
    return default


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Attach standard browser security headers to every HTTP response."""

    async def dispatch(self, request: Request, call_next) -> Response:
        response = await call_next(request)
        if request.url.path.startswith("/static/") and request.query_params.get("v"):
            response.headers.setdefault("Cache-Control", "public, max-age=86400")
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = (
            "geolocation=(), payment=(), usb=(), microphone=(self), display-capture=(self)"
        )
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self'; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com; "
            "img-src 'self' data: blob: https://res.cloudinary.com; "
            "media-src 'self' blob:; "
            "connect-src 'self' ws: wss:; "
            "frame-ancestors 'none';"
        )
        return response
