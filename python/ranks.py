"""
ranks.py — Hunter System rank curve (M3.2).

The "rank" is a derived view over lifetime XP. There are six tiers (E
through S), each requiring a multiple of the previous tier's threshold.
The curve is exponential so early ranks come fast (E→D in ~3 days of
realistic focused work) and later ranks are a meaningful grind (S is
months away even for heavy users).

Why a flat constant list, not a formula:
  - Easier to read for a 3rd-year CSE student (per cherukuri-creative-process
    memory — show concrete numbers, not abstract curves).
  - Tunable in one place. To rebalance the game, edit this list.
  - Cheap to scan linearly — six entries, irrelevant vs the cost of
    computing XP from sessions.

Curve rationale (XP_PER_FOCUSED_MINUTE = 10, ~4h focused/day):
  - E→D (500 XP = 50 minutes focused): "you've used the app once" — fast win
  - D→C (2,000 = 200 minutes focused = ~3 days): first tangible milestone
  - C→B (8,000 = 800 min = ~12 days): visible effort
  - B→A (25,000 = 2,500 min = ~50 days): consistent user territory
  - A→S (80,000 = 8,000 min = ~155 days): serious commitment
  - S ceiling: endgame. Past S there's no rank-up; v4+ might add tiers.

These numbers are NOT load-bearing — they're a starting point. The
test_xp_ranks.py suite pins the exact values so changing them is an
explicit decision, not an accident.
"""

from __future__ import annotations

from typing import NamedTuple


class RankDef(NamedTuple):
    """One row of the rank table."""
    name: str          # 'E' through 'S'
    threshold: int     # XP required to ENTER this rank
    index: int         # 0..5, position in the table


# The rank table. ORDER MATTERS — index 0 is the lowest rank (E).
# Adding a rank in the middle? Insert and renumber, don't append.
RANKS: tuple[RankDef, ...] = (
    RankDef(name="E", threshold=0,     index=0),
    RankDef(name="D", threshold=500,   index=1),
    RankDef(name="C", threshold=2_000, index=2),
    RankDef(name="B", threshold=8_000, index=3),
    RankDef(name="A", threshold=25_000, index=4),
    RankDef(name="S", threshold=80_000, index=5),
)


# --- pure functions ---------------------------------------------------------

def rank_for_xp(xp: int) -> RankDef:
    """Return the highest rank whose threshold is <= xp.

    xp < 0 is treated as 0 (defensive — session SUM could in theory
    return negative if a row has a malformed duration_seconds, though
    sessions.py clamps duration >= 0). At xp == 0 the answer is E.

    Linear scan over six entries. If we ever ship 60 ranks this becomes
    bisect.bisect_right, but that's not v3.
    """
    if xp < 0:
        xp = 0
    current = RANKS[0]
    for r in RANKS:
        if r.threshold <= xp:
            current = r
        else:
            break
    return current


def rank_index(xp: int) -> int:
    """0..5 position of the rank for xp."""
    return rank_for_xp(xp).index


def rank_name(xp: int) -> str:
    """Convenience: just the letter."""
    return rank_for_xp(xp).name


def xp_to_next_rank(xp: int) -> int:
    """XP still needed to reach the next rank. 0 if already at S.

    Returns 0 at S so the renderer can use this directly as
    "progress remaining" without special-casing the max rank.
    """
    current = rank_for_xp(xp)
    next_index = current.index + 1
    if next_index >= len(RANKS):
        return 0
    return RANKS[next_index].threshold - xp


def xp_in_current_rank(xp: int) -> int:
    """XP earned WITHIN the current rank — 0..(next.threshold - current.threshold).

    Useful for "X / Y" progress bars in the HUD (M3.5).
    """
    current = rank_for_xp(xp)
    return max(0, xp - current.threshold)


def xp_for_current_rank(xp: int) -> int:
    """Total XP required to clear the current rank (i.e. xp needed AT THE START
    of the current rank to reach the next).

    If at S, returns 0.
    """
    current = rank_for_xp(xp)
    next_index = current.index + 1
    if next_index >= len(RANKS):
        return 0
    return RANKS[next_index].threshold - current.threshold


def all_ranks() -> list[dict]:
    """Return the rank table as JSON-serializable dicts.

    Used by /progress to expose the full curve to the renderer so the
    HUD can render rank names without hardcoding them in JS.
    """
    return [
        {"name": r.name, "index": r.index, "threshold": r.threshold}
        for r in RANKS
    ]