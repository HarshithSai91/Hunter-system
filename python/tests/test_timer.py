"""
test_timer.py — manual smoke test for the v4 focus timer XP-grant path.

Run from the repo root with:

    python3 python/tests/test_timer.py

Mirrors the test_reset_xp.py / test_quests.py shape: single file,
no pytest, exits 0 on pass / non-zero on fail.

What it asserts:
  1. After /timer/complete on an empty DB, the DB has exactly one
     xp_events row with reason='timer' and amount=25.
  2. compute_xp(conn) returns 25 after one completion.
  3. The /timer/complete response is a valid ProgressSnapshot JSON
     (xp=25, rank='E', etc.) so the IPC handler can observe a
     rank-up immediately without a second /progress round-trip.
  4. Multiple completions stack: 3 grants -> compute_xp == 75.
  5. reset_xp also wipes xp_events (the v4 wipe is comprehensive).
  6. KNOWN_XP_REASONS guards unknown reasons at the db.grant_xp
     level (a buggy caller can't insert 'timeer' rows).
  7. Schema v2 -> v3 migration adds the xp_events table on
     existing v2 databases.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile

# Ensure python/ is on sys.path so `import db`, `import xp`, etc. work.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import db          # noqa: E402
import xp          # noqa: E402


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
    """Fresh hunter.db in a tempdir at the current schema version."""
    tmp = tempfile.mkdtemp(prefix="hunter-timer-test-")
    conn = db.init_db(tmp)
    return conn, tmp


def make_db_at_v2() -> tuple[sqlite3.Connection, str]:
    """Create a v2-schema DB (no xp_events table) to exercise the migration.

    We hand-craft the schema to match db._SCHEMA_V1 + db._MIGRATION_V1_TO_V2,
    then set PRAGMA user_version = 2. A subsequent db.init_db() call on the
    same file would (a) skip the fresh-install path because the file exists
    already, and (b) run only the v2->v3 migration.

    We simulate that path inline here: the conn is opened fresh, so we
    just need to construct the right v2 layout and then call
    _apply_schema() to verify the migration runs correctly.
    """
    tmp = tempfile.mkdtemp(prefix="hunter-timer-test-v2-")
    db_path = os.path.join(tmp, "hunter.db")
    # Build a v2-schema DB by hand.
    raw = sqlite3.connect(db_path, isolation_level=None)
    raw.row_factory = sqlite3.Row
    raw.executescript(db._SCHEMA_V1)
    raw.executescript(db._MIGRATION_V1_TO_V2)
    raw.execute("PRAGMA user_version = 2")
    raw.close()
    # Now reopen via db.init_db which runs the v2->v3 migration.
    conn = db.init_db(tmp)
    return conn, tmp


def main() -> int:
    # ---- 1. After one completion, DB has 1 xp_events row ----
    conn, tmp_dir = make_db()
    try:
        event_id = db.grant_xp(conn, amount=25, reason="timer")
        assert_true(isinstance(event_id, int) and event_id > 0, "grant_xp returned positive int id")
        row = conn.execute(
            "SELECT amount, reason FROM xp_events WHERE id = ?", (event_id,)
        ).fetchone()
        assert_eq(int(row["amount"]), 25, "xp_events.amount == 25")
        assert_eq(row["reason"], "timer", "xp_events.reason == 'timer'")
        count = conn.execute("SELECT COUNT(*) AS c FROM xp_events").fetchone()["c"]
        assert_eq(int(count), 1, "exactly 1 xp_events row after first grant")

        # ---- 2. compute_xp reflects the grant ----
        assert_eq(xp.compute_xp(conn), 25, "compute_xp == 25 after one grant")

        # ---- 3. /timer/complete returns a valid ProgressSnapshot ----
        # Mimic what main.py's /timer/complete handler does.
        snap = xp.build_progress(conn)
        snap_json = snap.to_json()
        assert_eq(snap_json["xp"], 25, "build_progress.xp == 25")
        assert_eq(snap_json["rank"], "E", "still rank E at 25 XP")
        assert_eq(snap_json["rankIndex"], 0, "rankIndex 0")
        assert_eq(snap_json["totalFocusedMinutes"], 0, "no focused minutes (timer grant is not a session)")
        # `at` should be a non-empty ISO 8601 string
        assert_true(
            isinstance(snap_json["at"], str) and len(snap_json["at"]) > 0,
            f"at is a non-empty string (got {snap_json['at']!r})",
        )
        # `ranks` is a list of 6 entries (E..S)
        assert_eq(len(snap_json["ranks"]), 6, "ranks table has 6 entries")

        # ---- 4. Stacking grants: 3 completions -> 75 XP ----
        for _ in range(2):
            db.grant_xp(conn, amount=25, reason="timer")
        count = conn.execute("SELECT COUNT(*) AS c FROM xp_events").fetchone()["c"]
        assert_eq(int(count), 3, "3 xp_events rows after 3 grants")
        assert_eq(xp.compute_xp(conn), 75, "compute_xp == 75 after 3 grants")

        # ---- 5. reset_xp wipes xp_events ----
        # Need a tracker for the reset_xp call. The tests already
        # import a similar pattern in test_reset_xp.py.
        from sessions import SessionTracker
        tracker = SessionTracker(conn)
        xp.reset_xp(conn, tracker)
        count = conn.execute("SELECT COUNT(*) AS c FROM xp_events").fetchone()["c"]
        assert_eq(int(count), 0, "xp_events empty after reset_xp")
        assert_eq(xp.compute_xp(conn), 0, "compute_xp == 0 after reset_xp")
    finally:
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    # ---- 6. KNOWN_XP_REASONS guards unknown reasons ----
    conn, tmp_dir = make_db()
    try:
        try:
            db.grant_xp(conn, amount=25, reason="timeer")  # typo
        except ValueError as e:
            assert_true("timeer" in str(e), f"error message names the bad reason: {e!r}")
        else:
            fail("grant_xp accepted an unknown reason; should have raised ValueError")

        # And negative amount is rejected.
        try:
            db.grant_xp(conn, amount=0, reason="timer")
        except ValueError:
            pass
        else:
            fail("grant_xp accepted amount=0; should have raised ValueError")

        # The DB should still be empty after both rejected calls.
        count = conn.execute("SELECT COUNT(*) AS c FROM xp_events").fetchone()["c"]
        assert_eq(int(count), 0, "no rows after rejected grants")
    finally:
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    # ---- 7. Schema migration v2 -> v3 adds xp_events ----
    conn, tmp_dir = make_db_at_v2()
    try:
        # The migration should have run on init_db. Verify:
        version = conn.execute("PRAGMA user_version").fetchone()[0]
        assert_eq(int(version), 3, "schema version is v3 after migration")
        # Table should exist and be usable.
        db.grant_xp(conn, amount=25, reason="timer")
        count = conn.execute("SELECT COUNT(*) AS c FROM xp_events").fetchone()["c"]
        assert_eq(int(count), 1, "xp_events usable after v2->v3 migration")
    finally:
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print("[OK] timer passed all v4 checks")
    return 0


if __name__ == "__main__":
    sys.exit(main())
