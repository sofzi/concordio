"""FastAPI application, REST endpoints, and WebSocket hub for Sherex."""

import asyncio
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import random
import secrets
import time
from typing import Dict, List, Optional, Set, Tuple
import urllib.parse
import urllib.request
import uuid

from fastapi import (
    Depends,
    FastAPI,
    File,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from backend.auth import (
    create_access_token,
    decode_token,
    get_current_user,
    get_user_by_id,
    hash_password,
    invalidate_user_cache,
    verify_password,
)
from backend.db import db_session, init_db
from backend.schemas import (
    AccountDeleteRequest,
    AccountSecurityRequest,
    ChannelCreateRequest,
    ChannelUpdateRequest,
    FriendRequestCreate,
    LoginRequest,
    MemberRoleUpdateRequest,
    MessageCreateRequest,
    MessageUpdateRequest,
    ProfileUpdateRequest,
    ReactionToggleRequest,
    RegisterRequest,
    ServerBanRequest,
    ServerCreateRequest,
    ServerJoinRequest,
    ServerUpdateRequest,
    TransferOwnerRequest,
)
from backend.security import (
    ALLOWED_UPLOAD_EXTENSIONS,
    MAX_UPLOAD_BYTES,
    SecurityHeadersMiddleware,
    get_client_ip,
    rate_limiter,
    validate_hex_color,
)
from backend.ws_manager import manager

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"
UPLOADS_DIR = BASE_DIR / "uploads"
MAX_MESSAGES_PER_THREAD = max(20, int(os.environ.get("SHEREX_MAX_MESSAGES", "300")))

AVATAR_PALETTE = [
    "#5865F2",
    "#23A55A",
    "#F0B232",
    "#EB459E",
    "#F23F43",
    "#00A8FC",
]

_IS_PROD = bool(os.environ.get("DATABASE_URL") or os.environ.get("SHEREX_ENV") == "production")
app = FastAPI(
    title="Sherex",
    version="1.0.0",
    docs_url=None if _IS_PROD else "/docs",
    redoc_url=None if _IS_PROD else "/redoc",
    openapi_url=None if _IS_PROD else "/openapi.json",
)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(GZipMiddleware, minimum_size=500)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def effective_status(user_row: dict) -> str:
    """Return user's visible status based on WebSocket connectivity and preference."""
    if not manager.is_online(user_row["id"]) or user_row.get("status") == "invisible":
        return "offline"
    return user_row.get("status") or "online"


def serialize_user(row: dict, include_email: bool = False) -> dict:
    data = dict(row)
    data.pop("password_hash", None)
    if not include_email:
        data.pop("email", None)
    data["is_online"] = effective_status(row) != "offline"
    data["effective_status"] = effective_status(row)
    return data


def are_friends(user_a: str, user_b: str) -> bool:
    """Return True if user_a and user_b have an accepted friendship."""
    with db_session() as conn:
        row = conn.execute(
            """
            SELECT 1 FROM friendships
            WHERE status = 'accepted'
              AND ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
            """,
            (user_a, user_b, user_b, user_a),
        ).fetchone()
    return row is not None


def validate_attachment_url(url: str) -> str:
    """Only allow local /uploads/... or Cloudinary https://res.cloudinary.com/... URLs."""
    cleaned = (url or "").strip()
    if not cleaned:
        return ""
    if ".." in cleaned or "\\" in cleaned:
        raise HTTPException(status_code=400, detail="URL de anexo inválida.")
    if cleaned.startswith("/uploads/") or cleaned.startswith("https://res.cloudinary.com/"):
        return cleaned
    raise HTTPException(status_code=400, detail="URL de anexo inválida.")


def delete_upload_file(url: str) -> None:
    """Safely remove an uploaded file from UPLOADS_DIR if it exists."""
    if not url or not isinstance(url, str) or not url.startswith("/uploads/"):
        return
    target = (UPLOADS_DIR / Path(url).name).resolve()
    if target.parent == UPLOADS_DIR.resolve() and target.is_file():
        target.unlink(missing_ok=True)


def prune_channel_messages(conn, channel_id: str, limit: int = MAX_MESSAGES_PER_THREAD) -> None:
    """Keep only the newest `limit` unpinned messages in a channel and clean old reactions/files."""
    overflow = conn.execute(
        """
        SELECT id, attachment_url FROM messages
        WHERE channel_id = ? AND COALESCE(is_pinned, 0) = 0
        ORDER BY created_at DESC
        LIMIT 100000 OFFSET ?
        """,
        (channel_id, limit),
    ).fetchall()
    if not overflow:
        return
    ids = [r["id"] for r in overflow]
    ph = ",".join("?" for _ in ids)
    conn.execute(f"DELETE FROM message_reactions WHERE message_id IN ({ph})", ids)
    conn.execute(f"DELETE FROM messages WHERE id IN ({ph})", ids)
    for r in overflow:
        delete_upload_file(r["attachment_url"])


def prune_dm_messages(
    conn, user_a: str, user_b: str, limit: int = MAX_MESSAGES_PER_THREAD
) -> None:
    """Keep only the newest `limit` DM messages between two users."""
    overflow = conn.execute(
        """
        SELECT id, attachment_url FROM dm_messages
        WHERE (sender_id = ? AND receiver_id = ?)
           OR (sender_id = ? AND receiver_id = ?)
        ORDER BY created_at DESC
        LIMIT 100000 OFFSET ?
        """,
        (user_a, user_b, user_b, user_a, limit),
    ).fetchall()
    if not overflow:
        return
    ids = [r["id"] for r in overflow]
    ph = ",".join("?" for _ in ids)
    conn.execute(f"DELETE FROM message_reactions WHERE message_id IN ({ph})", ids)
    conn.execute(f"DELETE FROM dm_messages WHERE id IN ({ph})", ids)
    for r in overflow:
        delete_upload_file(r["attachment_url"])


def get_message_reactions(conn, message_id: str) -> List[dict]:
    """Return aggregated emoji reactions for a single message."""
    rows = conn.execute(
        "SELECT emoji, user_id FROM message_reactions WHERE message_id = ?",
        (message_id,),
    ).fetchall()
    grouped: Dict[str, List[str]] = {}
    for r in rows:
        grouped.setdefault(r["emoji"], []).append(r["user_id"])
    return [
        {"emoji": emoji, "count": len(users), "users": users}
        for emoji, users in grouped.items()
    ]


def attach_message_extras(conn, messages: List[dict], table_name: str) -> List[dict]:
    """Enrich message dicts with reply_to preview and reactions."""
    if not messages:
        return messages
    msg_ids = [m["id"] for m in messages]
    placeholders = ",".join("?" for _ in msg_ids)

    # Reactions
    react_rows = conn.execute(
        f"SELECT message_id, emoji, user_id FROM message_reactions WHERE message_id IN ({placeholders})",
        msg_ids,
    ).fetchall()
    react_map: Dict[str, Dict[str, List[str]]] = {}
    for r in react_rows:
        react_map.setdefault(r["message_id"], {}).setdefault(r["emoji"], []).append(
            r["user_id"]
        )

    # Reply previews
    reply_ids = list({m.get("reply_to_id") for m in messages if m.get("reply_to_id")})
    reply_map: Dict[str, dict] = {}
    if reply_ids:
        r_ph = ",".join("?" for _ in reply_ids)
        author_col = "author_id" if table_name == "messages" else "sender_id"
        r_rows = conn.execute(
            f"""
            SELECT m.id, m.content, u.display_name
            FROM {table_name} m
            JOIN users u ON u.id = m.{author_col}
            WHERE m.id IN ({r_ph})
            """,
            reply_ids,
        ).fetchall()
        for rr in r_rows:
            reply_map[rr["id"]] = {
                "id": rr["id"],
                "display_name": rr["display_name"],
                "content": (rr["content"] or "")[:120],
            }

    for m in messages:
        r_dict = react_map.get(m["id"], {})
        m["reactions"] = [
            {"emoji": emoji, "count": len(users), "users": users}
            for emoji, users in r_dict.items()
        ]
        m["reply_to"] = reply_map.get(m.get("reply_to_id") or "")
    return messages


_SERVER_MEMBERS_CACHE: Dict[str, Tuple[float, List[str]]] = {}


def invalidate_server_members_cache(server_id: str) -> None:
    _SERVER_MEMBERS_CACHE.pop(server_id, None)


def get_server_member_ids(server_id: str) -> List[str]:
    now = time.monotonic()
    cached = _SERVER_MEMBERS_CACHE.get(server_id)
    if cached and now - cached[0] < 30.0:
        return cached[1]
    with db_session() as conn:
        rows = conn.execute(
            "SELECT user_id FROM server_members WHERE server_id = ?",
            (server_id,),
        ).fetchall()
    ids = [r["user_id"] for r in rows]
    _SERVER_MEMBERS_CACHE[server_id] = (now, ids)
    return ids


def get_related_user_ids(user_id: str) -> Set[str]:
    """Return all user IDs sharing a server or friendship with user_id."""
    with db_session() as conn:
        server_peers = conn.execute(
            """
            SELECT DISTINCT sm2.user_id
            FROM server_members sm1
            JOIN server_members sm2 ON sm1.server_id = sm2.server_id
            WHERE sm1.user_id = ?
            """,
            (user_id,),
        ).fetchall()
        friend_peers = conn.execute(
            """
            SELECT CASE WHEN user_id = ? THEN friend_id ELSE user_id END AS peer_id
            FROM friendships
            WHERE user_id = ? OR friend_id = ?
            """,
            (user_id, user_id, user_id),
        ).fetchall()
    peers = {r["user_id"] for r in server_peers}
    peers.update(r["peer_id"] for r in friend_peers)
    peers.discard(user_id)
    return peers


def ensure_default_hub_and_join(conn, user_id: str) -> None:
    """Create a starter Sherex server on first user and auto-join new users."""
    hub = conn.execute(
        "SELECT id FROM servers WHERE invite_code = 'SHEREX'"
    ).fetchone()
    now = utc_now()
    if not hub:
        server_id = str(uuid.uuid4())
        conn.execute(
            """
            INSERT INTO servers (id, name, icon_color, owner_id, invite_code, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (server_id, "Sherex Hub", "#5865F2", user_id, "SHEREX", now),
        )
        conn.execute(
            """
            INSERT INTO server_members (server_id, user_id, role, joined_at)
            VALUES (?, ?, 'owner', ?)
            """,
            (server_id, user_id, now),
        )
        default_channels = [
            (str(uuid.uuid4()), server_id, "geral", "text", 0, now),
            (str(uuid.uuid4()), server_id, "memes-e-midia", "text", 1, now),
            (str(uuid.uuid4()), server_id, "jogos", "text", 2, now),
            (str(uuid.uuid4()), server_id, "Sala Geral", "voice", 3, now),
            (str(uuid.uuid4()), server_id, "Jogatina", "voice", 4, now),
        ]
        conn.executemany(
            """
            INSERT INTO channels (id, server_id, name, type, position, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            default_channels,
        )
    else:
        conn.execute(
            """
            INSERT OR IGNORE INTO server_members (server_id, user_id, role, joined_at)
            VALUES (?, ?, 'member', ?)
            """,
            (hub["id"], user_id, now),
        )


@app.on_event("startup")
def on_startup() -> None:
    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    init_db()


# ---------- Auth Routes ----------


@app.post("/api/auth/register")
async def register(payload: RegisterRequest, request: Request) -> dict:
    rate_limiter.check(f"auth:{get_client_ip(request)}", max_hits=12, window_seconds=60)
    username = payload.username.strip()
    email = payload.email.strip().lower()
    display_name = (payload.display_name or username).strip()

    if " " in username:
        raise HTTPException(
            status_code=400, detail="O nome de usuário não pode conter espaços."
        )

    with db_session() as conn:
        existing = conn.execute(
            "SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)",
            (username, email),
        ).fetchone()
        if existing:
            raise HTTPException(
                status_code=409, detail="Usuário ou e-mail já cadastrado."
            )

        user_id = str(uuid.uuid4())
        color = AVATAR_PALETTE[hash(username) % len(AVATAR_PALETTE)]
        now = utc_now()
        conn.execute(
            """
            INSERT INTO users (
                id, username, display_name, email, password_hash,
                avatar_color, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'online', ?)
            """,
            (
                user_id,
                username,
                display_name,
                email,
                hash_password(payload.password),
                color,
                now,
            ),
        )
        ensure_default_hub_and_join(conn, user_id)

    user = get_user_by_id(user_id)
    token = create_access_token(user_id)
    return {"token": token, "user": serialize_user(user, include_email=True)}


@app.post("/api/auth/login")
async def login(payload: LoginRequest, request: Request) -> dict:
    rate_limiter.check(f"auth:{get_client_ip(request)}", max_hits=12, window_seconds=60)
    identifier = payload.login.strip()
    with db_session() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)",
            (identifier, identifier),
        ).fetchone()
    if not row or not verify_password(payload.password, row["password_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Usuário/e-mail ou senha incorretos.",
        )
    token = create_access_token(row["id"])
    return {"token": token, "user": serialize_user(dict(row), include_email=True)}


@app.get("/api/auth/me")
async def get_me(current_user: dict = Depends(get_current_user)) -> dict:
    return serialize_user(current_user, include_email=True)


@app.patch("/api/auth/me")
async def update_me(
    payload: ProfileUpdateRequest, current_user: dict = Depends(get_current_user)
) -> dict:
    updates = {}
    if payload.display_name is not None:
        updates["display_name"] = payload.display_name.strip()
    if payload.status is not None:
        updates["status"] = payload.status
    if payload.custom_status is not None:
        updates["custom_status"] = payload.custom_status.strip()
    if payload.avatar_color is not None:
        updates["avatar_color"] = validate_hex_color(
            payload.avatar_color, default=current_user["avatar_color"]
        )
    old_avatar = current_user.get("avatar_url", "")
    old_banner = current_user.get("banner_url", "")
    if payload.avatar_url is not None:
        new_avatar = validate_attachment_url(payload.avatar_url)
        updates["avatar_url"] = new_avatar
    else:
        new_avatar = None
    if payload.about_me is not None:
        updates["about_me"] = payload.about_me.strip()
    if payload.pronouns is not None:
        updates["pronouns"] = payload.pronouns.strip()
    if payload.banner_url is not None:
        new_banner = validate_attachment_url(payload.banner_url)
        updates["banner_url"] = new_banner
    else:
        new_banner = None
    if payload.allow_friend_requests is not None:
        updates["allow_friend_requests"] = 1 if payload.allow_friend_requests else 0
    if payload.allow_dms is not None:
        updates["allow_dms"] = 1 if payload.allow_dms else 0

    if updates:
        set_clause = ", ".join(f"{k} = ?" for k in updates)
        values = list(updates.values()) + [current_user["id"]]
        with db_session() as conn:
            conn.execute(f"UPDATE users SET {set_clause} WHERE id = ?", values)
        invalidate_user_cache(current_user["id"])
        if new_avatar is not None and old_avatar and old_avatar != new_avatar:
            delete_upload_file(old_avatar)
        if new_banner is not None and old_banner and old_banner != new_banner:
            delete_upload_file(old_banner)

    updated = serialize_user(get_user_by_id(current_user["id"]))
    peers = get_related_user_ids(current_user["id"])
    peers.add(current_user["id"])
    await manager.broadcast_to_users(
        peers, {"type": "presence_update", "user": updated}
    )
    return updated


# ---------- Friends & DMs Routes ----------


@app.get("/api/friends")
async def list_friends(current_user: dict = Depends(get_current_user)) -> dict:
    uid = current_user["id"]
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT f.id AS friendship_id, f.user_id, f.friend_id, f.status AS rel_status,
                   u.id, u.username, u.display_name, u.avatar_color, u.avatar_url,
                   u.about_me, u.pronouns, u.banner_url, u.status, u.custom_status, u.created_at
            FROM friendships f
            JOIN users u ON u.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
            WHERE f.user_id = ? OR f.friend_id = ?
            ORDER BY LOWER(u.display_name)
            """,
            (uid, uid, uid),
        ).fetchall()

    friends, incoming, outgoing = [], [], []
    for row in rows:
        item = serialize_user(dict(row))
        if row["rel_status"] == "accepted":
            friends.append(item)
        elif row["friend_id"] == uid:
            incoming.append(item)
        else:
            outgoing.append(item)

    return {"friends": friends, "incoming": incoming, "outgoing": outgoing}


@app.post("/api/friends/request")
async def send_friend_request(
    payload: FriendRequestCreate, current_user: dict = Depends(get_current_user)
) -> dict:
    rate_limiter.check(f"friend:{current_user['id']}", max_hits=15, window_seconds=60)
    target_name = payload.username.strip()
    uid = current_user["id"]

    with db_session() as conn:
        target = conn.execute(
            "SELECT * FROM users WHERE LOWER(username) = LOWER(?)", (target_name,)
        ).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Usuário não encontrado.")
        if target["id"] == uid:
            raise HTTPException(
                status_code=400, detail="Você não pode adicionar a si mesmo."
            )
        blocked = conn.execute(
            """
            SELECT 1 FROM user_blocks
            WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)
            """,
            (uid, target["id"], target["id"], uid),
        ).fetchone()
        if blocked:
            raise HTTPException(status_code=403, detail="Não é possível enviar pedido para este usuário.")
        if not dict(target).get("allow_friend_requests", 1):
            raise HTTPException(status_code=403, detail="Este usuário desativou pedidos de amizade.")

        existing = conn.execute(
            """
            SELECT * FROM friendships
            WHERE (user_id = ? AND friend_id = ?)
               OR (user_id = ? AND friend_id = ?)
            """,
            (uid, target["id"], target["id"], uid),
        ).fetchone()

        if existing:
            if existing["status"] == "accepted":
                raise HTTPException(status_code=409, detail="Vocês já são amigos.")
            if existing["user_id"] == target["id"]:
                conn.execute(
                    "UPDATE friendships SET status = 'accepted' WHERE id = ?",
                    (existing["id"],),
                )
                status_out = "accepted"
            else:
                raise HTTPException(
                    status_code=409, detail="Solicitação de amizade já enviada."
                )
        else:
            conn.execute(
                """
                INSERT INTO friendships (id, user_id, friend_id, status, created_at)
                VALUES (?, ?, ?, 'pending', ?)
                """,
                (str(uuid.uuid4()), uid, target["id"], utc_now()),
            )
            status_out = "pending"

    await manager.broadcast_to_users(
        [uid, target["id"]], {"type": "friends_updated"}
    )
    return {"status": status_out, "target": serialize_user(dict(target))}


@app.post("/api/friends/{friend_id}/accept")
async def accept_friend(
    friend_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    uid = current_user["id"]
    with db_session() as conn:
        cur = conn.execute(
            """
            UPDATE friendships SET status = 'accepted'
            WHERE user_id = ? AND friend_id = ? AND status = 'pending'
            """,
            (friend_id, uid),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Solicitação não encontrada.")
    await manager.broadcast_to_users([uid, friend_id], {"type": "friends_updated"})
    return {"ok": True}


@app.delete("/api/friends/{friend_id}")
async def remove_friend(
    friend_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    uid = current_user["id"]
    with db_session() as conn:
        conn.execute(
            """
            DELETE FROM friendships
            WHERE (user_id = ? AND friend_id = ?)
               OR (user_id = ? AND friend_id = ?)
            """,
            (uid, friend_id, friend_id, uid),
        )
    await manager.broadcast_to_users([uid, friend_id], {"type": "friends_updated"})
    return {"ok": True}


@app.get("/api/dms/{friend_id}/messages")
async def get_dm_messages(
    friend_id: str,
    before: Optional[str] = Query(None, max_length=64),
    limit: int = Query(60, ge=1, le=150),
    current_user: dict = Depends(get_current_user),
) -> List[dict]:
    uid = current_user["id"]
    if not are_friends(uid, friend_id):
        raise HTTPException(
            status_code=403, detail="Você só pode ler DMs de amigos adicionados."
        )
    with db_session() as conn:
        if before:
            rows = conn.execute(
                """
                SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url
                FROM dm_messages m
                JOIN users u ON u.id = m.sender_id
                WHERE ((m.sender_id = ? AND m.receiver_id = ?)
                    OR (m.sender_id = ? AND m.receiver_id = ?))
                  AND m.created_at < ?
                ORDER BY m.created_at DESC
                LIMIT ?
                """,
                (uid, friend_id, friend_id, uid, before, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url
                FROM dm_messages m
                JOIN users u ON u.id = m.sender_id
                WHERE (m.sender_id = ? AND m.receiver_id = ?)
                   OR (m.sender_id = ? AND m.receiver_id = ?)
                ORDER BY m.created_at DESC
                LIMIT ?
                """,
                (uid, friend_id, friend_id, uid, limit),
            ).fetchall()
        msgs = [dict(r) for r in reversed(rows)]
        return attach_message_extras(conn, msgs, "dm_messages")


@app.get("/api/dms/{friend_id}/messages/search")
async def search_dm_messages(
    friend_id: str,
    q: str = Query(..., min_length=1, max_length=100),
    current_user: dict = Depends(get_current_user),
) -> List[dict]:
    uid = current_user["id"]
    if not are_friends(uid, friend_id):
        raise HTTPException(
            status_code=403, detail="Você só pode buscar DMs de amigos adicionados."
        )
    pattern = f"%{q.strip()}%"
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url
            FROM dm_messages m
            JOIN users u ON u.id = m.sender_id
            WHERE ((m.sender_id = ? AND m.receiver_id = ?)
                OR (m.sender_id = ? AND m.receiver_id = ?))
              AND LOWER(m.content) LIKE LOWER(?)
            ORDER BY m.created_at DESC
            LIMIT 40
            """,
            (uid, friend_id, friend_id, uid, pattern),
        ).fetchall()
        return [dict(r) for r in rows]


@app.post("/api/dms/{friend_id}/messages")
async def send_dm_message(
    friend_id: str,
    payload: MessageCreateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    rate_limiter.check(f"msg:{current_user['id']}", max_hits=30, window_seconds=15)
    if not are_friends(current_user["id"], friend_id):
        raise HTTPException(
            status_code=403, detail="Você só pode enviar DMs para amigos adicionados."
        )
    content = payload.content.strip()
    attachment_url = validate_attachment_url(payload.attachment_url or "")
    reply_to_id = (payload.reply_to_id or "").strip()
    if not content and not attachment_url:
        raise HTTPException(status_code=400, detail="Mensagem vazia.")

    msg_id = str(uuid.uuid4())
    now = utc_now()
    with db_session() as conn:
        target = conn.execute(
            "SELECT id, allow_dms FROM users WHERE id = ?", (friend_id,)
        ).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Usuário não encontrado.")
        blocked = conn.execute(
            """
            SELECT 1 FROM user_blocks
            WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)
            """,
            (current_user["id"], friend_id, friend_id, current_user["id"]),
        ).fetchone()
        if blocked:
            raise HTTPException(status_code=403, detail="Conversa bloqueada entre os usuários.")
        if not dict(target).get("allow_dms", 1):
            raise HTTPException(status_code=403, detail="Este usuário desativou mensagens diretas.")
        conn.execute(
            """
            INSERT INTO dm_messages (
                id, sender_id, receiver_id, content, attachment_url, attachment_name, reply_to_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                msg_id,
                current_user["id"],
                friend_id,
                content,
                attachment_url,
                payload.attachment_name or "",
                reply_to_id,
                now,
            ),
        )
        msg = {
            "id": msg_id,
            "sender_id": current_user["id"],
            "receiver_id": friend_id,
            "content": content,
            "attachment_url": attachment_url,
            "attachment_name": payload.attachment_name or "",
            "reply_to_id": reply_to_id,
            "is_pinned": 0,
            "edited_at": "",
            "created_at": now,
            "username": current_user["username"],
            "display_name": current_user["display_name"],
            "avatar_color": current_user["avatar_color"],
            "avatar_url": current_user.get("avatar_url", ""),
        }
        if reply_to_id:
            attach_message_extras(conn, [msg], "dm_messages")
        else:
            msg["reactions"] = []
            msg["reply_to"] = None
        if random.randint(1, 25) == 1:
            prune_dm_messages(conn, current_user["id"], friend_id)

    asyncio.create_task(
        manager.broadcast_to_users(
            [current_user["id"], friend_id], {"type": "dm_message", "message": msg}
        )
    )
    return msg


@app.patch("/api/dms/{friend_id}/messages/{message_id}")
async def edit_dm_message(
    friend_id: str,
    message_id: str,
    payload: MessageUpdateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    content = payload.content.strip()
    edited_at = utc_now()
    with db_session() as conn:
        cur = conn.execute(
            """
            UPDATE dm_messages SET content = ?, edited_at = ?
            WHERE id = ? AND sender_id = ? AND receiver_id = ?
            """,
            (content, edited_at, message_id, current_user["id"], friend_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Mensagem não encontrada.")
    await manager.broadcast_to_users(
        [current_user["id"], friend_id],
        {
            "type": "dm_message_updated",
            "message_id": message_id,
            "content": content,
            "edited_at": edited_at,
        },
    )
    return {"id": message_id, "content": content, "edited_at": edited_at}


@app.delete("/api/dms/{friend_id}/messages/{message_id}")
async def delete_dm_message(
    friend_id: str,
    message_id: str,
    current_user: dict = Depends(get_current_user),
) -> dict:
    with db_session() as conn:
        row = conn.execute(
            "SELECT attachment_url FROM dm_messages WHERE id = ? AND sender_id = ? AND receiver_id = ?",
            (message_id, current_user["id"], friend_id),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Mensagem não encontrada.")
        conn.execute("DELETE FROM dm_messages WHERE id = ?", (message_id,))
        conn.execute("DELETE FROM message_reactions WHERE message_id = ?", (message_id,))
        delete_upload_file(row["attachment_url"])
    await manager.broadcast_to_users(
        [current_user["id"], friend_id],
        {"type": "dm_message_deleted", "message_id": message_id},
    )
    return {"ok": True}


# ---------- Servers & Channels Routes ----------


def build_server_payload(conn, server_row) -> dict:
    server = dict(server_row)
    channels = conn.execute(
        "SELECT * FROM channels WHERE server_id = ? ORDER BY position ASC, created_at ASC",
        (server["id"],),
    ).fetchall()
    members = conn.execute(
        """
        SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_url,
               u.about_me, u.pronouns, u.banner_url, u.status, u.custom_status, u.created_at,
               sm.role, sm.role_name, sm.role_color
        FROM server_members sm
        JOIN users u ON u.id = sm.user_id
        WHERE sm.server_id = ?
        ORDER BY LOWER(u.display_name)
        """,
        (server["id"],),
    ).fetchall()
    channel_list = [dict(c) for c in channels]
    voice_map = manager.get_voice_map(c["id"] for c in channel_list if c["type"] == "voice")
    server["channels"] = channel_list
    server["members"] = [serialize_user(dict(m)) for m in members]
    server["voice_states"] = voice_map
    return server


@app.get("/api/servers")
async def list_servers(current_user: dict = Depends(get_current_user)) -> List[dict]:
    with db_session() as conn:
        servers = conn.execute(
            """
            SELECT s.* FROM servers s
            JOIN server_members sm ON sm.server_id = s.id
            WHERE sm.user_id = ?
            ORDER BY s.created_at ASC
            """,
            (current_user["id"],),
        ).fetchall()
        if not servers:
            return []
        srv_ids = [s["id"] for s in servers]
        ph = ",".join("?" for _ in srv_ids)
        ch_rows = conn.execute(
            f"SELECT * FROM channels WHERE server_id IN ({ph}) ORDER BY position ASC, created_at ASC",
            srv_ids,
        ).fetchall()
        mem_rows = conn.execute(
            f"""
            SELECT sm.server_id, u.id, u.username, u.display_name, u.avatar_color, u.avatar_url,
                   u.about_me, u.pronouns, u.banner_url, u.status, u.custom_status, u.created_at,
                   sm.role, sm.role_name, sm.role_color
            FROM server_members sm
            JOIN users u ON u.id = sm.user_id
            WHERE sm.server_id IN ({ph})
            ORDER BY LOWER(u.display_name)
            """,
            srv_ids,
        ).fetchall()

        ch_by_srv: Dict[str, List[dict]] = {sid: [] for sid in srv_ids}
        for c in ch_rows:
            ch_by_srv[c["server_id"]].append(dict(c))
        mem_by_srv: Dict[str, List[dict]] = {sid: [] for sid in srv_ids}
        for m in mem_rows:
            md = dict(m)
            sid = md.pop("server_id")
            mem_by_srv[sid].append(serialize_user(md))

        out = []
        for s in servers:
            srv = dict(s)
            ch_list = ch_by_srv.get(srv["id"], [])
            srv["channels"] = ch_list
            srv["members"] = mem_by_srv.get(srv["id"], [])
            srv["voice_states"] = manager.get_voice_map(
                c["id"] for c in ch_list if c["type"] == "voice"
            )
            out.append(srv)
        return out


@app.post("/api/servers")
async def create_server(
    payload: ServerCreateRequest, current_user: dict = Depends(get_current_user)
) -> dict:
    server_id = str(uuid.uuid4())
    invite_code = secrets.token_urlsafe(5).upper().replace("-", "").replace("_", "")[:8]
    now = utc_now()
    with db_session() as conn:
        conn.execute(
            """
            INSERT INTO servers (id, name, icon_color, owner_id, invite_code, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (
                server_id,
                payload.name.strip(),
                validate_hex_color(payload.icon_color or "#5865F2"),
                current_user["id"],
                invite_code,
                now,
            ),
        )
        conn.execute(
            """
            INSERT INTO server_members (server_id, user_id, role, joined_at)
            VALUES (?, ?, 'owner', ?)
            """,
            (server_id, current_user["id"], now),
        )
        conn.executemany(
            """
            INSERT INTO channels (id, server_id, name, type, position, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            [
                (str(uuid.uuid4()), server_id, "geral", "text", 0, now),
                (str(uuid.uuid4()), server_id, "Geral", "voice", 1, now),
            ],
        )
        srv = conn.execute("SELECT * FROM servers WHERE id = ?", (server_id,)).fetchone()
        return build_server_payload(conn, srv)


@app.post("/api/servers/join")
async def join_server(
    payload: ServerJoinRequest, current_user: dict = Depends(get_current_user)
) -> dict:
    code = payload.invite_code.strip().upper()
    with db_session() as conn:
        srv = conn.execute(
            "SELECT * FROM servers WHERE UPPER(invite_code) = ?", (code,)
        ).fetchone()
        if not srv:
            raise HTTPException(status_code=404, detail="Código de convite inválido.")
        banned = conn.execute(
            "SELECT 1 FROM server_bans WHERE server_id = ? AND user_id = ?",
            (srv["id"], current_user["id"]),
        ).fetchone()
        if banned:
            raise HTTPException(status_code=403, detail="Você foi banido deste servidor.")
        conn.execute(
            """
            INSERT OR IGNORE INTO server_members (server_id, user_id, role, joined_at)
            VALUES (?, ?, 'member', ?)
            """,
            (srv["id"], current_user["id"], utc_now()),
        )
        full_server = build_server_payload(conn, srv)

    invalidate_server_members_cache(srv["id"])
    member_ids = get_server_member_ids(srv["id"])
    await manager.broadcast_to_users(
        member_ids, {"type": "server_updated", "server_id": srv["id"]}
    )
    return full_server


@app.post("/api/servers/{server_id}/channels")
async def create_channel(
    server_id: str,
    payload: ChannelCreateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    name = payload.name.strip()
    if payload.type == "text":
        name = name.lower().replace(" ", "-")

    with db_session() as conn:
        member = conn.execute(
            "SELECT role FROM server_members WHERE server_id = ? AND user_id = ?",
            (server_id, current_user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Você não pertence a este servidor.")
        max_pos = conn.execute(
            "SELECT COALESCE(MAX(position), -1) AS mp FROM channels WHERE server_id = ?",
            (server_id,),
        ).fetchone()["mp"]
        ch_id = str(uuid.uuid4())
        now = utc_now()
        conn.execute(
            """
            INSERT INTO channels (id, server_id, name, type, position, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (ch_id, server_id, name, payload.type, max_pos + 1, now),
        )
        channel = dict(
            conn.execute("SELECT * FROM channels WHERE id = ?", (ch_id,)).fetchone()
        )

    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids, {"type": "server_updated", "server_id": server_id}
    )
    return channel


@app.patch("/api/servers/{server_id}/channels/{channel_id}")
async def update_channel(
    server_id: str,
    channel_id: str,
    payload: ChannelUpdateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode editar canais.")
        ch = conn.execute(
            "SELECT * FROM channels WHERE id = ? AND server_id = ?", (channel_id, server_id)
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        new_name = ch["name"]
        if payload.name is not None and payload.name.strip():
            new_name = payload.name.strip()
            if ch["type"] == "text":
                new_name = new_name.lower().replace(" ", "-")
        new_topic = ch["topic"] if payload.topic is None else payload.topic.strip()
        new_slow = (
            ch["slowmode_seconds"]
            if payload.slowmode_seconds is None
            else int(payload.slowmode_seconds)
        )
        conn.execute(
            "UPDATE channels SET name = ?, topic = ?, slowmode_seconds = ? WHERE id = ?",
            (new_name, new_topic, new_slow, channel_id),
        )
        updated = dict(conn.execute("SELECT * FROM channels WHERE id = ?", (channel_id,)).fetchone())

    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(member_ids, {"type": "server_updated", "server_id": server_id})
    return updated


@app.delete("/api/servers/{server_id}/channels/{channel_id}")
async def delete_channel(
    server_id: str,
    channel_id: str,
    current_user: dict = Depends(get_current_user),
) -> dict:
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode excluir canais.")
        cur = conn.execute(
            "DELETE FROM channels WHERE id = ? AND server_id = ?", (channel_id, server_id)
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")

    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(member_ids, {"type": "server_updated", "server_id": server_id})
    return {"ok": True}


@app.get("/api/channels/{channel_id}/messages")
async def get_channel_messages(
    channel_id: str,
    before: Optional[str] = Query(None, max_length=64),
    limit: int = Query(60, ge=1, le=150),
    current_user: dict = Depends(get_current_user),
) -> List[dict]:
    with db_session() as conn:
        ch = conn.execute(
            "SELECT c.server_id, c.slowmode_seconds, s.owner_id FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
            (channel_id,),
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        member = conn.execute(
            "SELECT role_name, role_color FROM server_members WHERE server_id = ? AND user_id = ?",
            (ch["server_id"], current_user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Sem acesso ao canal.")
        slow_sec = int(dict(ch).get("slowmode_seconds") or 0)
        if slow_sec > 0 and ch["owner_id"] != current_user["id"]:
            last_msg = conn.execute(
                "SELECT created_at FROM messages WHERE channel_id = ? AND author_id = ? ORDER BY created_at DESC LIMIT 1",
                (channel_id, current_user["id"]),
            ).fetchone()
            if last_msg:
                try:
                    elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(last_msg["created_at"])).total_seconds()
                    if elapsed < slow_sec:
                        wait_left = max(1, int(slow_sec - elapsed + 0.99))
                        raise HTTPException(status_code=429, detail=f"Modo lento ativo: aguarde {wait_left}s.")
                except ValueError:
                    pass

        if before:
            rows = conn.execute(
                """
                SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url,
                       COALESCE(sm.role_name, '') AS role_name,
                       COALESCE(sm.role_color, '') AS role_color
                FROM messages m
                JOIN users u ON u.id = m.author_id
                LEFT JOIN server_members sm ON sm.server_id = ? AND sm.user_id = m.author_id
                WHERE m.channel_id = ? AND m.created_at < ?
                ORDER BY m.created_at DESC
                LIMIT ?
                """,
                (ch["server_id"], channel_id, before, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url,
                       COALESCE(sm.role_name, '') AS role_name,
                       COALESCE(sm.role_color, '') AS role_color
                FROM messages m
                JOIN users u ON u.id = m.author_id
                LEFT JOIN server_members sm ON sm.server_id = ? AND sm.user_id = m.author_id
                WHERE m.channel_id = ?
                ORDER BY m.created_at DESC
                LIMIT ?
                """,
                (ch["server_id"], channel_id, limit),
            ).fetchall()
        msgs = [dict(r) for r in reversed(rows)]
        return attach_message_extras(conn, msgs, "messages")


@app.get("/api/channels/{channel_id}/messages/search")
async def search_channel_messages(
    channel_id: str,
    q: str = Query(..., min_length=1, max_length=100),
    current_user: dict = Depends(get_current_user),
) -> List[dict]:
    pattern = f"%{q.strip()}%"
    with db_session() as conn:
        ch = conn.execute(
            "SELECT server_id FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        member = conn.execute(
            "SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?",
            (ch["server_id"], current_user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Sem acesso ao canal.")
        rows = conn.execute(
            """
            SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url
            FROM messages m
            JOIN users u ON u.id = m.author_id
            WHERE m.channel_id = ? AND LOWER(m.content) LIKE LOWER(?)
            ORDER BY m.created_at DESC
            LIMIT 40
            """,
            (channel_id, pattern),
        ).fetchall()
        return [dict(r) for r in rows]


@app.post("/api/channels/{channel_id}/messages")
async def send_channel_message(
    channel_id: str,
    payload: MessageCreateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    rate_limiter.check(f"msg:{current_user['id']}", max_hits=30, window_seconds=15)
    content = payload.content.strip()
    attachment_url = validate_attachment_url(payload.attachment_url or "")
    reply_to_id = (payload.reply_to_id or "").strip()
    if not content and not attachment_url:
        raise HTTPException(status_code=400, detail="Mensagem vazia.")

    with db_session() as conn:
        ch = conn.execute(
            "SELECT c.server_id, c.slowmode_seconds, s.owner_id FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
            (channel_id,),
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        member = conn.execute(
            "SELECT role_name, role_color FROM server_members WHERE server_id = ? AND user_id = ?",
            (ch["server_id"], current_user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Sem acesso ao canal.")
        slow_sec = int(dict(ch).get("slowmode_seconds") or 0)
        if slow_sec > 0 and ch["owner_id"] != current_user["id"]:
            last_msg = conn.execute(
                "SELECT created_at FROM messages WHERE channel_id = ? AND author_id = ? ORDER BY created_at DESC LIMIT 1",
                (channel_id, current_user["id"]),
            ).fetchone()
            if last_msg:
                try:
                    elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(last_msg["created_at"])).total_seconds()
                    if elapsed < slow_sec:
                        wait_left = max(1, int(slow_sec - elapsed + 0.99))
                        raise HTTPException(status_code=429, detail=f"Modo lento ativo: aguarde {wait_left}s.")
                except ValueError:
                    pass

        msg_id = str(uuid.uuid4())
        now = utc_now()
        conn.execute(
            """
            INSERT INTO messages (
                id, channel_id, author_id, content, attachment_url, attachment_name, reply_to_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                msg_id,
                channel_id,
                current_user["id"],
                content,
                attachment_url,
                payload.attachment_name or "",
                reply_to_id,
                now,
            ),
        )
        msg = {
            "id": msg_id,
            "channel_id": channel_id,
            "server_id": ch["server_id"],
            "author_id": current_user["id"],
            "content": content,
            "attachment_url": attachment_url,
            "attachment_name": payload.attachment_name or "",
            "reply_to_id": reply_to_id,
            "is_pinned": 0,
            "edited_at": "",
            "created_at": now,
            "username": current_user["username"],
            "display_name": current_user["display_name"],
            "avatar_color": current_user["avatar_color"],
            "avatar_url": current_user.get("avatar_url", ""),
            "role_name": member["role_name"] if member else "",
            "role_color": member["role_color"] if member else "",
        }
        if reply_to_id:
            attach_message_extras(conn, [msg], "messages")
        else:
            msg["reactions"] = []
            msg["reply_to"] = None
        if random.randint(1, 25) == 1:
            prune_channel_messages(conn, channel_id)

    member_ids = get_server_member_ids(ch["server_id"])
    asyncio.create_task(
        manager.broadcast_to_users(
            member_ids, {"type": "channel_message", "message": msg}
        )
    )
    return msg


@app.patch("/api/channels/{channel_id}/messages/{message_id}")
async def edit_channel_message(
    channel_id: str,
    message_id: str,
    payload: MessageUpdateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    content = payload.content.strip()
    edited_at = utc_now()
    with db_session() as conn:
        ch = conn.execute(
            "SELECT server_id FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        cur = conn.execute(
            "UPDATE messages SET content = ?, edited_at = ? WHERE id = ? AND channel_id = ? AND author_id = ?",
            (content, edited_at, message_id, channel_id, current_user["id"]),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Mensagem não encontrada.")
    member_ids = get_server_member_ids(ch["server_id"])
    await manager.broadcast_to_users(
        member_ids,
        {
            "type": "channel_message_updated",
            "channel_id": channel_id,
            "message_id": message_id,
            "content": content,
            "edited_at": edited_at,
        },
    )
    return {"id": message_id, "content": content, "edited_at": edited_at}


@app.delete("/api/channels/{channel_id}/messages/{message_id}")
async def delete_channel_message(
    channel_id: str,
    message_id: str,
    current_user: dict = Depends(get_current_user),
) -> dict:
    with db_session() as conn:
        ch = conn.execute(
            "SELECT server_id FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        msg = conn.execute(
            "SELECT author_id, attachment_url FROM messages WHERE id = ? AND channel_id = ?",
            (message_id, channel_id),
        ).fetchone()
        if not msg:
            raise HTTPException(status_code=404, detail="Mensagem não encontrada.")
        member = conn.execute(
            "SELECT role FROM server_members WHERE server_id = ? AND user_id = ?",
            (ch["server_id"], current_user["id"]),
        ).fetchone()
        is_mod = member and member["role"] in ("owner", "admin")
        if msg["author_id"] != current_user["id"] and not is_mod:
            raise HTTPException(status_code=403, detail="Sem permissão para apagar.")
        conn.execute("DELETE FROM messages WHERE id = ?", (message_id,))
        conn.execute("DELETE FROM message_reactions WHERE message_id = ?", (message_id,))
        delete_upload_file(msg["attachment_url"])

    member_ids = get_server_member_ids(ch["server_id"])
    await manager.broadcast_to_users(
        member_ids,
        {
            "type": "channel_message_deleted",
            "channel_id": channel_id,
            "message_id": message_id,
        },
    )
    return {"ok": True}


@app.get("/api/channels/{channel_id}/pins")
async def get_pinned_messages(
    channel_id: str, current_user: dict = Depends(get_current_user)
) -> List[dict]:
    with db_session() as conn:
        ch = conn.execute(
            "SELECT c.server_id, c.slowmode_seconds, s.owner_id FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
            (channel_id,),
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        member = conn.execute(
            "SELECT role_name, role_color FROM server_members WHERE server_id = ? AND user_id = ?",
            (ch["server_id"], current_user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Sem acesso ao canal.")
        slow_sec = int(dict(ch).get("slowmode_seconds") or 0)
        if slow_sec > 0 and ch["owner_id"] != current_user["id"]:
            last_msg = conn.execute(
                "SELECT created_at FROM messages WHERE channel_id = ? AND author_id = ? ORDER BY created_at DESC LIMIT 1",
                (channel_id, current_user["id"]),
            ).fetchone()
            if last_msg:
                try:
                    elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(last_msg["created_at"])).total_seconds()
                    if elapsed < slow_sec:
                        wait_left = max(1, int(slow_sec - elapsed + 0.99))
                        raise HTTPException(status_code=429, detail=f"Modo lento ativo: aguarde {wait_left}s.")
                except ValueError:
                    pass
        rows = conn.execute(
            """
            SELECT m.*, u.username, u.display_name, u.avatar_color, u.avatar_url
            FROM messages m
            JOIN users u ON u.id = m.author_id
            WHERE m.channel_id = ? AND COALESCE(m.is_pinned, 0) = 1
            ORDER BY m.created_at DESC
            """,
            (channel_id,),
        ).fetchall()
        return attach_message_extras(conn, [dict(r) for r in rows], "messages")


@app.post("/api/channels/{channel_id}/messages/{message_id}/pin")
async def toggle_pin_message(
    channel_id: str,
    message_id: str,
    current_user: dict = Depends(get_current_user),
) -> dict:
    with db_session() as conn:
        ch = conn.execute(
            "SELECT c.server_id, c.slowmode_seconds, s.owner_id FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
            (channel_id,),
        ).fetchone()
        if not ch:
            raise HTTPException(status_code=404, detail="Canal não encontrado.")
        member = conn.execute(
            "SELECT role_name, role_color FROM server_members WHERE server_id = ? AND user_id = ?",
            (ch["server_id"], current_user["id"]),
        ).fetchone()
        if not member:
            raise HTTPException(status_code=403, detail="Sem acesso ao canal.")
        slow_sec = int(dict(ch).get("slowmode_seconds") or 0)
        if slow_sec > 0 and ch["owner_id"] != current_user["id"]:
            last_msg = conn.execute(
                "SELECT created_at FROM messages WHERE channel_id = ? AND author_id = ? ORDER BY created_at DESC LIMIT 1",
                (channel_id, current_user["id"]),
            ).fetchone()
            if last_msg:
                try:
                    elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(last_msg["created_at"])).total_seconds()
                    if elapsed < slow_sec:
                        wait_left = max(1, int(slow_sec - elapsed + 0.99))
                        raise HTTPException(status_code=429, detail=f"Modo lento ativo: aguarde {wait_left}s.")
                except ValueError:
                    pass
        msg = conn.execute(
            "SELECT COALESCE(is_pinned, 0) AS pinned FROM messages WHERE id = ? AND channel_id = ?",
            (message_id, channel_id),
        ).fetchone()
        if not msg:
            raise HTTPException(status_code=404, detail="Mensagem não encontrada.")
        new_pin = 0 if msg["pinned"] else 1
        conn.execute("UPDATE messages SET is_pinned = ? WHERE id = ?", (new_pin, message_id))

    member_ids = get_server_member_ids(ch["server_id"])
    await manager.broadcast_to_users(
        member_ids,
        {
            "type": "channel_message_pinned",
            "channel_id": channel_id,
            "message_id": message_id,
            "is_pinned": new_pin,
        },
    )
    return {"message_id": message_id, "is_pinned": new_pin}


@app.post("/api/messages/{message_id}/reactions")
async def toggle_reaction(
    message_id: str,
    payload: ReactionToggleRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    emoji = payload.emoji.strip()
    uid = current_user["id"]
    recipients: List[str] = []

    with db_session() as conn:
        ch_msg = conn.execute(
            """
            SELECT m.channel_id, c.server_id
            FROM messages m
            JOIN channels c ON c.id = m.channel_id
            WHERE m.id = ?
            """,
            (message_id,),
        ).fetchone()
        if ch_msg:
            member = conn.execute(
                "SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?",
                (ch_msg["server_id"], uid),
            ).fetchone()
            if not member:
                raise HTTPException(status_code=403, detail="Sem acesso.")
            recipients = [
                r["user_id"]
                for r in conn.execute(
                    "SELECT user_id FROM server_members WHERE server_id = ?",
                    (ch_msg["server_id"],),
                ).fetchall()
            ]
        else:
            dm_msg = conn.execute(
                "SELECT sender_id, receiver_id FROM dm_messages WHERE id = ?",
                (message_id,),
            ).fetchone()
            if not dm_msg or uid not in (dm_msg["sender_id"], dm_msg["receiver_id"]):
                raise HTTPException(status_code=404, detail="Mensagem não encontrada.")
            recipients = [dm_msg["sender_id"], dm_msg["receiver_id"]]

        existing = conn.execute(
            "SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
            (message_id, uid, emoji),
        ).fetchone()
        if existing:
            conn.execute(
                "DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?",
                (message_id, uid, emoji),
            )
        else:
            conn.execute(
                "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)",
                (message_id, uid, emoji),
            )
        reactions = get_message_reactions(conn, message_id)

    await manager.broadcast_to_users(
        recipients,
        {"type": "reaction_updated", "message_id": message_id, "reactions": reactions},
    )
    return {"message_id": message_id, "reactions": reactions}


@app.patch("/api/servers/{server_id}")
async def update_server(
    server_id: str,
    payload: ServerUpdateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    updates = {}
    if payload.name is not None:
        updates["name"] = payload.name.strip()
    if payload.icon_color is not None:
        updates["icon_color"] = validate_hex_color(payload.icon_color)
    if payload.icon_url is not None:
        updates["icon_url"] = validate_attachment_url(payload.icon_url)

    with db_session() as conn:
        srv = conn.execute(
            "SELECT owner_id, icon_url FROM servers WHERE id = ?", (server_id,)
        ).fetchone()
        if not srv:
            raise HTTPException(status_code=404, detail="Servidor não encontrado.")
        if srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode editar o servidor.")
        old_icon = srv["icon_url"] or ""
        if updates:
            set_clause = ", ".join(f"{k} = ?" for k in updates)
            values = list(updates.values()) + [server_id]
            conn.execute(f"UPDATE servers SET {set_clause} WHERE id = ?", values)
            if "icon_url" in updates and old_icon and old_icon != updates["icon_url"]:
                delete_upload_file(old_icon)
        updated_srv = conn.execute("SELECT * FROM servers WHERE id = ?", (server_id,)).fetchone()
        full = build_server_payload(conn, updated_srv)

    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids, {"type": "server_updated", "server_id": server_id}
    )
    return full


@app.patch("/api/servers/{server_id}/members/{member_id}")
async def update_member_role(
    server_id: str,
    member_id: str,
    payload: MemberRoleUpdateRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    updates = {}
    if payload.role is not None:
        updates["role"] = payload.role
    if payload.role_name is not None:
        updates["role_name"] = payload.role_name.strip()
    if payload.role_color is not None:
        updates["role_color"] = (
            validate_hex_color(payload.role_color, default="")
            if payload.role_color.strip()
            else ""
        )

    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode gerenciar cargos.")
        if member_id == srv["owner_id"] and "role" in updates:
            updates.pop("role")
        if updates:
            set_clause = ", ".join(f"{k} = ?" for k in updates)
            values = list(updates.values()) + [server_id, member_id]
            cur = conn.execute(
                f"UPDATE server_members SET {set_clause} WHERE server_id = ? AND user_id = ?",
                values,
            )
            if cur.rowcount == 0:
                raise HTTPException(status_code=404, detail="Membro não encontrado.")

    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids, {"type": "server_updated", "server_id": server_id}
    )
    return {"ok": True}


@app.post("/api/servers/{server_id}/leave")
async def leave_server(
    server_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    uid = current_user["id"]
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv:
            raise HTTPException(status_code=404, detail="Servidor não encontrado.")
        if srv["owner_id"] == uid:
            raise HTTPException(
                status_code=400,
                detail="Transfira a posse do servidor antes de sair.",
            )
        cur = conn.execute(
            "DELETE FROM server_members WHERE server_id = ? AND user_id = ?",
            (server_id, uid),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Você não pertence a este servidor.")

    invalidate_server_members_cache(server_id)
    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids + [uid], {"type": "server_updated", "server_id": server_id}
    )
    return {"ok": True}


@app.delete("/api/servers/{server_id}/members/{member_id}")
async def kick_member(
    server_id: str, member_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode expulsar membros.")
        if member_id == srv["owner_id"]:
            raise HTTPException(status_code=400, detail="O dono não pode ser expulso.")
        cur = conn.execute(
            "DELETE FROM server_members WHERE server_id = ? AND user_id = ?",
            (server_id, member_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Membro não encontrado.")

    invalidate_server_members_cache(server_id)
    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids + [member_id], {"type": "server_updated", "server_id": server_id}
    )
    return {"ok": True}


@app.post("/api/servers/{server_id}/transfer")
async def transfer_ownership(
    server_id: str,
    payload: TransferOwnerRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    new_owner_id = payload.new_owner_id.strip()
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode transferir a posse.")
        target = conn.execute(
            "SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?",
            (server_id, new_owner_id),
        ).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Membro não encontrado no servidor.")
        conn.execute("UPDATE servers SET owner_id = ? WHERE id = ?", (new_owner_id, server_id))
        conn.execute(
            "UPDATE server_members SET role = 'member' WHERE server_id = ? AND user_id = ?",
            (server_id, current_user["id"]),
        )
        conn.execute(
            "UPDATE server_members SET role = 'owner' WHERE server_id = ? AND user_id = ?",
            (server_id, new_owner_id),
        )

    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids, {"type": "server_updated", "server_id": server_id}
    )
    return {"ok": True}


# ---------- Account Security, Profiles, Blocks, Bans, Mentions & Link Preview ----------


@app.post("/api/auth/security")
async def update_account_security(
    payload: AccountSecurityRequest, current_user: dict = Depends(get_current_user)
) -> dict:
    if not verify_password(payload.current_password, current_user["password_hash"]):
        raise HTTPException(status_code=403, detail="Senha atual incorreta.")
    updates = {}
    if payload.new_email is not None:
        new_email = payload.new_email.strip().lower()
        if "@" not in new_email or "." not in new_email.split("@")[-1]:
            raise HTTPException(status_code=400, detail="E-mail inválido.")
        with db_session() as conn:
            dup = conn.execute(
                "SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ?",
                (new_email, current_user["id"]),
            ).fetchone()
            if dup:
                raise HTTPException(status_code=409, detail="E-mail já está em uso.")
        updates["email"] = new_email
    if payload.new_password is not None:
        updates["password_hash"] = hash_password(payload.new_password)
    if updates:
        set_clause = ", ".join(f"{k} = ?" for k in updates)
        values = list(updates.values()) + [current_user["id"]]
        with db_session() as conn:
            conn.execute(f"UPDATE users SET {set_clause} WHERE id = ?", values)
        invalidate_user_cache(current_user["id"])
    return serialize_user(get_user_by_id(current_user["id"]), include_email=True)


@app.post("/api/auth/delete")
async def delete_own_account(
    payload: AccountDeleteRequest, current_user: dict = Depends(get_current_user)
) -> dict:
    if not verify_password(payload.password, current_user["password_hash"]):
        raise HTTPException(status_code=403, detail="Senha incorreta.")
    uid = current_user["id"]
    delete_upload_file(current_user.get("avatar_url", ""))
    delete_upload_file(current_user.get("banner_url", ""))
    with db_session() as conn:
        member_srvs = conn.execute(
            "SELECT server_id FROM server_members WHERE user_id = ?", (uid,)
        ).fetchall()
        conn.execute("DELETE FROM users WHERE id = ?", (uid,))
    for row in member_srvs:
        invalidate_server_members_cache(row["server_id"])
    invalidate_user_cache(uid)
    return {"ok": True}


@app.get("/api/users/{target_id}/profile")
async def get_user_profile_details(
    target_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    uid = current_user["id"]
    with db_session() as conn:
        target = conn.execute("SELECT * FROM users WHERE id = ?", (target_id,)).fetchone()
        if not target:
            raise HTTPException(status_code=404, detail="Usuário não encontrado.")
        owned_count = conn.execute(
            "SELECT COUNT(*) AS cnt FROM servers WHERE owner_id = ?", (target_id,)
        ).fetchone()["cnt"]
        blocked_row = conn.execute(
            "SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?",
            (uid, target_id),
        ).fetchone()
        mutual_servers = conn.execute(
            """
            SELECT s.id, s.name, s.icon_color, s.icon_url
            FROM servers s
            JOIN server_members m1 ON m1.server_id = s.id AND m1.user_id = ?
            JOIN server_members m2 ON m2.server_id = s.id AND m2.user_id = ?
            ORDER BY LOWER(s.name)
            """,
            (uid, target_id),
        ).fetchall()
        my_friends = conn.execute(
            """
            SELECT CASE WHEN user_id = ? THEN friend_id ELSE user_id END AS fid
            FROM friendships WHERE status = 'accepted' AND (user_id = ? OR friend_id = ?)
            """,
            (uid, uid, uid),
        ).fetchall()
        my_fids = {r["fid"] for r in my_friends}
        their_friends = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_url, u.status
            FROM friendships f
            JOIN users u ON u.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END
            WHERE f.status = 'accepted' AND (f.user_id = ? OR f.friend_id = ?)
            """,
            (target_id, target_id, target_id),
        ).fetchall()
        mutual_friends = [
            serialize_user(dict(r)) for r in their_friends if r["id"] in my_fids and r["id"] != uid
        ]

    badges = []
    if owned_count > 0:
        badges.append({"id": "owner", "label": "Dono de Servidor"})
    badges.append({"id": "pioneer", "label": "Pioneiro do Sherex"})
    return {
        "user": serialize_user(dict(target)),
        "mutual_servers": [dict(s) for s in mutual_servers],
        "mutual_friends": mutual_friends,
        "is_blocked": bool(blocked_row),
        "badges": badges,
    }


@app.get("/api/blocks")
async def list_blocked_users(current_user: dict = Depends(get_current_user)) -> List[dict]:
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_url, u.status, u.created_at
            FROM user_blocks b
            JOIN users u ON u.id = b.blocked_id
            WHERE b.blocker_id = ?
            ORDER BY b.created_at DESC
            """,
            (current_user["id"],),
        ).fetchall()
    return [serialize_user(dict(r)) for r in rows]


@app.post("/api/users/{target_id}/block")
async def block_user(target_id: str, current_user: dict = Depends(get_current_user)) -> dict:
    uid = current_user["id"]
    if target_id == uid:
        raise HTTPException(status_code=400, detail="Você não pode bloquear a si mesmo.")
    with db_session() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)",
            (uid, target_id, utc_now()),
        )
        conn.execute(
            "DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)",
            (uid, target_id, target_id, uid),
        )
    await manager.broadcast_to_users([uid, target_id], {"type": "friends_updated"})
    return {"ok": True}


@app.delete("/api/users/{target_id}/block")
async def unblock_user(target_id: str, current_user: dict = Depends(get_current_user)) -> dict:
    with db_session() as conn:
        conn.execute(
            "DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?",
            (current_user["id"], target_id),
        )
    return {"ok": True}


@app.get("/api/servers/{server_id}/bans")
async def list_server_bans(
    server_id: str, current_user: dict = Depends(get_current_user)
) -> List[dict]:
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode ver banimentos.")
        rows = conn.execute(
            """
            SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_url, b.reason, b.created_at
            FROM server_bans b
            JOIN users u ON u.id = b.user_id
            WHERE b.server_id = ?
            ORDER BY b.created_at DESC
            """,
            (server_id,),
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/servers/{server_id}/bans/{member_id}")
async def ban_server_member(
    server_id: str,
    member_id: str,
    payload: ServerBanRequest,
    current_user: dict = Depends(get_current_user),
) -> dict:
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode banir membros.")
        if member_id == srv["owner_id"]:
            raise HTTPException(status_code=400, detail="O dono não pode ser banido.")
        conn.execute(
            """
            INSERT OR IGNORE INTO server_bans (server_id, user_id, banned_by, reason, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (server_id, member_id, current_user["id"], (payload.reason or "").strip(), utc_now()),
        )
        conn.execute(
            "DELETE FROM server_members WHERE server_id = ? AND user_id = ?",
            (server_id, member_id),
        )
    invalidate_server_members_cache(server_id)
    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(
        member_ids + [member_id], {"type": "server_updated", "server_id": server_id}
    )
    return {"ok": True}


@app.delete("/api/servers/{server_id}/bans/{user_id}")
async def unban_server_member(
    server_id: str, user_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode desbanir.")
        conn.execute(
            "DELETE FROM server_bans WHERE server_id = ? AND user_id = ?",
            (server_id, user_id),
        )
    return {"ok": True}


@app.post("/api/servers/{server_id}/invite/regenerate")
async def regenerate_server_invite(
    server_id: str, current_user: dict = Depends(get_current_user)
) -> dict:
    new_code = secrets.token_hex(4).upper()
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode gerar novo convite.")
        conn.execute("UPDATE servers SET invite_code = ? WHERE id = ?", (new_code, server_id))
    member_ids = get_server_member_ids(server_id)
    await manager.broadcast_to_users(member_ids, {"type": "server_updated", "server_id": server_id})
    return {"invite_code": new_code}


@app.delete("/api/servers/{server_id}")
async def delete_server(server_id: str, current_user: dict = Depends(get_current_user)) -> dict:
    member_ids = get_server_member_ids(server_id)
    with db_session() as conn:
        srv = conn.execute("SELECT owner_id, icon_url FROM servers WHERE id = ?", (server_id,)).fetchone()
        if not srv or srv["owner_id"] != current_user["id"]:
            raise HTTPException(status_code=403, detail="Apenas o dono pode excluir o servidor.")
        delete_upload_file(srv["icon_url"] or "")
        conn.execute("DELETE FROM servers WHERE id = ?", (server_id,))
    invalidate_server_members_cache(server_id)
    await manager.broadcast_to_users(member_ids, {"type": "server_updated", "server_id": server_id})
    return {"ok": True}


@app.get("/api/mentions")
async def list_recent_mentions(current_user: dict = Depends(get_current_user)) -> List[dict]:
    uid = current_user["id"]
    pattern = f"%@{current_user['username']}%"
    with db_session() as conn:
        rows = conn.execute(
            """
            SELECT m.id, m.channel_id, m.content, m.created_at,
                   c.name AS channel_name, s.id AS server_id, s.name AS server_name,
                   u.display_name AS author_name, u.username AS author_username,
                   u.avatar_color, u.avatar_url
            FROM messages m
            JOIN channels c ON c.id = m.channel_id
            JOIN servers s ON s.id = c.server_id
            JOIN server_members sm ON sm.server_id = s.id AND sm.user_id = ?
            JOIN users u ON u.id = m.author_id
            WHERE m.author_id != ? AND LOWER(m.content) LIKE LOWER(?)
            ORDER BY m.created_at DESC
            LIMIT 30
            """,
            (uid, uid, pattern),
        ).fetchall()
    return [dict(r) for r in rows]


def _is_safe_public_host(hostname: str) -> bool:
    import ipaddress
    import socket

    if not hostname:
        return False
    try:
        infos = socket.getaddrinfo(hostname, None)
    except Exception:
        return False
    for info in infos:
        ip_str = info[4][0].split("%")[0]
        try:
            ip = ipaddress.ip_address(ip_str)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                return False
        except ValueError:
            return False
    return True


@app.get("/api/link-preview")
async def get_link_preview(
    url: str = Query(..., min_length=8, max_length=500),
    current_user: dict = Depends(get_current_user),
) -> dict:
    import re as _re

    parsed = urllib.parse.urlparse(url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="URL inválida.")
    if not _is_safe_public_host(parsed.hostname):
        raise HTTPException(status_code=400, detail="Host não permitido.")
    rate_limiter.check(f"preview:{current_user['id']}", max_hits=20, window_seconds=30)

    def _fetch() -> dict:
        import html as _html

        class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                np = urllib.parse.urlparse(newurl)
                if np.scheme not in ("http", "https") or not _is_safe_public_host(np.hostname or ""):
                    raise urllib.error.URLError("Unsafe redirect target")
                return super().redirect_request(req, fp, code, msg, headers, newurl)

        opener = urllib.request.build_opener(_SafeRedirectHandler())
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "SherexBot/1.0 (+https://concordio-t5ld.onrender.com)"},
        )
        with opener.open(req, timeout=2.5) as resp:
            ctype = resp.headers.get("Content-Type", "")
            if "text/html" not in ctype.lower():
                return {"url": url, "title": parsed.hostname, "description": ""}
            raw = resp.read(65536).decode("utf-8", errors="ignore")
        title_m = _re.search(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)["\']', raw, _re.I)
        if not title_m:
            title_m = _re.search(r"<title[^>]*>(.*?)</title>", raw, _re.I | _re.S)
        desc_m = _re.search(r'<meta[^>]+property=["\']og:description["\'][^>]+content=["\']([^"\']+)["\']', raw, _re.I)
        if not desc_m:
            desc_m = _re.search(r'<meta[^>]+name=["\']description["\'][^>]+content=["\']([^"\']+)["\']', raw, _re.I)
        return {
            "url": url,
            "site": parsed.hostname,
            "title": _html.unescape(title_m.group(1).strip() if title_m else parsed.hostname)[:140],
            "description": _html.unescape(desc_m.group(1).strip() if desc_m else "")[:240],
        }

    try:
        return await asyncio.to_thread(_fetch)
    except Exception:
        return {"url": url, "site": parsed.hostname, "title": parsed.hostname, "description": ""}


# ---------- WebRTC ICE / TURN Config ----------


@app.get("/api/rtc/config")
async def get_rtc_config(current_user: dict = Depends(get_current_user)) -> dict:
    """Return STUN and optional TURN servers configured via environment variables."""
    ice_servers: List[dict] = [
        {"urls": "stun:stun.l.google.com:19302"},
        {"urls": "stun:stun1.l.google.com:19302"},
    ]
    custom_json = os.environ.get("ICE_SERVERS_JSON", "").strip()
    if custom_json:
        try:
            parsed = json.loads(custom_json)
            if isinstance(parsed, list):
                ice_servers.extend(parsed)
        except Exception:
            pass
    turn_url = os.environ.get("TURN_URL", "").strip()
    if turn_url:
        entry: dict = {"urls": [u.strip() for u in turn_url.split(",") if u.strip()]}
        turn_user = os.environ.get("TURN_USERNAME", "").strip()
        turn_cred = os.environ.get("TURN_CREDENTIAL", "").strip()
        if turn_user:
            entry["username"] = turn_user
        if turn_cred:
            entry["credential"] = turn_cred
        ice_servers.append(entry)
    return {"iceServers": ice_servers}


# ---------- File Uploads ----------


@app.post("/api/upload")
async def upload_file(
    file: UploadFile = File(...), current_user: dict = Depends(get_current_user)
) -> dict:
    rate_limiter.check(f"upload:{current_user['id']}", max_hits=15, window_seconds=60)
    safe_name = Path(file.filename or "arquivo").name
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_UPLOAD_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Tipo de arquivo não permitido ({ext or 'sem extensão'}).",
        )

    unique_name = f"{uuid.uuid4().hex[:12]}{ext}"
    dest = UPLOADS_DIR / unique_name
    total = 0
    try:
        with dest.open("wb") as buffer:
            while True:
                chunk = await file.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=413,
                        detail="Arquivo muito grande (limite de 10 MB).",
                    )
                buffer.write(chunk)
    except Exception:
        if dest.exists():
            dest.unlink(missing_ok=True)
        raise

    cloudinary_url = os.environ.get("CLOUDINARY_URL", "").strip()
    if cloudinary_url.startswith("cloudinary://"):
        try:
            parsed = urllib.parse.urlparse(cloudinary_url)
            cloud_name = parsed.hostname or ""
            api_key = urllib.parse.unquote(parsed.username or "")
            api_secret = urllib.parse.unquote(parsed.password or "")
            timestamp = str(int(time.time()))
            sig_base = f"folder=sherex&timestamp={timestamp}{api_secret}"
            signature = hashlib.sha1(sig_base.encode("utf-8")).hexdigest()

            boundary = f"----SherexBoundary{uuid.uuid4().hex}"
            file_bytes = dest.read_bytes()
            parts = []
            for k, v in [
                ("api_key", api_key),
                ("folder", "sherex"),
                ("timestamp", timestamp),
                ("signature", signature),
            ]:
                parts.append(
                    f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode("utf-8")
                )
            parts.append(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{safe_name}\"\r\nContent-Type: application/octet-stream\r\n\r\n".encode("utf-8")
                + file_bytes
                + f"\r\n--{boundary}--\r\n".encode("utf-8")
            )
            req = urllib.request.Request(
                f"https://api.cloudinary.com/v1_1/{cloud_name}/auto/upload",
                data=b"".join(parts),
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                cloud_res = json.loads(resp.read().decode("utf-8"))
            dest.unlink(missing_ok=True)
            return {"url": cloud_res["secure_url"], "name": safe_name}
        except Exception:
            pass

    return {"url": f"/uploads/{unique_name}", "name": safe_name}


# ---------- WebSocket Hub ----------


async def broadcast_voice_channel(channel_id: str, participants: List[dict]) -> None:
    if channel_id.startswith("dm:"):
        parts = channel_id.split(":")
        if len(parts) == 3:
            await manager.broadcast_to_users(
                [parts[1], parts[2]],
                {
                    "type": "voice_channel_update",
                    "server_id": None,
                    "channel_id": channel_id,
                    "participants": participants,
                },
            )
        return

    with db_session() as conn:
        ch = conn.execute(
            "SELECT server_id FROM channels WHERE id = ?", (channel_id,)
        ).fetchone()
    if not ch:
        return
    member_ids = get_server_member_ids(ch["server_id"])
    await manager.broadcast_to_users(
        member_ids,
        {
            "type": "voice_channel_update",
            "server_id": ch["server_id"],
            "channel_id": channel_id,
            "participants": participants,
        },
    )


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str = Query(...)) -> None:
    user_id = decode_token(token)
    user = get_user_by_id(user_id) if user_id else None
    if not user:
        await websocket.close(code=4001)
        return

    became_online = await manager.connect(user_id, websocket)
    # Always sync the user's own online presence to their newly connected socket
    await websocket.send_json({"type": "presence_update", "user": serialize_user(user, include_email=True)})
    if became_online:
        peers = get_related_user_ids(user_id)
        await manager.broadcast_to_users(
            peers, {"type": "presence_update", "user": serialize_user(user)}
        )

    try:
        while True:
            data: Dict = await websocket.receive_json()
            try:
                rate_limiter.check(f"ws:{user_id}", max_hits=60, window_seconds=10)
            except HTTPException:
                continue
            ev_type = data.get("type")
            if ev_type == "ping":
                await websocket.send_json({"type": "pong"})
                continue

            if ev_type == "chat_send":
                try:
                    rate_limiter.check(f"msg:{user_id}", max_hits=30, window_seconds=15)
                except HTTPException as exc:
                    await websocket.send_json({"type": "chat_error", "detail": exc.detail})
                    continue
                content = str(data.get("content") or "").strip()[:4000]
                if not content:
                    continue
                ch_id = data.get("channel_id")
                dm_uid = data.get("dm_user_id")
                msg_id = str(uuid.uuid4())
                now = utc_now()

                if ch_id:
                    def _prep_and_save_channel():
                        with db_session() as conn:
                            ch = conn.execute(
                                "SELECT c.server_id, c.slowmode_seconds, s.owner_id FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
                                (ch_id,),
                            ).fetchone()
                            if not ch:
                                return None, None, "Canal não encontrado."
                            mem = conn.execute(
                                "SELECT role_name, role_color FROM server_members WHERE server_id = ? AND user_id = ?",
                                (ch["server_id"], user_id),
                            ).fetchone()
                            if not mem:
                                return None, None, "Sem acesso ao canal."
                            slow_sec = int(dict(ch).get("slowmode_seconds") or 0)
                            if slow_sec > 0 and ch["owner_id"] != user_id:
                                last_msg = conn.execute(
                                    "SELECT created_at FROM messages WHERE channel_id = ? AND author_id = ? ORDER BY created_at DESC LIMIT 1",
                                    (ch_id, user_id),
                                ).fetchone()
                                if last_msg:
                                    try:
                                        elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(last_msg["created_at"])).total_seconds()
                                        if elapsed < slow_sec:
                                            return None, None, f"Modo lento ativo: aguarde {max(1, int(slow_sec - elapsed + 0.99))}s."
                                    except ValueError:
                                        pass
                            conn.execute(
                                "INSERT INTO messages (id, channel_id, author_id, content, attachment_url, attachment_name, reply_to_id, created_at) VALUES (?, ?, ?, ?, '', '', '', ?)",
                                (msg_id, ch_id, user_id, content, now),
                            )
                            return ch["server_id"], dict(mem), None

                    srv_id, mem, err_msg = await asyncio.to_thread(_prep_and_save_channel)
                    if err_msg:
                        await websocket.send_json({"type": "chat_error", "detail": err_msg})
                        continue
                    msg = {
                        "id": msg_id,
                        "channel_id": ch_id,
                        "server_id": srv_id,
                        "author_id": user_id,
                        "content": content,
                        "attachment_url": "",
                        "attachment_name": "",
                        "reply_to_id": "",
                        "reply_to": None,
                        "reactions": [],
                        "is_pinned": 0,
                        "edited_at": "",
                        "created_at": now,
                        "username": user["username"],
                        "display_name": user["display_name"],
                        "avatar_color": user["avatar_color"],
                        "avatar_url": user.get("avatar_url", ""),
                        "role_name": mem.get("role_name", ""),
                        "role_color": mem.get("role_color", ""),
                    }
                    asyncio.create_task(
                        manager.broadcast_to_users(
                            get_server_member_ids(srv_id),
                            {"type": "channel_message", "message": msg},
                        )
                    )
                elif dm_uid:
                    def _check_dm_allowed():
                        with db_session() as conn:
                            fr = conn.execute(
                                """
                                SELECT 1 FROM friendships
                                WHERE status = 'accepted'
                                  AND ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?))
                                """,
                                (user_id, dm_uid, dm_uid, user_id),
                            ).fetchone()
                            if not fr:
                                return "Você só pode enviar DMs para amigos adicionados."
                            tgt = conn.execute(
                                "SELECT allow_dms FROM users WHERE id = ?", (dm_uid,)
                            ).fetchone()
                            if not tgt:
                                return "Usuário não encontrado."
                            if not dict(tgt).get("allow_dms", 1):
                                return "Este usuário desativou mensagens diretas."
                            blk = conn.execute(
                                """
                                SELECT 1 FROM user_blocks
                                WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)
                                """,
                                (user_id, dm_uid, dm_uid, user_id),
                            ).fetchone()
                            if blk:
                                return "Conversa bloqueada entre os usuários."
                        return None

                    dm_err = await asyncio.to_thread(_check_dm_allowed)
                    if dm_err:
                        await websocket.send_json({"type": "chat_error", "detail": dm_err})
                        continue

                    def _save_dm_safe():
                        try:
                            with db_session() as conn:
                                conn.execute(
                                    "INSERT INTO dm_messages (id, sender_id, receiver_id, content, attachment_url, attachment_name, reply_to_id, created_at) VALUES (?, ?, ?, ?, '', '', '', ?)",
                                    (msg_id, user_id, dm_uid, content, now),
                                )
                        except Exception as exc:
                            print(f"[sherex] Falha ao persistir DM {msg_id}: {exc}")

                    msg = {
                        "id": msg_id,
                        "sender_id": user_id,
                        "receiver_id": dm_uid,
                        "content": content,
                        "attachment_url": "",
                        "attachment_name": "",
                        "reply_to_id": "",
                        "reply_to": None,
                        "reactions": [],
                        "is_pinned": 0,
                        "edited_at": "",
                        "created_at": now,
                        "username": user["username"],
                        "display_name": user["display_name"],
                        "avatar_color": user["avatar_color"],
                        "avatar_url": user.get("avatar_url", ""),
                    }
                    asyncio.create_task(
                        manager.broadcast_to_users(
                            [user_id, dm_uid], {"type": "dm_message", "message": msg}
                        )
                    )
                    asyncio.create_task(asyncio.to_thread(_save_dm_safe))
                continue

            if ev_type == "typing":
                channel_id = data.get("channel_id")
                dm_user_id = data.get("dm_user_id")
                payload = {
                    "type": "typing",
                    "user_id": user_id,
                    "display_name": user["display_name"],
                    "channel_id": channel_id,
                    "dm_user_id": dm_user_id,
                }
                if channel_id:
                    with db_session() as conn:
                        ch = conn.execute(
                            "SELECT server_id FROM channels WHERE id = ?", (channel_id,)
                        ).fetchone()
                        is_member = (
                            ch
                            and conn.execute(
                                "SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?",
                                (ch["server_id"], user_id),
                            ).fetchone()
                        )
                    if is_member:
                        members = [
                            m for m in get_server_member_ids(ch["server_id"]) if m != user_id
                        ]
                        await manager.broadcast_to_users(members, payload)
                elif dm_user_id and are_friends(user_id, dm_user_id):
                    await manager.send_to_user(dm_user_id, payload)

            elif ev_type == "voice_join":
                channel_id = data.get("channel_id")
                if not channel_id:
                    continue
                if isinstance(channel_id, str) and channel_id.startswith("dm:"):
                    parts = channel_id.split(":")
                    if len(parts) != 3 or user_id not in (parts[1], parts[2]):
                        continue
                    peer_id = parts[2] if parts[1] == user_id else parts[1]
                    if not await asyncio.to_thread(are_friends, user_id, peer_id):
                        continue
                else:
                    with db_session() as conn:
                        ch = conn.execute(
                            "SELECT server_id, type FROM channels WHERE id = ?",
                            (channel_id,),
                        ).fetchone()
                        is_member = (
                            ch
                            and ch["type"] == "voice"
                            and conn.execute(
                                "SELECT 1 FROM server_members WHERE server_id = ? AND user_id = ?",
                                (ch["server_id"], user_id),
                            ).fetchone()
                        )
                    if not is_member:
                        continue
                prev_ch, participants = manager.join_voice(
                    channel_id,
                    user,
                    muted=bool(data.get("muted", False)),
                    deafened=bool(data.get("deafened", False)),
                )
                if prev_ch and prev_ch != channel_id:
                    await broadcast_voice_channel(
                        prev_ch, manager.get_voice_participants(prev_ch)
                    )
                await broadcast_voice_channel(channel_id, participants)

            elif ev_type == "voice_leave":
                left_ch, participants = manager.leave_voice(user_id)
                if left_ch:
                    await broadcast_voice_channel(left_ch, participants)

            elif ev_type == "voice_mod":
                target_uid = data.get("target_user_id")
                action = data.get("action")
                ch_id = data.get("channel_id")
                if target_uid and ch_id and action in ("mute", "kick"):
                    with db_session() as conn:
                        row = conn.execute(
                            "SELECT s.owner_id FROM channels c JOIN servers s ON s.id = c.server_id WHERE c.id = ?",
                            (ch_id,),
                        ).fetchone()
                    if row and row["owner_id"] == user_id:
                        await manager.send_to_user(
                            target_uid,
                            {"type": "voice_mod", "action": action, "by": user["display_name"]},
                        )

            elif ev_type == "voice_state":
                ch_id, participants = manager.update_voice_state(
                    user_id,
                    muted=data.get("muted"),
                    deafened=data.get("deafened"),
                    screen_sharing=data.get("screen_sharing"),
                    camera_on=data.get("camera_on"),
                    speaking=data.get("speaking"),
                )
                if ch_id:
                    await broadcast_voice_channel(ch_id, participants)

            elif ev_type == "rtc_signal":
                target_id = data.get("target_user_id")
                my_voice = manager.user_voice_channel.get(user_id)
                if (
                    target_id
                    and my_voice
                    and manager.user_voice_channel.get(target_id) == my_voice
                ):
                    await manager.send_to_user(
                        target_id,
                        {
                            "type": "rtc_signal",
                            "from_user_id": user_id,
                            "from_user": serialize_user(user),
                            "channel_id": my_voice,
                            "signal_type": data.get("signal_type"),
                            "data": data.get("data"),
                        },
                    )

            elif ev_type == "dm_call_signal":
                target_id = data.get("target_user_id")
                if target_id:
                    def _can_call_dm():
                        if not are_friends(user_id, target_id):
                            return False
                        with db_session() as conn:
                            blk = conn.execute(
                                "SELECT 1 FROM user_blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)",
                                (user_id, target_id, target_id, user_id),
                            ).fetchone()
                        return not bool(blk)

                    if await asyncio.to_thread(_can_call_dm):
                        await manager.send_to_user(
                            target_id,
                            {
                                "type": "dm_call_signal",
                                "from_user_id": user_id,
                                "from_user": serialize_user(user),
                                "action": data.get("action"),
                                "data": data.get("data"),
                            },
                        )

    except WebSocketDisconnect:
        pass
    finally:
        went_offline = manager.disconnect(user_id, websocket)
        if went_offline:
            left_ch, participants = manager.leave_voice(user_id)
            if left_ch:
                await broadcast_voice_channel(left_ch, participants)
            peers = get_related_user_ids(user_id)
            fresh_user = get_user_by_id(user_id)
            if fresh_user:
                await manager.broadcast_to_users(
                    peers,
                    {"type": "presence_update", "user": serialize_user(fresh_user)},
                )


# ---------- Static Files & SPA Fallback ----------

UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/uploads", StaticFiles(directory=str(UPLOADS_DIR)), name="uploads")
app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
@app.get("/app")
@app.get("/login")
async def serve_index(request: Request) -> HTMLResponse:
    import html as _html

    raw_html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    proto = request.headers.get("x-forwarded-proto", request.url.scheme).split(",")[0].strip()
    host = request.headers.get("x-forwarded-host", request.url.netloc).split(",")[0].strip()
    origin = f"{proto}://{host}"
    og_img = f"{origin}/static/og-image.png"
    og_url = f"{origin}{request.url.path}"
    if request.url.query:
        og_url = f"{og_url}?{request.url.query}"

    raw_html = raw_html.replace('content="/static/og-image.png"', f'content="{_html.escape(og_img, quote=True)}"')
    raw_html = raw_html.replace('<meta property="og:url" content="/" />', f'<meta property="og:url" content="{_html.escape(og_url, quote=True)}" />')

    inv_code = (request.query_params.get("invite") or "").strip().upper()
    if inv_code:
        with db_session() as conn:
            srv = conn.execute(
                "SELECT name FROM servers WHERE UPPER(invite_code) = ?", (inv_code,)
            ).fetchone()
        if srv:
            safe_srv = _html.escape(srv["name"], quote=True)
            raw_html = raw_html.replace(
                "Sherex — Converse por voz, vídeo e texto",
                f"Convite para {safe_srv} — Sherex",
            )
            raw_html = raw_html.replace(
                "Seu espaço próprio para calls em alta qualidade, lives, servidores e chat em tempo real.",
                f"Você foi convidado para entrar no servidor {safe_srv} no Sherex!",
            )

    return HTMLResponse(
        content=raw_html,
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )
