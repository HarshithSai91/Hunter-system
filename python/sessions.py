"""
sessions.py — Hunter System session tracker (M3.1).

Translates /state snapshots into persisted session rows. The high-level
contract: a "session" is a continuous run of the same kind (coding,
distracted, idle, offline). When /state changes from one kind to another,
we close the previous row and open a new one.

Why a module-level class, not a function:
  - State. The tracker remembers the last persisted kind + the open
    session id. A function would need to thread this through every call,
    or we'd have a module-global dict, which is the same thing with
    extra steps.
  - Lifecycle. `flush()` on SIGTERM needs to know there's an open
    session. Class shape makes that obvious.

Why derive `kind` here, not in monitor.py:
  - monitor.py's job: "what is true right now?" (raw observation).
  - sessions.py's job: "what does that observation mean for our
    persistence model?" (policy). Keeping policy out of monitor.py
    means monitor.py stays stable across schema/UX changes; we only
    touch this file when the persistence model evolves.

DB layout (see db.py for the canonical schema):
    kind         | what it means for /state
    -------------+-----------------------------------------
    coding       | isCoding == True
    distracted   | isDistracted == True
    idle         | idleSeconds > 60 (no app is focused OR the user is AFK)
    offline      | synthetic state injected by main when python's broken

The four-way split matches the renderer's expression set (focused,
angry, sleeping, offline). If a future expression appears (e.g.
"meeting" from calendar integration), the policy here is the place to
extend.

Anti-spam invariants:
  - At most one open session at a time. Opening a new one always
    closes the previous.
  - On flush(), an open session is closed with ended_at=now. The
    duration is computed at close time from started_at.
  - On startup, if we crashed with an open session, we close it on
    first record() using the time we observe (heuristic — better than
    leaving the row NULL forever).
"""

from __future__ import annotations

import logging
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional

log = logging.getLogger("hunter.sessions")


# Threshold above which we call the user "idle" instead of recording
# the previous kind. Matches M2.2's CODING_IDLE_THRESHOLD_SECONDS (60s);
# here we apply the same rule to ALL kinds — if you've been idle 60s
# you are no longer "distracted" either, you are just idle.
_IDLE_THRESHOLD_SECONDS = 60.0


@dataclass
class StateLike:
    """Subset of monitor.State we actually need.

    We don't import the TypedDict from monitor.py to keep sessions.py
    unit-testable without the native-API dependencies (mocking is
    easier when the input type is a thin dataclass).
    """
    isCoding: bool
    isDistracted: bool
    idleSeconds: float
    offline: bool = False


class SessionTracker:
    """Translate /state snapshots into persisted sessions.

    Lifecycle:
      tracker = SessionTracker(conn)
      tracker.record(state)   # call on every /state poll
      ...
      tracker.flush()         # call on SIGTERM / app exit

    Thread-safety: not thread-safe. Flask's threaded mode means two
    /state requests CAN run concurrently on different threads. SQLite
    handles the DB-level concurrency; the in-memory `open_session_id`
    race is mitigated by the GIL (only one Python statement at a time
    per process) and is acceptable for our polling cadence (one request
    every 5s; the chance of two concurrent record() calls is tiny and
    even if it happens, the worst case is two short-lived overlapping
    rows in the DB, which is recoverable).
    """

    def __init__(self, conn: sqlite3.Connection) -> None:
        self._conn = conn
        self._open_id: Optional[int] = None
        self._open_kind: Optional[str] = None
        self._open_started_at: Optional[str] = None
        # Seed a sentinel so the very first record() opens a session
        # even if /state never fires an explicit transition.
        self._last_kind: Optional[str] = None
        # Crash recovery: if a previous process died with an open
        # session row (SIGKILL, OOM, power loss), adopt it. The next
        # record() call will see `kind != self._open_kind` and close
        # the orphan using the current time. Without this, the orphan
        # stays open forever and any later writes pile up underneath
        # a never-closed row.
        self._adopt_open_session()
        log.debug("SessionTracker initialized")

    def _adopt_open_session(self) -> None:
        """Find any session row with ended_at IS NULL and adopt it.

        There should be at most one open row at a time (the FSM
        enforces this during normal operation). If we find more than
        one, that's a sign of corruption from a previous bug — close
        all but the most recent and log loudly.
        """
        rows = self._conn.execute(
            "SELECT id, kind, started_at FROM sessions "
            "WHERE ended_at IS NULL ORDER BY id ASC"
        ).fetchall()
        if not rows:
            return
        if len(rows) > 1:
            log.warning(
                "found %d open sessions on startup — closing all but the most recent",
                len(rows),
            )
            keep_id = rows[-1]["id"]
            for row in rows:
                if row["id"] == keep_id:
                    continue
                self._close_open(
                    ended_at=datetime.now(timezone.utc).isoformat(),
                    session_id=row["id"],
                    started_at=row["started_at"],
                    kind=row["kind"],
                )
        adopted = rows[-1]
        self._open_id = adopted["id"]
        self._open_kind = adopted["kind"]
        self._open_started_at = adopted["started_at"]
        self._last_kind = adopted["kind"]
        log.info(
            "adopted open session %d (kind=%s, started_at=%s)",
            self._open_id, self._open_kind, self._open_started_at,
        )

    # ---- public ---------------------------------------------------------

    def record(self, state: StateLike) -> None:
        """Translate a state snapshot into DB writes.

        Cheap when nothing has changed (only a kind comparison + early
        return). Writes happen on transitions.
        """
        kind = self._classify(state)
        if kind == self._last_kind:
            return  # no change, nothing to persist
        self._last_kind = kind

        # Crash recovery: if we have an open session from a previous
        # run that never got flushed, close it now with the current
        # time as ended_at. The duration will be a slight overestimate
        # (gap from crash-to-now) but the row won't be NULL forever.
        if self._open_id is not None and self._open_kind != kind:
            self._close_open(ended_at=datetime.now(timezone.utc).isoformat())

        self._open(kind=kind, started_at=datetime.now(timezone.utc).isoformat())

    def flush(self) -> None:
        """Close any open session. Idempotent.

        Called from the SIGTERM handler in main.py. Safe to call when
        no session is open.
        """
        if self._open_id is None:
            return
        self._close_open(ended_at=datetime.now(timezone.utc).isoformat())

    def reset(self) -> None:
        """Clear all FSM state. Idempotent.

        Used by xp.reset_xp() AFTER the row DELETE, so a fresh
        focus block can be persisted. flush() only closes the
        open row (line 184); it does NOT touch `_last_kind`.
        Without this method, the very next record() call on the
        same `kind` would no-op because `kind == self._last_kind`
        (line 163) returns early and `_open()` never fires — the
        post-reset focus block would be lost.

        The first three fields are already cleared by flush() in
        the common path; we set them again here to handle the
        crash-recovery case where `_adopt_open_session()` (line
        115) may have populated them before the wipe.
        """
        self._open_id = None
        self._open_kind = None
        self._open_started_at = None
        self._last_kind = None

    # ---- helpers --------------------------------------------------------

    @staticmethod
    def _classify(state: StateLike) -> str:
        """Map a /state snapshot to a session kind.

        Order matters:
          1. offline — backend broken is its own category, overrides
             everything else (it means we don't know what the user is
             doing, so don't pretend).
          2. coding — explicit positive signal.
          3. distracted — also explicit. Coding wins on tie because
             that's where we want XP to go.
          4. idle — fallback. idleSeconds > _IDLE_THRESHOLD_SECONDS.
        """
        if state.offline:
            return "offline"
        if state.isCoding:
            return "coding"
        if state.isDistracted:
            return "distracted"
        if state.idleSeconds >= _IDLE_THRESHOLD_SECONDS:
            return "idle"
        # Active but not in a known app (e.g. Finder, Notes, anything
        # not in either detector list). Treat as "coding" — the user
        # is at the keyboard doing SOMETHING. Future milestones may
        # introduce a "neutral" kind here; for v3 we lump it with
        # focused time.
        return "coding"

    def _open(self, *, kind: str, started_at: str) -> None:
        """Insert a new session row in the open state."""
        cur = self._conn.execute(
            "INSERT INTO sessions (kind, started_at, ended_at, duration_seconds) "
            "VALUES (?, ?, NULL, NULL)",
            (kind, started_at),
        )
        self._open_id = cur.lastrowid
        self._open_kind = kind
        self._open_started_at = started_at
        log.debug("session %d opened: kind=%s at=%s", self._open_id, kind, started_at)

    def _close_open(self, *, ended_at: str, session_id: Optional[int] = None,
                    started_at: Optional[str] = None, kind: Optional[str] = None) -> None:
        """Close a session row.

        In the common path (called from record() / flush()), we close
        the row currently tracked in self._open_id and use its
        started_at. Crash recovery (called from _adopt_open_session())
        passes explicit session_id / started_at / kind for a row that
        is NOT in self._open_id — that path is used to close stale
        orphans from a previous run.

        In both cases, ended_at is required (caller decides — usually
        "now"; crash recovery uses now for the same reason).

        Computes duration_seconds from started_at. started_at is always
        set if the row exists, so we always have a value to compute from.
        """
        sid = session_id if session_id is not None else self._open_id
        sat = started_at if started_at is not None else self._open_started_at
        k = kind if kind is not None else self._open_kind
        assert sid is not None and sat is not None
        started_dt = datetime.fromisoformat(sat)
        ended_dt = datetime.fromisoformat(ended_at)
        duration = max(0, int((ended_dt - started_dt).total_seconds()))
        self._conn.execute(
            "UPDATE sessions SET ended_at = ?, duration_seconds = ? WHERE id = ?",
            (ended_at, duration, sid),
        )
        log.debug(
            "session %d closed: kind=%s duration=%ds",
            sid, k, duration,
        )
        # Only clear the tracker state when we closed the row we
        # owned. Crash recovery closes OTHER rows and leaves the
        # tracker pointing at the adopted session.
        if session_id is None or session_id == self._open_id:
            self._open_id = None
            self._open_kind = None
            self._open_started_at = None
