"""
xp.py — Hunter System XP engine (M3.2).

XP is derived from the `sessions` table that M3.1 wrote. We don't keep
a separate XP column or counter — every /progress request recomputes
XP from the source-of-truth data.

Why recompute vs maintain a running total:
  - SQLite aggregate (SUM of duration_seconds) is sub-millisecond for
    the row counts we expect (~100k rows = a few years of heavy use).
  - No invalidation logic needed. What if a session is edited, deleted,
    or imported from a backup? Recompute just works.
  - One source of truth (the sessions table). The rank-up trigger in
    M3.3 derives from the recomputed XP — no two paths to keep in sync.

XP rate:
  - XP_PER_FOCUSED_MINUTE = 10 (per v3 plan D3).
  - Tunable. To rebalance the game, change this constant. The rank
    table in ranks.py uses raw XP thresholds, so changing the rate
    effectively shifts where each rank falls on the "days to reach"
    spectrum. test_xp_ranks.py pins the expected values so a change
    here is loud, not silent.
"""

from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional

from sessions import SessionTracker  # M3.6: used by reset_xp below
from ranks import (
    RANKS,
    rank_for_xp,
    rank_index,
    rank_name,
    xp_in_current_rank,
    xp_to_next_rank,
    xp_for_current_rank,
    all_ranks,
)


# 10 XP per focused minute = 600 XP per hour = a noticeable reward for
# real focus blocks. Tunable from here.
XP_PER_FOCUSED_MINUTE = 10


log = logging.getLogger("hunter.xp")


# "Focused" = kind='coding'. We count both closed sessions (via their
# stored `duration_seconds`) and the currently-open session (via
# `julianday('now') - julianday(started_at)` in seconds). The latter
# is what makes the XP / rank badge advance in real time as the user
# focuses, rather than freezing until they switch apps.
#
# M3.2 originally excluded open sessions because XP was only ever
# queried lazily (on /progress, which itself was only polled every
# 5s). M3.4's quest HUD made "real-time focus credit" a user-visible
# requirement; the same logic now lives in both compute_xp and
# compute_total_focused_minutes via the shared _coding_seconds_sum
# helper below. The CASE inside the SUM keeps the open-session path
# consistent with the closed-session path — same `kind = 'coding'`
# filter, same integer-second math.
#
# M3.4: XP is now `coding_xp + quest_bonus`. The quest bonus is the
# sum of reward_xp for every quest row with completed=1. We compute
# it in a separate query rather than a JOIN because (a) the quest
# table is small and a JOIN would scan it twice, and (b) keeping the
# two sources separate makes the SQL self-documenting — a future
# reader can see "coding minutes" and "quest rewards" as two
# distinct lines on the XP scoreboard. The cost is one extra
# round-trip per /progress call (~1ms on warm cache).
def _coding_seconds_sum(conn: sqlite3.Connection) -> int:
    """Total focused-seconds, including the in-progress session.

    One source of truth for "how many seconds has the user focused
    in coding kind, including the current block". Both `compute_xp`
    and `compute_total_focused_minutes` route through this so the
    open-session rule lives in exactly one place. A future
    "split distracted time into its own kind" change would touch
    this function and nothing else.

    For the closed-session case the SUM reads `duration_seconds`
    directly. For the open-session case (`ended_at IS NULL`) it
    computes `(now - started_at)` in whole seconds via
    `julianday(...)*86400`. The two paths are mutually exclusive in
    the COALESCE so a session is never double-counted.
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
        "), 0) AS total_seconds "
        "FROM sessions "
        "WHERE kind = 'coding' "
        "  AND (duration_seconds IS NOT NULL OR ended_at IS NULL)"
    ).fetchone()
    return int(row["total_seconds"] or 0)


def compute_xp(conn: sqlite3.Connection) -> int:
    """Return lifetime XP = coding XP + completed quest rewards + xp_events.

    Each focused minute (closed or in-progress) contributes
    XP_PER_FOCUSED_MINUTE. Each completed quest contributes its
    reward_xp. Each xp_events row contributes its amount. Seconds
    are summed then divided by 60 to keep the math integer.

    v4 added the xp_events leg for user-declared focus timers
    (flat +25 per completed block). The pattern is identical to
    the v3.4 quest-bonus leg — separate query, separate SUM,
    clearer than a JOIN. ~1ms per call.
    """
    coding_xp = (_coding_seconds_sum(conn) // 60) * XP_PER_FOCUSED_MINUTE

    bonus_row = conn.execute(
        "SELECT COALESCE(SUM(reward_xp), 0) AS total_xp "
        "FROM daily_quests "
        "WHERE completed = 1"
    ).fetchone()
    quest_bonus = int(bonus_row["total_xp"] or 0)

    events_row = conn.execute(
        "SELECT COALESCE(SUM(amount), 0) AS total_xp "
        "FROM xp_events"
    ).fetchone()
    events_bonus = int(events_row["total_xp"] or 0)

    return coding_xp + quest_bonus + events_bonus


def compute_total_focused_minutes(conn: sqlite3.Connection) -> int:
    """Total lifetime focused minutes (rounded down to whole minutes).

    Mirrors compute_xp but without the XP_PER_FOCUSED_MINUTE multiplier.
    Used by /progress.totalFocusedMinutes so the HUD can show "you've
    focused for X minutes total" without re-deriving from XP.
    """
    return _coding_seconds_sum(conn) // 60


# --- destructive inverse (M3.6) --------------------------------------------
#
# The Reset XP feature in the settings popover (M3.6) needs a way to wipe
# every XP-bearing row in one shot. We expose a single helper here so
# the python route is one line and the operation is independently
# testable from test_reset_xp.py. Paired with compute_xp in the import
# list — the inverse is discoverable.
#
# We don't reset the main-process RankTracker / QuestTracker here; that
# is the responsibility of the IPC handler in src/main/ipc.js, which
# calls tracker.reset() only after a successful 200 response. This
# separation means a python-side wipe failure (e.g. DB locked) doesn't
# also blow away the in-process trackers — they keep their pre-wipe
# state and the user's UI degrades to "stale rank badge for 5s" rather
# than "ranker crash on the next poll."
def reset_xp(conn: sqlite3.Connection, tracker: "SessionTracker") -> None:
    """Wipe all XP-bearing data. Inverse of compute_xp.

    Order matters:
      1. tracker.flush() — close any open session so we don't
         try to UPDATE a row we're about to DELETE. flush() sets
         ended_at=now() and computes duration_seconds.
      2. tracker.reset() — clear FSM state. Without this, the
         post-reset focus block is a no-op in record() because
         `kind == self._last_kind` (sessions.py:163) returns
         early and _open() never fires.
      3. DELETE FROM sessions — all rows, including the one we
         just flushed. flush() closed it; we delete it now.
      4. DELETE FROM daily_quests — ALL rows including
         yesterday's incomplete quests. The next /quests call
         re-inserts today's 4 starter rows via
         ensure_today_quests (idempotent INSERT OR IGNORE).

    No transaction wrapper: SQLite's autocommit mode
    (isolation_level=None, db.py:131-132) commits each statement
    independently. A crash between steps 3 and 4 would leave an
    empty sessions + full daily_quests — user sees zero rank but
    stale quest data. Acceptable: power loss mid-reset is a
    once-in-a-lifetime event, and the next /quests call rebuilds
    the quest table from scratch. If this ever becomes a real
    concern, wrap in `with conn:`.

    v4: also wipe xp_events (timer-completion grants). compute_xp
    folds all three sources, so wiping only two would leave a
    phantom +25 XP bank from a 5-timer day. The order is
    unimportant — they're independent tables — but we list
    sessions first for narrative consistency with the v3.6
    ordering.
    """
    assert isinstance(tracker, SessionTracker), "tracker must be a SessionTracker"
    tracker.flush()
    tracker.reset()
    conn.execute("DELETE FROM sessions")
    conn.execute("DELETE FROM daily_quests")
    conn.execute("DELETE FROM xp_events")
    log.info("reset_xp: wiped sessions + daily_quests + xp_events tables")


@dataclass
class ProgressSnapshot:
    """The /progress response shape. One row in main.py composes this."""
    xp: int
    rank: str
    rankIndex: int
    xpInRank: int
    xpForRank: int
    xpToNext: int
    totalFocusedMinutes: int
    ranks: list[dict]
    at: str

    def to_json(self) -> dict:
        return {
            "xp": self.xp,
            "rank": self.rank,
            "rankIndex": self.rankIndex,
            "xpInRank": self.xpInRank,
            "xpForRank": self.xpForRank,
            "xpToNext": self.xpToNext,
            "totalFocusedMinutes": self.totalFocusedMinutes,
            "ranks": self.ranks,
            "at": self.at,
        }


def build_progress(conn: sqlite3.Connection) -> ProgressSnapshot:
    """One-shot: query XP + minutes, compute rank fields, stamp `at`.

    Called on every /progress request. Cheap (two SUM queries + a
    couple of list scans over a 6-entry table).
    """
    xp = compute_xp(conn)
    minutes = compute_total_focused_minutes(conn)
    return ProgressSnapshot(
        xp=xp,
        rank=rank_name(xp),
        rankIndex=rank_index(xp),
        xpInRank=xp_in_current_rank(xp),
        xpForRank=xp_for_current_rank(xp),
        xpToNext=xp_to_next_rank(xp),
        totalFocusedMinutes=minutes,
        ranks=all_ranks(),
        at=datetime.now(timezone.utc).isoformat(),
    )


def offline_progress(reason: str) -> dict:
    """Synthetic /progress payload when python is unreachable.

    Mirrors ProgressSnapshot.to_json() with zero-valued fields plus an
    `offline` flag. The renderer can branch on `offline` the same way
    it does for /state.
    """
    return {
        "offline": True,
        "reason": reason,
        "xp": 0,
        "rank": "E",
        "rankIndex": 0,
        "xpInRank": 0,
        "xpForRank": 0,
        "xpToNext": 0,
        "totalFocusedMinutes": 0,
        "ranks": all_ranks(),
        "at": datetime.now(timezone.utc).isoformat(),
    }


def detect_rank_change(
    old_index: Optional[int],
    new_index: int,
    xp: int,
) -> Optional[dict]:
    """Return a rank-up event dict when `new_index` is strictly greater than
    `old_index`. Otherwise return None.

    `old_index` is None on the very first observation (we haven't seen
    the user before), in which case we treat the call as a "seed" and
    return None — the renderer must not celebrate a fresh app launch
    even if the user is already at rank C.

    Downgrades (`new_index < old_index`, e.g. after restoring the DB
    from an older backup) are also silent — no rank-down event. We
    still update the caller via the return value being None.

    Multi-rank jumps (e.g. old=1, new=3) collapse into ONE event showing
    the new rank. This matches Solo-Leveling's "you leveled up" UX — a
    single dramatic moment, not a cascade.

    `xp` is included in the event so the renderer can render "Rank D
    reached — 500 XP!" without a second IPC round-trip.

    Pure function — no I/O. The Electron main process calls an
    equivalent in src/main/ipc.js and ranks-mirror.js; this function
    pins the BEHAVIOR for both sides. test_rankup.py asserts the
    contract.

    @param old_index  previous rankIndex (0..5) or None if never observed
    @param new_index  current rankIndex from /progress (0..5)
    @param xp         current XP (informational, included in event payload)
    @returns          event dict {from, to, xp} or None
    """
    if old_index is None:
        # First observation — seed, do not celebrate.
        return None
    if not isinstance(new_index, int) or new_index <= old_index:
        # Same rank or downgrade — no event.
        return None
    # Resolve names. RANKS is ordered, so we can index directly. We
    # defensively clamp in case new_index is somehow out of range
    # (shouldn't happen — rank_index() in ranks.py already clamps).
    if 0 <= old_index < len(RANKS) and 0 <= new_index < len(RANKS):
        from_def = RANKS[old_index]
        to_def = RANKS[new_index]
        return {
            "from": {"name": from_def.name, "index": old_index},
            "to":   {"name": to_def.name,   "index": new_index},
            "xp":   xp,
        }
    return None