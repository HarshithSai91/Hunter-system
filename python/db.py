"""
db.py — Hunter System SQLite layer (M3.1).

Owns:
  - The single sqlite3.Connection for the process (Flask's threaded mode
    means many threads can hit it; sqlite3 handles serialization, so a
    single connection is the simplest correct choice).
  - Schema creation + versioning via PRAGMA user_version.
  - PRAGMA tuning (WAL journal mode for better concurrent reads while
    a write is in flight — relevant when v5 adds an Electron-side reader).

Why stdlib sqlite3, not SQLAlchemy / peewee / etc:
  - Our query surface is tiny (insert + a handful of selects in M3.2+).
  - Zero install. v3 adds no new pip dep.
  - Easier to read for someone learning the codebase (user is a 3rd-year
    CSE student per memory — `cherukuri-creative-process.md`).

Why a separate module instead of putting it in main.py:
  - main.py is the Flask app factory + handshake. Persistence is a
    separate concern. Splitting them lets us `import db` in tests
    without booting Flask, and matches the pattern monitor.py already
    established in M2.2.

Schema versioning:
  - PRAGMA user_version is an integer we own. Read on startup; if 0,
    create tables at v1 and set it to 1. If non-zero but lower than
    the current expected, run migrations (M3.1 has none; future
    milestones will).
  - Simpler than Alembic. Migrations are just Python in a list, no
    down-versioning (if a user reverts a milestone, they're on their
    own — pre-M3.1 there is no persistent schema anyway).
"""

from __future__ import annotations

import logging
import os
import sqlite3
from pathlib import Path

log = logging.getLogger("hunter.db")


# ---------------------------------------------------------------------------
# Schema
# ---------------------------------------------------------------------------
#
# M3.1 schema (v1):
#   sessions — one row per focused/idle/distracted block. Open sessions
#   have ended_at=NULL; closed sessions have ended_at + duration_seconds
#   set. We don't normalize further; one table holds everything.
#
# Future tables (M3.2+, NOT created here):
#   - daily_quests (M3.4)
#   - user_stats (M3.2, MAYBE — depending on XP aggregation choice)
#   - achievements (v4+)
#
# When adding a new table or column: bump CURRENT_SCHEMA_VERSION, add a
# migration below, write the migration statement here. Do NOT edit the
# CREATE TABLE for an existing version — that defeats the point of
# versioning.

CURRENT_SCHEMA_VERSION = 1

_SCHEMA_V1 = """
CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('coding', 'idle', 'distracted', 'offline')),
    started_at TEXT NOT NULL,         -- ISO 8601 UTC
    ended_at TEXT,                    -- ISO 8601 UTC, NULL while open
    duration_seconds INTEGER           -- seconds, NULL while open
);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_kind ON sessions(kind);
"""

_MIGRATIONS: list[str] = []  # populated as the schema grows


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def init_db(user_data_dir: str) -> sqlite3.Connection:
    """Open (or create) the hunter database. Idempotent.

    Caller owns the returned connection. Flask's threaded mode will share
    it across threads; sqlite3 serializes writes and the GIL makes the
    Python-side wrapper thread-safe enough for our access pattern (one
    statement at a time from Flask handlers).

    @param user_data_dir absolute path to Electron's userData directory
                         (~/Library/Application Support/hunter-system on
                         macOS). We put hunter.db directly in here.
    @returns sqlite3.Connection with row_factory set to sqlite3.Row
             (lets us address columns by name).
    """
    db_path = Path(user_data_dir) / "hunter.db"
    log.info("opening database at %s", db_path)

    # isolation_level=None puts sqlite3 in "autocommit" mode — we manage
    # transactions explicitly via `with conn:` blocks where it matters.
    # Default isolation_level ("") would start an implicit transaction
    # that we never commit from some read paths, causing the WAL to
    # grow. Autocommit is the cleanest starting point for our usage.
    conn = sqlite3.connect(
        str(db_path),
        isolation_level=None,
        check_same_thread=False,  # Flask threads share the connection
    )
    conn.row_factory = sqlite3.Row

    _apply_schema(conn)
    _apply_pragmas(conn)
    return conn


def _apply_pragmas(conn: sqlite3.Connection) -> None:
    """Tune SQLite for our workload. Called once at startup.

    Why:
      - WAL: lets a future Electron-side reader (M5 dashboard?) read
        while python is mid-write. Negligible cost for a single-writer
        workload.
      - synchronous=NORMAL: still crash-safe on app exit (WAL replay)
        but ~2x faster than FULL. Trade-off documented in SQLite docs.
      - foreign_keys=ON: future-proofing. No FKs in v1 but M3.4+
        will have them (quests reference dates, achievements reference
        sessions). Cheaper to enable from day one than retro-fit.
      - busy_timeout=5s: serializes concurrent writers gracefully.
        /state polls arriving on multiple Flask threads won't error
        out — they'll wait up to 5s for the lock.
    """
    conn.executescript("""
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
    """)


def _apply_schema(conn: sqlite3.Connection) -> None:
    """Idempotent schema setup. Creates if missing, migrates if old."""
    current = conn.execute("PRAGMA user_version").fetchone()[0]

    if current == 0:
        log.info("first run — creating v1 schema")
        conn.executescript(_SCHEMA_V1)
        conn.execute(f"PRAGMA user_version = {CURRENT_SCHEMA_VERSION}")
        return

    if current < CURRENT_SCHEMA_VERSION:
        log.info("migrating schema v%d -> v%d", current, CURRENT_SCHEMA_VERSION)
        for offset in range(current, CURRENT_SCHEMA_VERSION):
            stmt = _MIGRATIONS[offset]
            if stmt:
                log.info("applying migration v%d -> v%d", offset, offset + 1)
                conn.executescript(stmt)
        conn.execute(f"PRAGMA user_version = {CURRENT_SCHEMA_VERSION}")
        return

    if current > CURRENT_SCHEMA_VERSION:
        # Downgrade. We don't support this. Log loudly so the user
        # notices if they accidentally restored an old backup.
        log.warning(
            "database schema is v%d, but this build expects <= v%d. "
            "Did you restore an older backup? Continuing read-only.",
            current, CURRENT_SCHEMA_VERSION,
        )
