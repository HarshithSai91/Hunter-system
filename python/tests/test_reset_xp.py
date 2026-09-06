"""
test_reset_xp.py — manual smoke test for xp.reset_xp (M3.6).

Run from the repo root with:

    python3 python/tests/test_reset_xp.py

Mirrors the test_quests.py / test_xp_ranks.py shape: single file,
no pytest, exits 0 on pass / non-zero on fail.

What it asserts:
  1. reset_xp on an empty DB is a no-op (idempotent).
  2. After reset_xp on a populated DB, sessions and daily_quests
     are both empty.
  3. compute_xp(conn) returns 0 after reset, even if pre-reset XP
     was > 0.
  4. After reset, calling quests.ensure_today_quests(conn)
     re-inserts exactly 4 rows for today (data model is healthy;
     INSERT OR IGNORE works against a wiped table).
  5. An open session is closed by reset_xp (via tracker.flush()),
     not left dangling — assert
     SELECT COUNT(*) FROM sessions WHERE ended_at IS NULL == 0
     after reset.
  6. The SessionTracker's FSM is clean post-reset: after reset_xp,
     calling tracker.record() with the same kind the user was on
     opens a new row (does NOT no-op).
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile
from datetime import datetime, timedelta, timezone

# Ensure python/ is on sys.path so `import xp`, `import sessions`,
# `import quests` work.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import db          # noqa: E402
import xp          # noqa: E402
import quests      # noqa: E402
import sessions    # noqa: E402
from sessions import SessionTracker, StateLike  # noqa: E402


def fail(msg: str) -> None:
    print(f"[FAIL] {msg}", file=sys.stderr)
    sys.exit(1)


def assert_eq(actual, expected, msg: str) -> None:
    if actual != expected:
        fail(f"{msg}: got {actual!r}, expected {expected!r}")


def assert_true(cond: bool, msg: str) -> None:
    if not cond:
        fail(msg)


def make_db() -> tuple[sqlite3.Connection, str]:
    """Fresh hunter.db in a tempdir. Caller must close + rmtree."""
    tmp = tempfile.mkdtemp(prefix="hunter-reset-test-")
    conn = db.init_db(tmp)
    return conn, tmp


def insert_closed_coding_session(
    conn,
    *,
    duration_seconds: int,
    started_at_local: datetime,
) -> int:
    """Insert a closed coding session, converting a local-time
    datetime to a UTC ISO 8601 string for storage.
    """
    local_utc_offset = datetime.now().astimezone().utcoffset()
    started_utc = started_at_local - local_utc_offset
    started_iso = started_utc.replace(tzinfo=timezone.utc).isoformat()
    ended_iso = (started_utc + timedelta(seconds=duration_seconds)) \
        .replace(tzinfo=timezone.utc).isoformat()
    conn.execute(
        "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
        "VALUES (?, ?, ?, ?)",
        ("coding", started_iso, ended_iso, duration_seconds),
    )
    return conn.execute("SELECT last_insert_rowid() AS id").fetchone()["id"]


def main() -> int:
    conn, tmp_dir = make_db()
    try:
        # ---- 1. reset_xp on empty DB is a no-op (idempotent) ----
        tracker = SessionTracker(conn)
        xp.reset_xp(conn, tracker)
        s = conn.execute("SELECT COUNT(*) AS c FROM sessions").fetchone()["c"]
        q = conn.execute("SELECT COUNT(*) AS c FROM daily_quests").fetchone()["c"]
        assert_eq(int(s), 0, "empty DB: sessions still empty after reset")
        assert_eq(int(q), 0, "empty DB: daily_quests still empty after reset")

        # ---- 2. After reset, both tables are empty ----
        # Build a populated state: 3 closed coding sessions for today,
        # a completed quest row, and an unrelated yesterday row.
        today_local = datetime.now().astimezone().replace(hour=10, minute=0)
        for i, minute_offset in enumerate([0, 30, 60]):
            insert_closed_coding_session(
                conn,
                duration_seconds=30 * 60,
                started_at_local=today_local + timedelta(minutes=minute_offset),
            )
        # Add a yesterday session that should also be wiped (wipe
        # is everything, not just today).
        yesterday = today_local - timedelta(days=1)
        insert_closed_coding_session(
            conn,
            duration_seconds=60 * 60,
            started_at_local=yesterday,
        )
        # And a quest row for today + a quest row for yesterday.
        today_str = today_local.date().isoformat()
        yesterday_str = yesterday.date().isoformat()
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, reward_xp, "
            "completed, completed_at) VALUES (?, ?, ?, ?, 1, ?)",
            (today_str, "Focus 1 hour", 60, 100, datetime.now(timezone.utc).isoformat()),
        )
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, reward_xp, "
            "completed, completed_at) VALUES (?, ?, ?, ?, 0, NULL)",
            (yesterday_str, "Stale", 60, 50),
        )
        # Sanity: data is in place
        s = conn.execute("SELECT COUNT(*) AS c FROM sessions").fetchone()["c"]
        q = conn.execute("SELECT COUNT(*) AS c FROM daily_quests").fetchone()["c"]
        assert_eq(int(s), 4, "4 sessions inserted (3 today + 1 yesterday)")
        assert_eq(int(q), 2, "2 quest rows inserted (1 today + 1 yesterday)")

        # Pre-reset XP should be > 0
        pre_xp = xp.compute_xp(conn)
        assert_true(pre_xp > 0, f"pre-reset XP > 0: {pre_xp}")

        # Wipe.
        xp.reset_xp(conn, tracker)
        s = conn.execute("SELECT COUNT(*) AS c FROM sessions").fetchone()["c"]
        q = conn.execute("SELECT COUNT(*) AS c FROM daily_quests").fetchone()["c"]
        assert_eq(int(s), 0, "sessions empty after reset")
        assert_eq(int(q), 0, "daily_quests empty after reset")

        # ---- 3. compute_xp(conn) == 0 after reset ----
        post_xp = xp.compute_xp(conn)
        assert_eq(post_xp, 0, "compute_xp == 0 after reset")

        # ---- 4. After reset, ensure_today_quests re-inserts 4 rows ----
        # The next /quests call would do this; we call it directly to
        # prove the data model is healthy.
        quests.ensure_today_quests(conn)
        q_today = conn.execute(
            "SELECT COUNT(*) AS c FROM daily_quests WHERE date = ?",
            (today_str,),
        ).fetchone()["c"]
        assert_eq(int(q_today), 4, "ensure_today_quests re-inserts 4 rows after wipe")

        # ---- 5. Open session is closed by reset_xp (no dangling rows) ----
        # Wipe again, then simulate a live focus block:
        xp.reset_xp(conn, tracker)
        # Mark the tracker as 'currently in a coding block' by directly
        # inserting an open row (this is what SessionTracker.record()
        # would do on a kind transition). We bypass record() here so
        # the test doesn't depend on classification logic.
        now_iso = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, NULL, NULL)",
            ("coding", now_iso),
        )
        # Adopt the open row into the tracker (mirrors what _adopt_open_session
        # would do at startup, but we trigger it explicitly).
        tracker._adopt_open_session()
        # Sanity: 1 open row exists.
        open_count = conn.execute(
            "SELECT COUNT(*) AS c FROM sessions WHERE ended_at IS NULL"
        ).fetchone()["c"]
        assert_eq(int(open_count), 1, "1 open session exists pre-reset")

        # Reset. tracker.flush() should close the open row; the
        # subsequent DELETE removes it. The post-reset DB should
        # have zero open rows.
        xp.reset_xp(conn, tracker)
        open_count = conn.execute(
            "SELECT COUNT(*) AS c FROM sessions WHERE ended_at IS NULL"
        ).fetchone()["c"]
        assert_eq(int(open_count), 0, "0 dangling open sessions after reset")

        # ---- 6. SessionTracker FSM is clean post-reset ----
        # After reset, tracker._last_kind is None. Calling record()
        # with the same kind the user was on should open a new row,
        # NOT no-op on the FSM check.
        # We call record() with a StateLike that classifies as
        # 'coding' (isCoding=True) — should open a new session row.
        tracker.record(StateLike(
            isCoding=True,
            isDistracted=False,
            idleSeconds=0.0,
        ))
        s = conn.execute("SELECT COUNT(*) AS c FROM sessions").fetchone()["c"]
        assert_eq(int(s), 1, "post-reset record() on coding opens a new row (FSM is clean)")

        # And the new row should be open (not closed). This proves
        # the reset cleared _last_kind — otherwise the FSM would
        # no-op and no row would be inserted at all.
        open_count = conn.execute(
            "SELECT COUNT(*) AS c FROM sessions WHERE ended_at IS NULL"
        ).fetchone()["c"]
        assert_eq(int(open_count), 1, "the new row is open (record() did not no-op)")

        print("[OK] reset_xp passed all M3.6 checks")
    finally:
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return 0


if __name__ == "__main__":
    sys.exit(main())
