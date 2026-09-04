"""
quests.py — Hunter System daily quests (M3.4).

Daily quests are short, time-based goals ("Focus 1 hour today", "Focus 4
hours today") that grant a flat XP bonus on completion. They are the
first end-user-visible v3 gameplay loop — every later layer (the HUD
rank badge in M3.5, achievements in v4) builds on this table.

Why time-based only (vs app-based, streak-based, etc.):
  - The source-of-truth data already exists. Today's focused minutes
    is a one-line SQL query against the `sessions` table that M3.1
    wrote. No new event sources, no new monitoring plumbing.
  - It maps cleanly to "showed up and worked" — the most universal
    solo-leveling-style reward. App-based quests need a new event
    type and would be a separate milestone.
  - The user can see their progress in real time on the HUD without
    needing any "I just opened VS Code" signal we don't already have.

Why a flat XP bonus (vs a multiplier, vs a temporary buff):
  - Multiplier adds a "is the buff active right now?" flag that the
    XP engine would have to consult on every /progress call. The
    whole point of M3.2's recompute-XP-from-sessions model is that
    XP is a pure function of the DB state. A flat bonus fits that
    model — `compute_xp` adds `SUM(reward_xp WHERE completed=1)` to
    the base. No flag, no time window, no extra state.

Schema (see python/db.py:_MIGRATION_V1_TO_V2):
    daily_quests
        id              autoincrement
        date            'YYYY-MM-DD' (user's local date — NOT UTC)
        title           'Focus 1 hour', etc.
        target_minutes  threshold for completion
        reward_xp       flat bonus on completion
        completed       0 / 1 boolean
        completed_at    ISO 8601 UTC, NULL while open

The (date, title) UNIQUE index makes ensure_today_quests() safe to
call repeatedly. We use `INSERT OR IGNORE` so two concurrent Flask
threads can't both insert the same quest row (Flask's threaded mode
means /quests CAN run on two threads simultaneously).

Timezone: "today" is `date.today()` on the python backend, which
uses the system timezone automatically. SQLite's `date(...,
'localtime')` does the conversion when we query for sessions
belonging to today. A session that starts at 23:30 local and ends
at 00:30 local is attributed to the date of its `started_at` (in
local) — the late-night block counts toward the previous day's
quest pool. Documented limitation, acceptable for M3.4; a future
"split at midnight" milestone could credit each day proportionally.
"""

from __future__ import annotations

import logging
import sqlite3
from datetime import date, datetime, timezone
from typing import Optional

log = logging.getLogger("hunter.quests")


# --- starter quest templates -----------------------------------------------
#
# Deterministic — the same 4 rows are inserted for every new local day.
# Stored as a constant list (not loaded from a config file) so a fresh
# user always sees the same starting lineup. M3.4+ could load this from
# a JSON file in python/quests/ if the user wants to tune the lineup
# without editing code.
#
# Reward XP is sub-linear in target minutes. Reasoning:
#   - "Focus 15 min" (25 XP) is ~17% bonus on the 150 XP you'd earn
#     from those 15 minutes at 10 XP/min. Visible reward, real incentive.
#   - "Focus 4 hours" (500 XP) is ~2% bonus on the 2400 XP you'd earn
#     from those 4 hours. Small enough that the XP system isn't
#     dominated by quest rewards, big enough to feel meaningful.
#   - This keeps the long-tail grind honest: a 4h day is still
#     mostly about the 4h of focus, not about clicking 4h of quest
#     rewards. The XP curve in ranks.py stays a meaningful target.
STARTER_QUESTS: list[dict] = [
    {"title": "Focus 15 minutes", "target_minutes":  15, "reward_xp":  25},
    {"title": "Focus 1 hour",     "target_minutes":  60, "reward_xp": 100},
    {"title": "Focus 2 hours",    "target_minutes": 120, "reward_xp": 250},
    {"title": "Focus 4 hours",    "target_minutes": 240, "reward_xp": 500},
]


# --- helpers ---------------------------------------------------------------

def _today_local() -> str:
    """Return today's date in the user's local timezone as 'YYYY-MM-DD'.

    date.today() uses the system timezone, which on macOS is whatever
    the user has set in System Settings -> General -> Date & Time.
    Wrapped in a one-line helper so tests can monkey-patch it (see
    test_quests.py for the "yesterday" / "tomorrow" cases).
    """
    return date.today().isoformat()


def _now_utc_iso() -> str:
    """Return current UTC time as ISO 8601. Used for completed_at.

    Matches the format sessions.py uses for started_at / ended_at.
    """
    return datetime.now(timezone.utc).isoformat()


def _compute_today_minutes(conn: sqlite3.Connection) -> int:
    """Sum of today's coding-session minutes, rounded down to whole minutes.

    Counts both closed sessions (via their stored `duration_seconds`)
    and the currently-open session (via `julianday('now') -
    julianday(started_at)` in seconds). The latter is what makes the
    HUD's quest counter advance in real time as the user focuses,
    rather than freezing until they switch apps.

    M3.2's original design excluded open sessions from the SUM because
    it was used only for lifetime XP, where waiting one polling
    interval for the close was acceptable. M3.4 introduced the quest
    HUD, which needs minute-by-minute feedback; a session that opens
    at 09:00 and is still open at 09:05 must count as 5 minutes, not 0.

    The CASE inside the SUM credits an open session only when its
    `started_at` is today (local). A session that was opened yesterday
    and is somehow still open tomorrow morning is attributed to
    yesterday — same attribution rule the closed-session path uses,
    just with "the session's start date" as the canonical key.

    Returns 0 when there are no qualifying sessions. The query uses
    the `idx_sessions_started_at` and `idx_sessions_kind` indexes
    established in M3.1; the additional open-row branch reads the
    same rows.
    """
    row = conn.execute(
        "SELECT COALESCE(SUM("
        "  COALESCE("
        "    duration_seconds,"
        "    CASE"
        "      WHEN ended_at IS NULL"
        "      THEN MAX(0, CAST((julianday('now') - julianday(started_at)) * 86400 AS INTEGER))"
        "      ELSE NULL"
        "    END"
        "  )"
        "), 0) AS s "
        "FROM sessions "
        "WHERE kind = 'coding' "
        "  AND date(started_at, 'localtime') = date('now', 'localtime')"
    ).fetchone()
    total_seconds = int(row["s"] or 0)
    return total_seconds // 60


# --- public API ------------------------------------------------------------

def ensure_today_quests(conn: sqlite3.Connection) -> None:
    """Insert today's starter quest rows if they don't already exist.

    Idempotent: calling this N times for the same day inserts 4 rows
    on the first call, then 0 rows on every subsequent call. The
    UNIQUE(date, title) index + `INSERT OR IGNORE` make this safe to
    call from multiple Flask threads concurrently.

    Called from the /quests route on every request, not from a
    background timer. This keeps the timing simple (no missed-midnight
    race, no extra setInterval) and the cost is negligible — the
    INSERT OR IGNORE on an already-populated day is a single index
    probe that returns in microseconds.

    Yesterday's incomplete quests stay in the DB but contribute 0
    XP (their `completed` column is still 0). They take up 4 rows
    per missed day. At 365 days/year that's 1460 rows — trivial for
    SQLite and well within the lifetime of the app. A future
    "vacuum old quests" milestone could prune them.
    """
    today = _today_local()
    # executemany + INSERT OR IGNORE is the idiomatic SQLite way to
    # bulk-upsert. A row that violates the UNIQUE(date, title) index
    # is silently skipped; the rest are inserted. One round-trip
    # instead of 4.
    conn.executemany(
        "INSERT OR IGNORE INTO daily_quests "
        "(date, title, target_minutes, reward_xp, completed, completed_at) "
        "VALUES (?, ?, ?, ?, 0, NULL)",
        [
            (today, q["title"], q["target_minutes"], q["reward_xp"])
            for q in STARTER_QUESTS
        ],
    )
    log.debug("ensured today's quests for %s", today)


def recompute_completions(conn: sqlite3.Connection) -> int:
    """Mark today's quests complete when today's minutes cross their target.

    Returns the number of rows that transitioned from incomplete to
    complete on this call. 0 on a no-op call (e.g. user hasn't
    focused since the last /quests request).

    Idempotent: the `WHERE completed = 0` filter prevents
    double-credit. Calling this twice in a row returns 0 the second
    time, and `completed_at` is set exactly once per quest.

    A separate UPDATE per quest would be wasteful (4 round-trips for
    a typical day); we do a single UPDATE that catches all newly-
    completed quests at once.
    """
    today = _today_local()
    today_minutes = _compute_today_minutes(conn)
    now_iso = _now_utc_iso()

    # `?` placeholders are bound in the order (today, today_minutes,
    # today, today_minutes) — first pair is the WHERE filter, second
    # pair is the SET value (we use today_minutes as the right side
    # of >=, no second value needed for SET).
    # We pass today_minutes twice to keep the parameter ordering
    # predictable. The completed_at value is bound separately as
    # the third parameter.
    cur = conn.execute(
        "UPDATE daily_quests "
        "SET completed = 1, completed_at = ? "
        "WHERE date = ? "
        "  AND completed = 0 "
        "  AND ? >= target_minutes",
        (now_iso, today, today_minutes),
    )
    flipped = cur.rowcount
    if flipped > 0:
        log.info("marked %d quest(s) complete for %s (today_minutes=%d)",
                 flipped, today, today_minutes)
    return flipped


def build_quests_snapshot(conn: sqlite3.Connection) -> dict:
    """Return the JSON-serializable /quests response.

    Shape (see IPC contract in src/main/ipc.js):
        {
            "date": "2026-09-02",
            "todayMinutes": 87,
            "quests": [
                {"id": 1, "title": ..., "targetMinutes": ..., "rewardXp": ...,
                 "completed": true, "completedAt": "..."},
                ...
            ],
            "at": "2026-09-02T15:45:12.345+00:00"
        }

    Ordering: by target_minutes ASC. Renders the easy quests first,
    so the HUD looks like a "you're 5 minutes from your next
    reward" ladder rather than a random list.
    """
    today = _today_local()
    today_minutes = _compute_today_minutes(conn)

    rows = conn.execute(
        "SELECT id, title, target_minutes, reward_xp, completed, completed_at "
        "FROM daily_quests "
        "WHERE date = ? "
        "ORDER BY target_minutes ASC, id ASC",
        (today,),
    ).fetchall()

    quests = []
    for r in rows:
        quests.append({
            "id": r["id"],
            "title": r["title"],
            "targetMinutes": int(r["target_minutes"]),
            "rewardXp": int(r["reward_xp"]),
            "completed": bool(r["completed"]),
            "completedAt": r["completed_at"],  # already ISO 8601 or None
        })

    return {
        "date": today,
        "todayMinutes": today_minutes,
        "quests": quests,
        "at": _now_utc_iso(),
    }


def offline_quests_snapshot(reason: str) -> dict:
    """Synthetic /quests payload when python is unreachable.

    Mirrors the online shape with `offline: true` plus zero-valued
    fields, so the renderer's main process can branch on `offline`
    the same way it does for /state and /progress. The shape stays
    JSON-serializable; `quests` is an empty list (the renderer
    would otherwise have to filter it out).
    """
    return {
        "offline": True,
        "reason": reason,
        "date": _today_local(),
        "todayMinutes": 0,
        "quests": [],
        "at": _now_utc_iso(),
    }
