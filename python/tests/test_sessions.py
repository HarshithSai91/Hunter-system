"""
test_sessions.py — manual smoke test for sessions.py.

Run from the repo root with:

    python3 python/tests/test_sessions.py

Mirrors test_monitor.py's shape: single file, no pytest, exits 0 on
pass / non-zero on fail. Stays consistent with the project's "no test
runner" stance from M2.2.

What it asserts:
  1. SessionTracker opens a new session on first record().
  2. Re-recording the same kind does NOT open a new row.
  3. Switching kinds closes the previous row and opens a new one.
  4. duration_seconds is computed on close.
  5. flush() closes an open session.
  6. flush() is idempotent (safe to call when nothing is open).
  7. _classify() produces the four kinds correctly.

Uses a tempfile-backed sqlite3 connection so we don't touch the real
hunter.db. Each run starts clean.
"""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone

# Ensure python/ is on sys.path so `import sessions` works.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import db  # noqa: E402
from sessions import SessionTracker, StateLike  # noqa: E402


def fail(msg: str) -> None:
    print(f"[FAIL] {msg}", file=sys.stderr)
    sys.exit(1)


def make_conn() -> tuple[sqlite3.Connection, str]:
    """Open a fresh hunter.db in a temp dir we manage ourselves.

    Returns (conn, dir_path). Test must close conn and call
    shutil.rmtree(dir_path) to clean up. We can't use
    `with tempfile.TemporaryDirectory()` because the context manager
    removes the dir on exit while sqlite still has the WAL/SHM file
    handles open -> "disk I/O error" at exit.
    """
    import shutil
    tmp = tempfile.mkdtemp(prefix="hunter-test-")
    conn = db.init_db(tmp)
    return conn, tmp


def count_sessions(conn: sqlite3.Connection) -> int:
    return conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]


def get_session(conn: sqlite3.Connection, sid: int) -> sqlite3.Row:
    return conn.execute("SELECT * FROM sessions WHERE id = ?", (sid,)).fetchone()


def assert_eq(actual, expected, msg: str) -> None:
    if actual != expected:
        fail(f"{msg}: got {actual!r}, expected {expected!r}")


def main() -> int:
    import shutil

    conn, tmp_dir = make_conn()
    final_row_count = 0
    try:
        # Sanity: schema applied
        row_count = count_sessions(conn)
        assert_eq(row_count, 0, "fresh DB session count")

        tracker = SessionTracker(conn)

        # 1. First record opens a session.
        tracker.record(StateLike(isCoding=True, isDistracted=False, idleSeconds=0.0))
        assert_eq(count_sessions(conn), 1, "after first record: row count")
        assert_eq(tracker._open_kind, "coding", "first session kind")
        assert tracker._open_id is not None

        # 2. Re-recording the same kind does NOT open a new row.
        tracker.record(StateLike(isCoding=True, isDistracted=False, idleSeconds=10.0))
        assert_eq(count_sessions(conn), 1, "same-kind record: row count unchanged")

        # 3. Switching kinds closes the previous and opens a new one.
        tracker.record(StateLike(isCoding=False, isDistracted=True, idleSeconds=5.0))
        assert_eq(count_sessions(conn), 2, "after kind switch: row count")
        # First row should be closed with a non-NULL duration.
        first = get_session(conn, 1)
        assert first is not None, "first session row missing"
        assert first["kind"] == "coding", "first row kind"
        assert first["ended_at"] is not None, "first row should be closed"
        assert first["duration_seconds"] is not None, "first row should have duration"
        assert first["duration_seconds"] >= 0, f"duration should be non-negative, got {first['duration_seconds']}"

        # 4. Idle classification
        tracker.record(StateLike(isCoding=False, isDistracted=False, idleSeconds=120.0))
        assert_eq(count_sessions(conn), 3, "after idle record: row count")
        assert_eq(tracker._open_kind, "idle", "idle classification")

        # 5. Offline classification
        tracker.record(StateLike(isCoding=False, isDistracted=False, idleSeconds=0.0, offline=True))
        assert_eq(tracker._open_kind, "offline", "offline overrides other classifications")

        # 6. flush() closes the open session.
        tracker.flush()
        assert_eq(tracker._open_id, None, "flush clears open_id")
        last = get_session(conn, count_sessions(conn))
        assert last["ended_at"] is not None, "flushed session should have ended_at"
        assert last["duration_seconds"] is not None, "flushed session should have duration"

        # 7. flush() is idempotent.
        tracker.flush()
        # Trace through:
        #   record(coding)         -> row 1 opened (coding)
        #   record(coding, idle=10) -> same kind, no-op
        #   record(distracted)      -> switch: close row 1, open row 2 (distracted)
        #   record(idle, 120)       -> switch: close row 2, open row 3 (idle)
        #   record(offline)         -> switch: close row 3, open row 4 (offline)
        #   flush()                 -> close row 4
        #   flush()                 -> no-op
        # Total rows = 4
        final_row_count = count_sessions(conn)
        assert_eq(final_row_count, 4, "trace row count after double flush")

        # 8. _classify unit checks
        assert_eq(SessionTracker._classify(StateLike(True, False, 0.0)), "coding", "classify coding")
        assert_eq(SessionTracker._classify(StateLike(False, True, 0.0)), "distracted", "classify distracted")
        assert_eq(SessionTracker._classify(StateLike(False, False, 120.0)), "idle", "classify idle")
        assert_eq(SessionTracker._classify(StateLike(False, False, 0.0, offline=True)), "offline", "classify offline")
        # Coding wins on tie
        assert_eq(SessionTracker._classify(StateLike(True, True, 0.0)), "coding", "classify coding+distracted tie")
        # active but unrecognized app = coding (per sessions.py policy)
        assert_eq(SessionTracker._classify(StateLike(False, False, 5.0)), "coding", "classify active-neutral as coding")

        # 9. Crash recovery: a fresh tracker on a DB with an open row
        #    adopts it, then closes on first record() of a different kind.
        # Manually insert an orphan open session to simulate a crash.
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES ('coding', ?, NULL, NULL)",
            (datetime.now(timezone.utc).isoformat(),),
        )
        assert_eq(count_sessions(conn), 5, "after orphan insert: row count")

        new_tracker = SessionTracker(conn)
        # Adopted: open_id is the orphan's id (5)
        assert_eq(new_tracker._open_id, 5, "crash recovery: adopted session id")
        assert_eq(new_tracker._open_kind, "coding", "crash recovery: adopted kind")

        # First record of same kind is a no-op — orphan stays open.
        new_tracker.record(StateLike(isCoding=True, isDistracted=False, idleSeconds=0.0))
        orphan = get_session(conn, 5)
        assert orphan["ended_at"] is None, "same-kind after adoption should not close orphan"

        # First record of different kind closes the orphan and opens a new one.
        new_tracker.record(StateLike(isCoding=False, isDistracted=False, idleSeconds=120.0))
        orphan = get_session(conn, 5)
        assert orphan["ended_at"] is not None, "kind switch after adoption closes orphan"
        assert orphan["duration_seconds"] is not None, "orphan closed with duration"
        assert_eq(count_sessions(conn), 6, "kind switch after adoption: row count")
        new_tracker.flush()  # tidy up

        print("[OK] SessionTracker passed all M3.1 checks")
        print(f"     final row count: {final_row_count}")
    finally:
        # Close the connection BEFORE deleting the temp dir, otherwise
        # SQLite's WAL/SHM files throw disk I/O errors on Windows-style
        # "file in use" semantics and the cleanup fails.
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return 0


if __name__ == "__main__":
    sys.exit(main())
