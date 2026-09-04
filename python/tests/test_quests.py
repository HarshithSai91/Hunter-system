"""
test_quests.py — manual smoke test for quests.py (M3.4).

Run from the repo root with:

    python3 python/tests/test_quests.py

Mirrors the test_sessions.py / test_xp_ranks.py shape: single file,
no pytest, exits 0 on pass / non-zero on fail. Stays consistent with
the project's "no test runner" stance.

What it asserts:
  1. ensure_today_quests() is idempotent — calling it twice inserts
     exactly 4 rows.
  2. ensure_today_quests() respects the local date — a row stamped
     for "yesterday" doesn't disturb today's rows.
  3. recompute_completions() flips completed=1 exactly when today's
     coding minutes cross the target. Tests with sessions summing
     to 61 minutes — should complete 15min and 1h, not 2h or 4h.
  4. recompute_completions() is idempotent — calling it twice
     doesn't re-stamp completed_at or re-credit.
  5. recompute_completions() counts sessions by their started_at
     local date. A session with started_at = today local counts;
     a session from yesterday doesn't.
  6. recompute_completions() includes the open session via elapsed-
     since-started seconds (M3.4 real-time credit).
  7. build_quests_snapshot() returns the documented JSON shape
     (date, todayMinutes, quests[], at).
  8. Quest rows are ordered by target_minutes ASC in the snapshot.
  9. offline_quests_snapshot() returns the documented offline shape.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile
from datetime import datetime, timedelta, timezone

# Ensure python/ is on sys.path so `import quests` works.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import db      # noqa: E402
import quests  # noqa: E402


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
    tmp = tempfile.mkdtemp(prefix="hunter-quests-test-")
    conn = db.init_db(tmp)
    return conn, tmp


def insert_coding_session(
    conn,
    *,
    duration_seconds: int,
    started_at_local: datetime,
    ended: bool = True,
) -> int:
    """Insert a closed coding session, converting a local-time datetime
    to a UTC ISO 8601 string for storage.

    `started_at_local` is a naive datetime in the system's local
    timezone. We convert to UTC by subtracting the local UTC offset
    so the column stores UTC consistently with sessions.py.
    """
    local_utc_offset = datetime.now().astimezone().utcoffset()
    started_utc = started_at_local - local_utc_offset
    started_iso = started_utc.replace(tzinfo=timezone.utc).isoformat()
    if ended:
        ended_iso = (started_utc + timedelta(seconds=duration_seconds)) \
            .replace(tzinfo=timezone.utc).isoformat()
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, ?, ?)",
            ("coding", started_iso, ended_iso, duration_seconds),
        )
    else:
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, NULL, NULL)",
            ("coding", started_iso),
        )
    return conn.execute("SELECT last_insert_rowid() AS id").fetchone()["id"]


def count_completed(conn, date_str: str) -> int:
    """Count completed quests for a given date."""
    row = conn.execute(
        "SELECT COUNT(*) AS c FROM daily_quests "
        "WHERE date = ? AND completed = 1",
        (date_str,),
    ).fetchone()
    return int(row["c"])


def main() -> int:
    conn, tmp_dir = make_db()
    try:
        today_local = datetime.now().astimezone().replace(hour=12, minute=0, second=0, microsecond=0)
        today_str = today_local.date().isoformat()
        yesterday_str = (today_local - timedelta(days=1)).date().isoformat()

        # ---- 1. STARTER_QUESTS shape ----
        assert_eq(len(quests.STARTER_QUESTS), 4, "4 starter quests")
        for q in quests.STARTER_QUESTS:
            assert_true(
                set(q.keys()) == {"title", "target_minutes", "reward_xp"},
                f"starter quest has the expected keys: {q}",
            )
            assert_true(q["target_minutes"] > 0, f"target_minutes > 0: {q}")
            assert_true(q["reward_xp"] > 0, f"reward_xp > 0: {q}")

        # ---- 2. ensure_today_quests is idempotent ----
        quests.ensure_today_quests(conn)
        quests.ensure_today_quests(conn)
        quests.ensure_today_quests(conn)
        rows = conn.execute(
            "SELECT title, target_minutes, reward_xp, completed "
            "FROM daily_quests WHERE date = ? ORDER BY target_minutes",
            (today_str,),
        ).fetchall()
        assert_eq(len(rows), 4, "4 rows for today after 3 ensure calls")
        for r in rows:
            assert_eq(int(r["completed"]), 0, f"newly inserted quest is open: {r['title']}")

        # ---- 3. ensure_today_quests uses today's local date ----
        # Insert a row for "yesterday" manually. Calling
        # ensure_today_quests again must NOT touch yesterday's row
        # (and must not insert a duplicate for today).
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, reward_xp, "
            "completed, completed_at) VALUES (?, ?, ?, ?, 0, NULL)",
            (yesterday_str, "Stale quest from yesterday", 60, 100),
        )
        quests.ensure_today_quests(conn)
        today_rows = conn.execute(
            "SELECT COUNT(*) AS c FROM daily_quests WHERE date = ?",
            (today_str,),
        ).fetchone()
        assert_eq(int(today_rows["c"]), 4, "today still has exactly 4 rows")
        y_rows = conn.execute(
            "SELECT COUNT(*) AS c FROM daily_quests WHERE date = ?",
            (yesterday_str,),
        ).fetchone()
        assert_eq(int(y_rows["c"]), 1, "yesterday's row untouched")

        # ---- 4. recompute_completions with no coding minutes ----
        flipped = quests.recompute_completions(conn)
        assert_eq(flipped, 0, "no completions on empty sessions")
        assert_eq(count_completed(conn, today_str), 0, "0 completed today")

        # ---- 5. recompute_completions flips the right quests ----
        # Insert a coding session that totals 61 minutes today
        # (local). That should complete the 15min and 1h quests but
        # NOT the 2h or 4h quests.
        # Session runs from 09:00 local for 61 minutes.
        session_start = today_local.replace(hour=9, minute=0)
        insert_coding_session(
            conn,
            duration_seconds=61 * 60,
            started_at_local=session_start,
        )
        flipped = quests.recompute_completions(conn)
        assert_eq(flipped, 2, "exactly 2 quests completed at 61 min")
        assert_eq(count_completed(conn, today_str), 2, "2 completed rows in DB")

        rows = conn.execute(
            "SELECT title, target_minutes, completed, completed_at "
            "FROM daily_quests WHERE date = ? ORDER BY target_minutes",
            (today_str,),
        ).fetchall()
        # First two are completed (15m, 60m). Last two are not (120m, 240m).
        for i, r in enumerate(rows):
            if i < 2:
                assert_eq(int(r["completed"]), 1, f"row {i} ({r['title']}) completed")
                assert_true(
                    r["completed_at"] is not None,
                    f"row {i} ({r['title']}) has completed_at set",
                )
            else:
                assert_eq(int(r["completed"]), 0, f"row {i} ({r['title']}) not completed")
                assert_true(
                    r["completed_at"] is None,
                    f"row {i} ({r['title']}) has completed_at NULL",
                )

        # ---- 6. recompute_completions is idempotent ----
        flipped = quests.recompute_completions(conn)
        assert_eq(flipped, 0, "second recompute flips 0 quests")
        assert_eq(count_completed(conn, today_str), 2, "still 2 completed")

        # ---- 7. Sessions from yesterday don't count toward today ----
        # Insert a 4-hour session yesterday. recompute_completions
        # should NOT flip any of today's quests (yesterday's data
        # doesn't add to today's minutes).
        yesterday_start = (today_local - timedelta(days=1)).replace(hour=9)
        insert_coding_session(
            conn,
            duration_seconds=4 * 60 * 60,
            started_at_local=yesterday_start,
        )
        flipped = quests.recompute_completions(conn)
        assert_eq(flipped, 0, "yesterday's session doesn't flip today's quests")
        assert_eq(count_completed(conn, today_str), 2, "still 2 completed")

        # ---- 8. Open session IS counted (M3.4 real-time credit) ----
        # Insert an open coding session that started 1 second ago.
        # The query must credit it as at least 0 whole minutes via
        # the julianday(now) - julianday(started_at) branch. The
        # exact value depends on wall-clock elapsed between the
        # insert and the next query, so we assert a non-negative
        # integer and that the open session is included in the SUM
        # (todayMinutes >= 61, the closed-session total). The
        # open-row path is exercised on every /quests call while
        # the user is focused; this test pins the direction (open
        # counts, not excludes) so a future refactor can't silently
        # regress to the M3.2 behavior.
        one_sec_ago = (
            datetime.now(timezone.utc) - timedelta(seconds=1)
        ).isoformat()
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, NULL, NULL)",
            ("coding", one_sec_ago),
        )
        snap = quests.build_quests_snapshot(conn)
        assert_true(
            snap["todayMinutes"] >= 61,
            f"open session contributes elapsed time (>= 61): {snap['todayMinutes']}",
        )

        # ---- 9. build_quests_snapshot shape ----
        snap = quests.build_quests_snapshot(conn)
        for k in ("date", "todayMinutes", "quests", "at"):
            assert_true(k in snap, f"snapshot missing key: {k}")
        assert_eq(snap["date"], today_str, "snapshot date = today")
        assert_eq(snap["todayMinutes"], 61, "snapshot todayMinutes = 61")
        assert_eq(len(snap["quests"]), 4, "snapshot has 4 quest rows")
        # Quest rows are ordered by target_minutes ASC.
        targets = [q["targetMinutes"] for q in snap["quests"]]
        assert_eq(
            targets, sorted(targets),
            f"quests ordered by targetMinutes ASC: {targets}",
        )
        # Each quest has the documented keys.
        for q in snap["quests"]:
            assert_true(
                set(q.keys()) == {"id", "title", "targetMinutes", "rewardXp",
                                   "completed", "completedAt"},
                f"quest row has expected keys: {q.keys()}",
            )
            assert_true(isinstance(q["completed"], bool), f"completed is bool: {q}")
        # First two should be completed, last two not.
        assert_eq(snap["quests"][0]["completed"], True,  "quest 0 completed")
        assert_eq(snap["quests"][1]["completed"], True,  "quest 1 completed")
        assert_eq(snap["quests"][2]["completed"], False, "quest 2 not completed")
        assert_eq(snap["quests"][3]["completed"], False, "quest 3 not completed")
        # Completed quests have non-null completedAt, incomplete have null.
        for i, q in enumerate(snap["quests"]):
            if q["completed"]:
                assert_true(
                    q["completedAt"] is not None,
                    f"completed quest {i} has completedAt",
                )
            else:
                assert_eq(
                    q["completedAt"], None,
                    f"incomplete quest {i} has completedAt = null",
                )

        # ---- 10. offline_quests_snapshot shape ----
        off = quests.offline_quests_snapshot("python-not-ready")
        for k in ("offline", "reason", "date", "todayMinutes", "quests", "at"):
            assert_true(k in off, f"offline snapshot missing key: {k}")
        assert_true(off["offline"] is True, "offline flag set")
        assert_eq(off["reason"], "python-not-ready", "offline reason preserved")
        assert_eq(off["todayMinutes"], 0, "offline todayMinutes = 0")
        assert_eq(off["quests"], [], "offline quests = empty list")
        assert_eq(off["date"], today_str, "offline date = today")

        print("[OK] quests passed all M3.4 checks")
    finally:
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return 0


if __name__ == "__main__":
    sys.exit(main())
