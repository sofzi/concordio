"""Password hashing, JWT creation/verification, and FastAPI auth dependencies."""

from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import secrets
import time
from typing import Dict, Optional, Tuple

import bcrypt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import jwt

from backend.db import db_session

def _load_secret_key() -> str:
    env_secret = os.environ.get("SHEREX_SECRET", "").strip()
    if env_secret:
        return env_secret
    secret_file = Path(__file__).resolve().parent.parent / ".secret"
    if secret_file.exists():
        return secret_file.read_text(encoding="utf-8").strip()
    generated = secrets.token_hex(32)
    secret_file.write_text(generated, encoding="utf-8")
    return generated


SECRET_KEY = _load_secret_key()
ALGORITHM = "HS256"
TOKEN_EXPIRE_DAYS = 14

security = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    """Hash a plaintext password using bcrypt (safely capped at 72 UTF-8 bytes)."""
    pw_bytes = password.encode("utf-8")[:72]
    return bcrypt.hashpw(pw_bytes, bcrypt.gensalt()).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    """Verify a plaintext password against a stored bcrypt hash."""
    pw_bytes = password.encode("utf-8")[:72]
    return bcrypt.checkpw(pw_bytes, password_hash.encode("utf-8"))


def create_access_token(user_id: str) -> str:
    """Create a signed JWT token for the given user ID."""
    now = datetime.now(timezone.utc)
    payload = {
        "sub": user_id,
        "iss": "sherex",
        "type": "access",
        "iat": now,
        "exp": now + timedelta(days=TOKEN_EXPIRE_DAYS),
    }
    return jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)


def decode_token(token: str) -> Optional[str]:
    """Decode a JWT token and return the user ID, or None if invalid."""
    try:
        payload = jwt.decode(
            token,
            SECRET_KEY,
            algorithms=[ALGORITHM],
            issuer="sherex",
        )
        if payload.get("type") != "access":
            return None
        return payload.get("sub")
    except jwt.PyJWTError:
        return None


_USER_CACHE: Dict[str, Tuple[float, dict]] = {}
_USER_CACHE_TTL = 60.0


def invalidate_user_cache(user_id: str) -> None:
    """Evict a user from the short-lived auth cache after profile updates."""
    _USER_CACHE.pop(user_id, None)


def get_user_by_id(user_id: str) -> Optional[dict]:
    """Fetch a public user dictionary by ID with a short-lived in-memory cache."""
    now = time.monotonic()
    cached = _USER_CACHE.get(user_id)
    if cached and now - cached[0] < _USER_CACHE_TTL:
        return dict(cached[1])

    with db_session() as conn:
        row = conn.execute(
            """
            SELECT id, username, display_name, email, password_hash,
                   avatar_color, avatar_url, banner_url, about_me, pronouns,
                   status, custom_status, allow_friend_requests, allow_dms, created_at
            FROM users
            WHERE id = ?
            """,
            (user_id,),
        ).fetchone()
    if not row:
        return None
    user_dict = dict(row)
    if len(_USER_CACHE) >= 500:
        _USER_CACHE.pop(next(iter(_USER_CACHE)), None)
    _USER_CACHE[user_id] = (now, user_dict)
    return dict(user_dict)


def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
) -> dict:
    """FastAPI dependency returning the authenticated user or raising 401."""
    if not credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token de autenticação ausente.",
        )
    user_id = decode_token(credentials.credentials)
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token inválido ou expirado.",
        )
    user = get_user_by_id(user_id)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Usuário não encontrado.",
        )
    return user
