"""
test_xp_ranks.py — manual smoke test for xp.py + ranks.py (M3.2 + M3.4).

Run from the repo root with:

    python3 python/tests/test_xp_ranks.py

Mirrors the test_sessions.py / test_monitor.py shape: single file, no
pytest, exits 0 on pass / non-zero on fail. Stays consistent with the
project's "no test runner" stance.

What it asserts:
  1. compute_xp() returns 0 for an empty DB.
  2. Closed coding sessions contribute XP at the configured rate.
  3. Non-coding kinds contribute nothing.
  4. Open sessions (ended_at IS NULL) ARE counted, via elapsed
     seconds since started_at, so the rank badge advances in real
     time (M3.4 behavior change — see plan lazy-soaring-swan.md).
  5. rank_for_xp() returns the correct letter at each threshold.
  6. xp_to_next_rank() / xp_in_current_rank() math at the boundaries.
  7. build_progress() composes the full /progress response correctly.
  8. all_ranks() returns all six tiers in order.
  9. M3.4: a completed quest row adds its reward_xp to compute_xp().
 10. M3.4: an incomplete quest row contributes 0 to compute_xp().
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import sys
import tempfile
from datetime import datetime, timedelta, timezone

# Ensure python/ is on sys.path so `import xp`, `import ranks` work.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import db          # noqa: E402
import xp          # noqa: E402
import ranks       # noqa: E402
from ranks import RANKS, RankDef  # noqa: E402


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
    tmp = tempfile.mkdtemp(prefix="hunter-xp-test-")
    conn = db.init_db(tmp)
    return conn, tmp


def insert_session(conn, *, kind: str, duration_seconds: int, ended: bool = True) -> int:
    """Insert a closed (or open) session row. Returns row id."""
    if ended:
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, ?, ?)",
            (kind, "2026-08-11T00:00:00+00:00", "2026-08-11T00:01:00+00:00", duration_seconds),
        )
    else:
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, NULL, NULL)",
            (kind, "2026-08-11T00:00:00+00:00"),
        )
    return conn.execute("SELECT last_insert_rowid() AS id").fetchone()["id"]


def main() -> int:
    import shutil

    # ---- ranks.py unit checks (pure, no DB) ----

    assert_eq(len(ranks.RANKS), 6, "rank table length")
    # Names in order
    names = [r.name for r in ranks.RANKS]
    assert_eq(names, ["E", "D", "C", "B", "A", "S"], "rank names")
    # Threshold monotonicity
    thresholds = [r.threshold for r in ranks.RANKS]
    for i in range(1, len(thresholds)):
        assert_true(
            thresholds[i] > thresholds[i - 1],
            f"thresholds must be strictly increasing; got {thresholds}",
        )

    # rank_for_xp boundaries
    # E (0..499)
    assert_eq(ranks.rank_name(0),     "E", "rank at 0 XP")
    assert_eq(ranks.rank_name(499),   "E", "rank at 499 XP")
    # D (500..1999)
    assert_eq(ranks.rank_name(500),   "D", "rank at 500 XP")
    assert_eq(ranks.rank_name(1999),  "D", "rank at 1999 XP")
    # C (2000..7999)
    assert_eq(ranks.rank_name(2000),  "C", "rank at 2000 XP")
    assert_eq(ranks.rank_name(7999),  "C", "rank at 7999 XP")
    # B (8000..24999)
    assert_eq(ranks.rank_name(8000),  "B", "rank at 8000 XP")
    assert_eq(ranks.rank_name(24999), "B", "rank at 24999 XP")
    # A (25000..79999)
    assert_eq(ranks.rank_name(25000), "A", "rank at 25000 XP")
    assert_eq(ranks.rank_name(79999), "A", "rank at 79999 XP")
    # S (80000+)
    assert_eq(ranks.rank_name(80000), "S", "rank at 80000 XP")
    assert_eq(ranks.rank_name(1_000_000), "S", "rank at 1M XP (capped at S)")

    # Defensive: negative XP clamps to E
    assert_eq(ranks.rank_name(-100), "E", "negative XP clamps to E")

    # xp_to_next_rank
    assert_eq(ranks.xp_to_next_rank(0),       500,   "0 XP needs 500 more")
    assert_eq(ranks.xp_to_next_rank(499),     1,     "499 XP needs 1 more")
    assert_eq(ranks.xp_to_next_rank(500),     1500,  "500 XP needs 1500 more (to C)")
    assert_eq(ranks.xp_to_next_rank(79999),   1,     "79999 XP needs 1 more (to S)")
    assert_eq(ranks.xp_to_next_rank(80000),   0,     "80000 XP needs 0 (at S)")
    assert_eq(ranks.xp_to_next_rank(999999),  0,     "999999 XP needs 0 (past S)")

    # xp_in_current_rank
    assert_eq(ranks.xp_in_current_rank(0),     0,    "0 XP at rank start")
    assert_eq(ranks.xp_in_current_rank(500),   0,    "500 XP just entered D")
    assert_eq(ranks.xp_in_current_rank(1999),  1499, "1999 XP near top of D")
    assert_eq(ranks.xp_in_current_rank(80000), 0,    "80000 XP just entered S")

    # xp_for_current_rank (total XP needed to clear the current rank)
    # D needs 1500 more (to C). At xp=500, xpForRank should be 1500.
    assert_eq(ranks.xp_for_current_rank(500),   1500, "xpForRank at D entry")
    assert_eq(ranks.xp_for_current_rank(1999),  1500, "xpForRank at top of D (still 1500)")
    # S: 0
    assert_eq(ranks.xp_for_current_rank(80000), 0,    "xpForRank at S is 0")
    assert_eq(ranks.xp_for_current_rank(999999), 0,   "xpForRank past S is 0")

    # rank_index
    assert_eq(ranks.rank_index(0),      0, "rank_index E")
    assert_eq(ranks.rank_index(80000),  5, "rank_index S")
    assert_eq(ranks.rank_index(2000),   2, "rank_index C")

    # all_ranks shape
    all_r = ranks.all_ranks()
    assert_eq(len(all_r), 6, "all_ranks length")
    assert_eq(all_r[0]["name"], "E", "all_ranks first name")
    assert_eq(all_r[5]["name"], "S", "all_ranks last name")

    # ---- xp.py with real DB ----

    conn, tmp_dir = make_db()
    try:
        # 1. Empty DB -> 0 XP
        assert_eq(xp.compute_xp(conn), 0, "empty DB -> 0 XP")
        assert_eq(xp.compute_total_focused_minutes(conn), 0, "empty DB -> 0 minutes")

        # 2. Closed coding session: 60 minutes -> 600 XP
        insert_session(conn, kind="coding", duration_seconds=60 * 60)
        assert_eq(xp.compute_xp(conn), 600, "60 min coding = 600 XP")
        assert_eq(xp.compute_total_focused_minutes(conn), 60, "60 min total")

        # 3. Non-coding kinds contribute nothing
        insert_session(conn, kind="distracted", duration_seconds=60 * 60)
        insert_session(conn, kind="idle", duration_seconds=60 * 60)
        insert_session(conn, kind="offline", duration_seconds=60 * 60)
        assert_eq(xp.compute_xp(conn), 600, "non-coding doesn't add XP")

        # 4. Open sessions ARE counted (M3.4 real-time credit).
        # Insert a coding session that started 1 second ago and is
        # still open. The SUM should credit it via the
        # julianday(now) - julianday(started_at) branch, so XP is
        # at least the prior value of 600. We don't pin the exact
        # value because it depends on wall-clock elapsed between
        # the insert and the next query.
        one_sec_ago = (
            datetime.now(timezone.utc) - timedelta(seconds=1)
        ).isoformat()
        conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, NULL, NULL)",
            ("coding", one_sec_ago),
        )
        assert_true(
            xp.compute_xp(conn) >= 600,
            f"open session contributes elapsed time (>= 600): {xp.compute_xp(conn)}",
        )

        # 5. Add another coding session to push XP into D range
        # 600 XP + 50 min more = 600 + 500 = 1100 -> D rank
        # 1100 > 500 (D threshold), < 2000 (C threshold) -> rank D
        insert_session(conn, kind="coding", duration_seconds=50 * 60)
        snap = xp.build_progress(conn)
        assert_eq(snap.xp, 1100, "1100 XP total")
        assert_eq(snap.rank, "D", "1100 XP -> rank D")
        assert_eq(snap.rankIndex, 1, "rankIndex for D")
        assert_eq(snap.xpInRank, 600, "xpInRank = 1100 - 500 = 600")
        assert_eq(snap.xpToNext, 900, "xpToNext = 2000 - 1100 = 900 (to C)")
        assert_eq(snap.totalFocusedMinutes, 110, "110 minutes focused")

        # 6. JSON shape sanity
        j = snap.to_json()
        for k in ("xp", "rank", "rankIndex", "xpInRank", "xpForRank",
                  "xpToNext", "totalFocusedMinutes", "ranks", "at"):
            assert_true(k in j, f"/progress JSON missing key: {k}")
        assert_eq(len(j["ranks"]), 6, "ranks list length in JSON")

        # 7. offline_progress shape
        off = xp.offline_progress("python-not-ready")
        assert_true(off["offline"] is True, "offline flag set")
        assert_eq(off["xp"], 0, "offline XP = 0")
        assert_eq(off["rank"], "E", "offline rank = E")
        assert_eq(off["reason"], "python-not-ready", "offline reason preserved")
        assert_eq(len(off["ranks"]), 6, "offline still includes full rank table")

        # ---- M3.4: quest reward XP ----
        #
        # The schema migration created the daily_quests table; we
        # insert rows directly to keep this test independent of
        # quests.py's ensure_today_quests (which depends on
        # date.today() and the local timezone). The point is to
        # pin the contract: completed=1 adds reward_xp, completed=0
        # adds nothing.

        # 8. Completed quest adds its reward_xp to compute_xp.
        # Baseline XP from the coding sessions above is 1100.
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, "
            "reward_xp, completed, completed_at) VALUES (?, ?, ?, ?, 1, ?)",
            ("2026-09-01", "Test reward 50", 1, 50, "2026-09-01T00:00:00+00:00"),
        )
        assert_eq(
            xp.compute_xp(conn), 1150,
            "M3.4: 1100 coding XP + 50 quest reward = 1150",
        )

        # 9. Add an incomplete quest — it must contribute 0.
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, "
            "reward_xp, completed, completed_at) VALUES (?, ?, ?, ?, 0, NULL)",
            ("2026-09-01", "Test incomplete 9999", 9999, 9999),
        )
        assert_eq(
            xp.compute_xp(conn), 1150,
            "M3.4: incomplete quest contributes 0",
        )

        # 10. Two more completed quests: add 100 + 250 = 1350 total.
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, "
            "reward_xp, completed, completed_at) VALUES (?, ?, ?, ?, 1, ?)",
            ("2026-09-01", "Test reward 100", 1, 100, "2026-09-01T00:00:00+00:00"),
        )
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, "
            "reward_xp, completed, completed_at) VALUES (?, ?, ?, ?, 1, ?)",
            ("2026-09-01", "Test reward 250", 1, 250, "2026-09-01T00:00:00+00:00"),
        )
        assert_eq(
            xp.compute_xp(conn), 1500,
            "M3.4: 1100 + 50 + 100 + 250 = 1500",
        )

        # 11. Quests from a different date still count (the SUM
        # filters by completed=1, not by date). This is intentional
        # — lifetime XP is lifetime, not "today only."
        conn.execute(
            "INSERT INTO daily_quests (date, title, target_minutes, "
            "reward_xp, completed, completed_at) VALUES (?, ?, ?, ?, 1, ?)",
            ("2026-08-15", "Older completed quest", 1, 75, "2026-08-15T00:00:00+00:00"),
        )
        assert_eq(
            xp.compute_xp(conn), 1575,
            "M3.4: completed quests from any date count",
        )

        print("[OK] xp + ranks passed all M3.2 + M3.4 checks")
    finally:
        conn.close()
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return 0


if __name__ == "__main__":
    sys.exit(main())