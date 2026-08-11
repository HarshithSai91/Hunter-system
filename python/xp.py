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

import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional

from ranks import (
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


# "Focused" = kind='coding' AND has a closed duration_seconds. We
# exclude open sessions (ended_at IS NULL) because we don't yet know
# their final duration. The current open session's contribution will
# appear in XP on its close + next /progress poll.
def compute_xp(conn: sqlite3.Connection) -> int:
    """Return lifetime XP across all closed coding sessions.

    Each minute of coding contributes XP_PER_FOCUSED_MINUTE. Seconds
    are summed then divided by 60 to keep the math integer.
    """
    row = conn.execute(
        "SELECT COALESCE(SUM(duration_seconds), 0) AS total_seconds "
        "FROM sessions "
        "WHERE kind = 'coding' AND duration_seconds IS NOT NULL"
    ).fetchone()
    total_seconds = int(row["total_seconds"] or 0)
    return (total_seconds // 60) * XP_PER_FOCUSED_MINUTE


def compute_total_focused_minutes(conn: sqlite3.Connection) -> int:
    """Total lifetime focused minutes (rounded down to whole minutes).

    Mirrors compute_xp but without the XP_PER_FOCUSED_MINUTE multiplier.
    Used by /progress.totalFocusedMinutes so the HUD can show "you've
    focused for X minutes total" without re-deriving from XP.
    """
    row = conn.execute(
        "SELECT COALESCE(SUM(duration_seconds), 0) AS total_seconds "
        "FROM sessions "
        "WHERE kind = 'coding' AND duration_seconds IS NOT NULL"
    ).fetchone()
    total_seconds = int(row["total_seconds"] or 0)
    return total_seconds // 60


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