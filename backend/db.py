"""SQLite and PostgreSQL (Neon) database helpers with connection pooling for Sherex."""

from contextlib import contextmanager
import os
from pathlib import Path
import re
import sqlite3
import threading
from typing import Any, Iterator, Optional, Sequence

DB_PATH = Path(__file__).resolve().parent.parent / "sherex.db"

_pg_pool: Optional[Any] = None
_pool_lock = threading.Lock()


def get_database_url() -> str:
    """Return DATABASE_URL if configured (e.g. Neon PostgreSQL), else empty string."""
    url = os.environ.get("DATABASE_URL", "").strip()
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    return url


def _get_pg_pool() -> Any:
    """Lazily create a thread-safe PostgreSQL connection pool for Neon."""
    global _pg_pool
    if _pg_pool is not None:
        return _pg_pool
    with _pool_lock:
        if _pg_pool is None:
            from psycopg.rows import dict_row
            from psycopg_pool import ConnectionPool

            _pg_pool = ConnectionPool(
                conninfo=get_database_url(),
                min_size=1,
                max_size=8,
                open=True,
                max_idle=120,
                max_lifetime=1800,
                kwargs={"row_factory": dict_row, "prepare_threshold": 0},
            )
    return _pg_pool


def _adapt_sql_for_postgres(sql: str) -> str:
    """Translate SQLite-flavored SQL (? placeholders, INSERT OR IGNORE) to PostgreSQL."""
    adapted = sql.replace("?", "%s")
    adapted = re.sub(r"\bCOLLATE\s+NOCASE\b", "", adapted, flags=re.IGNORECASE)
    if re.search(r"\bINSERT\s+OR\s+IGNORE\s+INTO\b", adapted, flags=re.IGNORECASE):
        adapted = re.sub(
            r"\bINSERT\s+OR\s+IGNORE\s+INTO\b",
            "INSERT INTO",
            adapted,
            flags=re.IGNORECASE,
        )
        adapted = adapted.rstrip().rstrip(";") + " ON CONFLICT DO NOTHING"
    return adapted


class _PgConnectionWrapper:
    """Lightweight wrapper around psycopg connection matching sqlite3 usage."""

    def __init__(self, conn: Any) -> None:
        self._conn = conn

    def execute(self, sql: str, params: Sequence[Any] = ()) -> Any:
        pg_sql = _adapt_sql_for_postgres(sql)
        return self._conn.execute(pg_sql, params)

    def executemany(self, sql: str, seq_of_params: Sequence[Sequence[Any]]) -> None:
        pg_sql = _adapt_sql_for_postgres(sql)
        with self._conn.cursor() as cur:
            cur.executemany(pg_sql, seq_of_params)

    def executescript(self, sql: str) -> None:
        for stmt in sql.split(";"):
            cleaned = stmt.strip()
            if cleaned:
                self._conn.execute(_adapt_sql_for_postgres(cleaned))

    def commit(self) -> None:
        self._conn.commit()

    def rollback(self) -> None:
        self._conn.rollback()

    def close(self) -> None:
        self._conn.close()


def get_connection() -> Any:
    """Create a direct SQLite connection (used when DATABASE_URL is not set)."""
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    return conn


@contextmanager
def db_session() -> Iterator[Any]:
    """Context manager using pooled PostgreSQL connections or SQLite locally."""
    if get_database_url():
        pool = _get_pg_pool()
        with pool.connection() as raw_conn:
            wrapped = _PgConnectionWrapper(raw_conn)
            try:
                yield wrapped
                raw_conn.commit()
            except Exception:
                raw_conn.rollback()
                raise
        return

    conn = get_connection()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    """Create all Sherex tables and indexes if they do not exist."""
    with db_session() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                username TEXT NOT NULL UNIQUE,
                display_name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE,
                password_hash TEXT NOT NULL,
                avatar_color TEXT NOT NULL DEFAULT '#5865F2',
                avatar_url TEXT DEFAULT '',
                status TEXT NOT NULL DEFAULT 'online',
                custom_status TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS friendships (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                friend_id TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                UNIQUE(user_id, friend_id),
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
                FOREIGN KEY(friend_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS servers (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                icon_color TEXT NOT NULL DEFAULT '#5865F2',
                icon_url TEXT DEFAULT '',
                owner_id TEXT NOT NULL,
                invite_code TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL,
                FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS server_members (
                server_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'member',
                role_name TEXT NOT NULL DEFAULT '',
                role_color TEXT NOT NULL DEFAULT '',
                joined_at TEXT NOT NULL,
                PRIMARY KEY(server_id, user_id),
                FOREIGN KEY(server_id) REFERENCES servers(id) ON DELETE CASCADE,
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS channels (
                id TEXT PRIMARY KEY,
                server_id TEXT NOT NULL,
                name TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'text',
                position INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY(server_id) REFERENCES servers(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                channel_id TEXT NOT NULL,
                author_id TEXT NOT NULL,
                content TEXT NOT NULL DEFAULT '',
                attachment_url TEXT DEFAULT '',
                attachment_name TEXT DEFAULT '',
                reply_to_id TEXT DEFAULT '',
                is_pinned INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                edited_at TEXT DEFAULT '',
                FOREIGN KEY(channel_id) REFERENCES channels(id) ON DELETE CASCADE,
                FOREIGN KEY(author_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_messages_channel_time
                ON messages(channel_id, created_at);

            CREATE TABLE IF NOT EXISTS dm_messages (
                id TEXT PRIMARY KEY,
                sender_id TEXT NOT NULL,
                receiver_id TEXT NOT NULL,
                content TEXT NOT NULL DEFAULT '',
                attachment_url TEXT DEFAULT '',
                attachment_name TEXT DEFAULT '',
                reply_to_id TEXT DEFAULT '',
                created_at TEXT NOT NULL,
                edited_at TEXT DEFAULT '',
                FOREIGN KEY(sender_id) REFERENCES users(id) ON DELETE CASCADE,
                FOREIGN KEY(receiver_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_dm_pair_time
                ON dm_messages(sender_id, receiver_id, created_at);

            CREATE INDEX IF NOT EXISTS idx_dm_receiver_time
                ON dm_messages(receiver_id, created_at);

            CREATE INDEX IF NOT EXISTS idx_server_members_user
                ON server_members(user_id);

            CREATE INDEX IF NOT EXISTS idx_friendships_friend
                ON friendships(friend_id);

            CREATE TABLE IF NOT EXISTS message_reactions (
                message_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                emoji TEXT NOT NULL,
                PRIMARY KEY(message_id, user_id, emoji),
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS user_blocks (
                blocker_id TEXT NOT NULL,
                blocked_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY(blocker_id, blocked_id),
                FOREIGN KEY(blocker_id) REFERENCES users(id) ON DELETE CASCADE,
                FOREIGN KEY(blocked_id) REFERENCES users(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS server_bans (
                server_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                banned_by TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                PRIMARY KEY(server_id, user_id),
                FOREIGN KEY(server_id) REFERENCES servers(id) ON DELETE CASCADE,
                FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
            );
            """
        )
        conn.commit()

        # Safe additive migrations for existing databases (SQLite & PostgreSQL)
        migrations = [
            "ALTER TABLE messages ADD COLUMN reply_to_id TEXT DEFAULT ''",
            "ALTER TABLE dm_messages ADD COLUMN reply_to_id TEXT DEFAULT ''",
            "ALTER TABLE dm_messages ADD COLUMN edited_at TEXT DEFAULT ''",
            "ALTER TABLE messages ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE server_members ADD COLUMN role_name TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE server_members ADD COLUMN role_color TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE users ADD COLUMN about_me TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE users ADD COLUMN pronouns TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE users ADD COLUMN banner_url TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE users ADD COLUMN allow_friend_requests INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE users ADD COLUMN allow_dms INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE channels ADD COLUMN topic TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE channels ADD COLUMN slowmode_seconds INTEGER NOT NULL DEFAULT 0",
        ]
        for stmt in migrations:
            try:
                conn.execute(stmt)
                conn.commit()
            except Exception:
                conn.rollback()
