"""
main.py — Hunter System Python backend (v2 entry point).

A tiny Flask app that:
  1. Picks a free port at startup.
  2. Prints the port to stdout (the Electron bridge reads it).
  3. Exposes /health for the M2.1 plumbing smoke test.
  4. Will host /state, /xp, /quests/* in later milestones.

Why a separate Python process instead of doing monitoring in Node?
  - pyobjc + Quartz give us NSWorkspace / CGEventSourceSecondsSinceLastEventType
    in ~3 lines. Doing the same in Node would mean a native module (e.g.
    node-mac-active-window) that we don't control.
  - The SQLite + Ollama + analytics work in v3+ reads naturally in Python.
  - The latency cost (one HTTP round-trip per 5s poll) is invisible.

Why HTTP, not stdio / WebSocket / file polling?
  - Easiest to debug. Open http://127.0.0.1:PORT/health in a browser.
  - Well-trodden error handling (timeouts, retries, status codes).
  - We already decided against WebSocket in the v1→v8 plan.
  - The latency cost (~1ms locally) is invisible for a 5s polling cadence.

Why Flask and not FastAPI / aiohttp / bare http.server?
  - Flask is small, sync (which matches our 5s polling cadence), and you can
    already read it. Sync also makes SQLite (v3) trivially simple — no
    async drivers needed.
"""

from __future__ import annotations

import logging
import os
import signal
import socket
import sys
from typing import Optional

from flask import Flask, jsonify, request

import db
from monitor import get_state
from sessions import SessionTracker, StateLike
import xp
import quests


def _pick_free_port() -> int:
    """Ask the OS for an unused TCP port. Race-prone by design (the port
    could be taken between this call and bind()), but in practice on a
    single-user dev machine it's effectively collision-free. We accept
    the race because the alternative (binding + SO_REUSEADDR + careful
    hand-off) is more code than v2 needs.
    """
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def create_app(*, db_conn=None, tracker: Optional[SessionTracker] = None) -> Flask:
    """App factory. v2 needs /health + /state; M3.1 adds /sessions.

    db_conn and tracker are injected so /state can persist sessions
    without coupling main.py to db.py's init. When both are None (e.g.
    in a future test that doesn't want to touch the DB), the routes
    still work but session persistence is disabled.
    """
    app = Flask(__name__)
    app.config["db_conn"] = db_conn
    app.config["tracker"] = tracker

    # /health is the smoke-test endpoint. It must be cheap — Electron's
    # http-client may probe it on startup to confirm the bridge is up.
    @app.get("/health")
    def health():
        return jsonify({"ok": True})

    # /state returns the current productivity snapshot. M2.3 polls this
    # every 5s from the renderer; get_state() is cheap (~2ms) and Flask
    # serves each request in its own thread (threaded=True below).
    @app.get("/state")
    def state():
        result = get_state()
        # Persist any state change to the DB. SessionTracker.record()
        # is a no-op when the kind hasn't changed, so this is cheap.
        tracker = app.config.get("tracker")
        conn = app.config.get("db_conn")
        if tracker is not None and conn is not None:
            tracker.record(StateLike(
                isCoding=result["isCoding"],
                isDistracted=result["isDistracted"],
                idleSeconds=result["idleSeconds"],
            ))
        return jsonify(result)

    # /sessions is the M3.1 verification endpoint. Eyeball-only — lets
    # the user (and the tests) confirm sessions are being persisted
    # without booting Electron. Optional `since` query param (ISO 8601)
    # filters rows; useful for "what happened today" debugging.
    #
    # We DON'T expose this through Electron's IPC (no PROGRESS_GET or
    # SESSIONS_GET channel in ipc-channels.js). Renderer has no use for
    # raw session rows in v3 — M3.2's /progress will give it aggregates.
    @app.get("/sessions")
    def sessions():
        if app.config.get("db_conn") is None:
            return jsonify({"error": "no database configured"}), 503
        since = request.args.get("since")
        if since:
            rows = app.config["db_conn"].execute(
                "SELECT id, kind, started_at, ended_at, duration_seconds "
                "FROM sessions WHERE started_at >= ? ORDER BY started_at ASC",
                (since,),
            ).fetchall()
        else:
            rows = app.config["db_conn"].execute(
                "SELECT id, kind, started_at, ended_at, duration_seconds "
                "FROM sessions ORDER BY started_at ASC"
            ).fetchall()
        return jsonify({
            "count": len(rows),
            "sessions": [dict(r) for r in rows],
        })

    # /progress returns the XP / rank / minutes snapshot. M3.2. The
    # renderer polls this on a slower cadence (TBD in M3.5 — likely
    # piggybacked onto the /state poll). One endpoint for all aggregates
    # so we don't fragment the IPC surface.
    #
    # Returns the full ProgressSnapshot JSON shape. The renderer can
    # derive its UI state (rank badge, XP bar, "focused for X min")
    # entirely from this one response.
    @app.get("/progress")
    def progress():
        conn = app.config.get("db_conn")
        if conn is None:
            return jsonify({"error": "no database configured"}), 503
        return jsonify(xp.build_progress(conn).to_json())

    # POST /progress/reset — M3.6 destructive inverse of GET /progress.
    # Wipes sessions + daily_quests in one transaction-free pair of
    # DELETEs, after flushing any open session row so its duration is
    # captured before deletion. Returns {"ok": true} on success.
    #
    # Uses POST (not GET) because it has side effects. The rest of the
    # API is GET-only because the rest of the API is read-only. A
    # future /xp/reset-on-confirmation-via-typing endpoint (if any)
    # would also be POST.
    #
    # The corresponding main-process handler in src/main/ipc.js
    # resets its in-process RankTracker + QuestTracker AFTER a
    # successful 200 here. If this endpoint returns 503 (e.g. db_conn
    # is None — defensive only, shouldn't happen in production), the
    # main-side trackers are NOT reset and the user's UI stays in
    # sync with the (unwiped) DB.
    @app.post("/progress/reset")
    def progress_reset():
        conn = app.config.get("db_conn")
        tracker = app.config.get("tracker")
        if conn is None or tracker is None:
            return jsonify({"error": "no database configured"}), 503
        xp.reset_xp(conn, tracker)
        return jsonify({"ok": True})

    # /quests returns today's daily-quests snapshot. M3.4. The
    # renderer polls this on the same 5s cadence as /state
    # (piggybacked in pet.js:148). Three things happen on every
    # request, in order:
    #   1. ensure_today_quests — insert the 4 starter rows for today
    #      if missing (idempotent; UNIQUE index + INSERT OR IGNORE).
    #   2. recompute_completions — flip completed=1 for any quest
    #      whose target_minutes threshold is now met (idempotent;
    #      WHERE completed=0).
    #   3. build_quests_snapshot — return the JSON.
    #
    # The IPC handler in src/main/ipc.js observes the response and
    # diffs the completed-ID set against its own previous snapshot;
    # any newly-completed quest fires EXPRESSION_SET('quest-complete')
    # for the 3s transient in pet.js. So a quest completing in this
    # request is what causes the celebration in the next request.
    @app.get("/quests")
    def quests_route():
        conn = app.config.get("db_conn")
        if conn is None:
            return jsonify({"error": "no database configured"}), 503
        quests.ensure_today_quests(conn)
        quests.recompute_completions(conn)
        return jsonify(quests.build_quests_snapshot(conn))

    # POST /timer/complete — v4 focus timer. Called by the main-process
    # TimerTracker onDone handler (src/main/ipc.js) when the user-
    # declared countdown reaches 0. The body carries {durationMinutes}
    # for logging/future use; the actual reward is a flat +25 XP
    # regardless of duration (avoids gaming the system by stacking
    # 1-minute timers).
    #
    # Returns the FRESH /progress shape so the IPC handler can
    # immediately observe a potential rank-up via rankTracker without
    # a second round-trip. The renderer's PROGRESS_GET poll would
    # catch it 0–5s later anyway, but a snappier celebration is worth
    # the inlining.
    #
    # 503 path: db_conn is None (defensive only — production always
    # configures it). The IPC handler treats this as a failed grant
    # and still fires the local celebration.
    @app.post("/timer/complete")
    def timer_complete():
        conn = app.config.get("db_conn")
        if conn is None:
            return jsonify({"error": "no database configured"}), 503
        # Body is informational; we don't gate on it. A missing or
        # malformed body is fine — we just log the unknown duration.
        body = request.get_json(silent=True) or {}
        duration_minutes = body.get("durationMinutes")
        # Flat reward, independent of duration. The constant lives
        # here (not in xp.py) because it's a UX decision, not an XP
        # engine rule. If v4.x changes the rate, edit one line.
        db.grant_xp(conn, amount=25, reason="timer")
        # Use the module-level logger; main()'s `log` is local.
        logging.getLogger("hunter").info(
            "timer complete: duration=%sm, granted 25 XP", duration_minutes,
        )
        return jsonify(xp.build_progress(conn).to_json())

    return app


def main() -> int:
    # Logging goes to stderr. stdout is reserved for the port line that
    # the Electron bridge parses — anything else we print to stdout
    # would corrupt the handshake.
    logging.basicConfig(
        level=os.environ.get("HUNTER_LOG_LEVEL", "INFO"),
        format="[hunter-py] %(asctime)s %(levelname)s %(message)s",
        stream=sys.stderr,
    )
    log = logging.getLogger("hunter")

    # M3.1: open the database BEFORE binding the port. If we crash on
    # DB open (corrupt file, permission error), we want the failure to
    # surface during startup, not on the first /state request.
    user_data_dir = os.environ.get(
        "HUNTER_USER_DATA_DIR",
        # Fall back to ~/.hunter-system for standalone / test runs that
        # don't go through Electron. Electron's main.js sets the env var
        # so the same DB file is used regardless of who spawned us.
        os.path.join(os.path.expanduser("~"), ".hunter-system"),
    )
    os.makedirs(user_data_dir, exist_ok=True)
    conn = db.init_db(user_data_dir)
    tracker = SessionTracker(conn)

    # Flush any open session on SIGTERM / SIGINT. Without this, a
    # Ctrl-C during a coding block leaves the row NULL-ended.
    #
    # Flask's dev server catches SIGINT itself but does NOT give us a
    # hook before it dies. Installing our own handler that calls
    # flush() then re-raises restores correct semantics.
    def _shutdown(signum, frame):  # noqa: ARG001 — signal handler signature
        log.info("received signal %d, flushing tracker", signum)
        try:
            tracker.flush()
        except Exception as err:  # noqa: BLE001 — best-effort on shutdown
            log.warning("flush on signal failed: %s", err)
        # Re-raise so Flask's own SIGINT handler still runs (default
        # action is to exit). Use os._exit to bypass atexit handlers
        # that might block; the Flask server's own teardown will run.
        sys.exit(0)

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    port = _pick_free_port()
    # First line on stdout MUST be the port. The bridge waits for this
    # exact line before it considers the handshake complete.
    # Keep the format stable: `HUNTER_PORT=<int>`.
    sys.stdout.write(f"HUNTER_PORT={port}\n")
    sys.stdout.flush()

    log.info("hunter python backend starting on 127.0.0.1:%d", port)

    app = create_app(db_conn=conn, tracker=tracker)
    # use_reloader=False: the reloader spawns a child process and would
    # print a second HUNTER_PORT line, confusing the bridge.
    # threaded=True: we don't need async, but Flask's default dev server
    # is single-threaded which would serialize our future /state + /xp
    # + /quests/* calls. Threading is the cheap fix.
    try:
        app.run(
            host="127.0.0.1",
            port=port,
            debug=False,
            use_reloader=False,
            threaded=True,
        )
    finally:
        # Belt-and-suspenders: if app.run() returns normally (it
        # usually doesn't; SIGTERM kills it), flush any open session.
        tracker.flush()
        log.info("hunter backend exiting cleanly")
    return 0


if __name__ == "__main__":
    sys.exit(main())
