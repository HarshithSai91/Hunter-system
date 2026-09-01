"""
test_rankup.py — manual smoke test for xp.detect_rank_change (M3.3).

Run from the repo root with:

    python3 python/tests/test_rankup.py

Mirrors the test_sessions.py / test_xp_ranks.py shape: single file, no
pytest, exits 0 on pass / non-zero on fail. Stays consistent with the
project's "no test runner" stance.

What it asserts:
  1. detect_rank_change(None, 0) -> None (initial seed, no event).
  2. detect_rank_change(0, 0)   -> None (no change).
  3. detect_rank_change(0, 1)   -> single event E -> D.
  4. detect_rank_change(1, 3)   -> SINGLE event D -> B (multi-rank jumps
     collapse into one celebration, not a cascade).
  5. detect_rank_change(3, 2)   -> None (silent downgrade; DB restore).
  6. detect_rank_change(5, 5)   -> None (stayed at S).
  7. detect_rank_change(4, 5)   -> single event A -> S (the top rank).
  8. Event payload shape: from/to are {name, index}, xp echoes input.

The Electron main-process detector (src/main/ipc.js + src/main/
ranks-mirror.js) mirrors this exact behavior. If you change behavior
here, update both sides.
"""

from __future__ import annotations

import os
import sys

# Ensure python/ is on sys.path so `import xp` works.
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import xp  # noqa: E402


def fail(msg: str) -> None:
    print(f"[FAIL] {msg}", file=sys.stderr)
    sys.exit(1)


def assert_eq(actual, expected, msg: str) -> None:
    if actual != expected:
        fail(f"{msg}: got {actual!r}, expected {expected!r}")


def assert_true(cond: bool, msg: str) -> None:
    if not cond:
        fail(msg)


def assert_event(event, expected_from, expected_to, expected_xp):
    """Assert a rank-up event has the expected {from, to, xp} shape."""
    if event is None:
        fail(f"expected rank-up event {expected_from}->{expected_to}, got None")
    assert_eq(event["from"]["name"],  expected_from, "from name")
    assert_eq(event["to"]["name"],    expected_to,   "to name")
    assert_eq(event["from"]["index"], expected_from_idx(expected_from), "from index")
    assert_eq(event["to"]["index"],   expected_to_idx(expected_to),     "to index")
    assert_eq(event["xp"], expected_xp, "xp echoed in event")


# Lookup helpers that mirror the python RANKS table (0..5: E D C B A S).
RANK_INDEX = {"E": 0, "D": 1, "C": 2, "B": 3, "A": 4, "S": 5}


def expected_from_idx(name):
    return RANK_INDEX[name]


def expected_to_idx(name):
    return RANK_INDEX[name]


def main() -> int:
    # ---- detect_rank_change: no-event cases ----

    # 1. Initial seed: first observation, never seen the user before.
    assert_eq(xp.detect_rank_change(None, 0, 0), None,
              "first observation at E -> None (no false celebration)")

    assert_eq(xp.detect_rank_change(None, 0, 100_000_000), None,
              "first observation at any rank -> None")

    # 2. No rank change.
    assert_eq(xp.detect_rank_change(0, 0, 100), None, "stayed at E")
    assert_eq(xp.detect_rank_change(2, 2, 5000), None, "stayed at C")
    assert_eq(xp.detect_rank_change(5, 5, 99_999), None, "stayed at S")

    # 3. Silent downgrade (e.g. DB restored from older backup).
    assert_eq(xp.detect_rank_change(3, 2, 5000), None, "B->C downgrade is silent")
    assert_eq(xp.detect_rank_change(5, 0, 0), None, "S->E downgrade is silent")

    # ---- detect_rank_change: event cases ----

    # 4. Single-rank upgrade.
    e = xp.detect_rank_change(0, 1, 500)
    assert_event(e, "E", "D", 500)

    # 5. Multi-rank upgrade (D -> B, jumped over C).
    # Critical assertion: ONE event, not two.
    e = xp.detect_rank_change(1, 3, 8000)
    assert_event(e, "D", "B", 8000)

    # 6. Reaching S from A.
    e = xp.detect_rank_change(4, 5, 80_000)
    assert_event(e, "A", "S", 80_000)

    # 7. The very first rank-up a user could see: E -> D.
    e = xp.detect_rank_change(0, 1, 500)
    assert_true(e is not None, "E -> D must produce an event")
    assert_eq(e["from"]["index"], 0, "from index is 0")
    assert_eq(e["to"]["index"], 1, "to index is 1")

    # ---- defensive: out-of-range indices ----

    # These should not happen in production (rank_index() clamps to 0..5),
    # but the detector should fail closed (return None) rather than crash.
    assert_eq(xp.detect_rank_change(0, 99, 999), None,
              "out-of-range new_index is silent")
    assert_eq(xp.detect_rank_change(99, 1, 999), None,
              "out-of-range old_index is silent")

    print("[OK] xp.detect_rank_change passed all M3.3 transition checks")
    return 0


if __name__ == "__main__":
    sys.exit(main())
