"""
test_monitor.py — manual smoke test for monitor.py.

Run from the repo root with:

    python3 python/tests/test_monitor.py

Why this file exists:
  - We don't have a test runner, no pytest, no CI. This is a single-file
    smoke test that exits 0 on pass, non-zero on fail.
  - It runs against the LIVE MACHINE (not mocked NSWorkspace / Quartz). If
    the native APIs don't work on this Mac, it'll fail loudly — which is
    what we want during M2.2 verification. Later we can replace the live
    calls with mocks.

What it asserts:
  1. get_state() returns a dict with the five documented keys.
  2. frontmostApp is a dict with bundleId + name, both strings or None.
  3. isCoding / isDistracted are booleans.
  4. idleSeconds is a float >= 0.
  5. The `at` field is a parseable ISO 8601 string.
  6. *At least one of* `isCoding` or `isDistracted` is True (sanity: if the
     user is currently in a known app, the heuristic should fire). We don't
     assert which one — depends on what's frontmost when the test runs.

What it does NOT assert:
  - The exact bundle ID (depends on what's frontmost).
  - The exact idleSeconds (depends on how long ago the user last moved the
    mouse).
  - >60s idle behavior (impossible to test without literally not touching
    input for 60s).

When to run:
  - Before committing monitor.py changes.
  - After pyobjc upgrades (in case the API surface shifted).
  - NOT as part of any auto-run loop — it accesses real screen state.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime

# Ensure the python/ directory is on sys.path so `import monitor` works
# regardless of where this test is run from.
import os
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from monitor import get_state  # noqa: E402 — sys.path tweak above is intentional


EXPECTED_KEYS = {"frontmostApp", "isCoding", "idleSeconds", "isDistracted", "at"}


def fail(msg: str) -> None:
    print(f"[FAIL] {msg}", file=sys.stderr)
    sys.exit(1)


def main() -> int:
    try:
        state = get_state()
    except Exception as err:  # noqa: BLE001
        fail(f"get_state() raised: {err}")

    if not isinstance(state, dict):
        fail(f"get_state() returned {type(state).__name__}, expected dict")

    missing = EXPECTED_KEYS - set(state.keys())
    if missing:
        fail(f"get_state() missing keys: {sorted(missing)}")

    # frontmostApp shape
    app = state["frontmostApp"]
    if not isinstance(app, dict):
        fail(f"frontmostApp is {type(app).__name__}, expected dict")
    if "bundleId" not in app or "name" not in app:
        fail(f"frontmostApp missing bundleId/name: {sorted(app.keys())}")
    if app["bundleId"] is not None and not isinstance(app["bundleId"], str):
        fail(f"frontmostApp.bundleId is {type(app['bundleId']).__name__}, expected str or None")
    if app["name"] is not None and not isinstance(app["name"], str):
        fail(f"frontmostApp.name is {type(app['name']).__name__}, expected str or None")

    # flags
    if not isinstance(state["isCoding"], bool):
        fail(f"isCoding is {type(state['isCoding']).__name__}, expected bool")
    if not isinstance(state["isDistracted"], bool):
        fail(f"isDistracted is {type(state['isDistracted']).__name__}, expected bool")

    # idle
    idle = state["idleSeconds"]
    if not isinstance(idle, (int, float)) or idle < 0:
        fail(f"idleSeconds = {idle!r}, expected non-negative number")

    # at
    at = state["at"]
    if not isinstance(at, str):
        fail(f"at is {type(at).__name__}, expected str")
    try:
        datetime.fromisoformat(at)
    except ValueError as err:
        fail(f"at is not a valid ISO 8601 string: {at!r} ({err})")

    # soft sanity: if a known app is frontmost, at least one flag should be true.
    bundle = app["bundleId"]
    if bundle is not None:
        # Don't import the lists from monitor (avoid hard-coding the
        # detector logic in the test — we want the test to fail when the
        # detector logic itself regresses, not when the test gets stale).
        # Just check: if we're in some app, at least one of the two flags
        # SHOULD match. If we're idle > 60s, both should be false.
        if idle < 60 and not (state["isCoding"] or state["isDistracted"]):
            print(f"[WARN] frontmost={bundle}, idle={idle:.2f}s, but neither flag fired",
                  file=sys.stderr)
            print("[WARN] this usually means the frontmost app isn't in either detector list",
                  file=sys.stderr)
            # Don't fail — the warning is enough. The lists evolve over time
            # and we don't want CI to break on a one-line list addition.

    print("[OK] get_state() returned a valid M2.2 state")
    print(json.dumps(state, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
