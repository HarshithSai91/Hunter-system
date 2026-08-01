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
import socket
import sys

from flask import Flask, jsonify

from monitor import get_state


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


def create_app() -> Flask:
    """App factory. v2 only needs /health; later milestones add routes here
    or in blueprints (e.g. monitor_bp, quests_bp).
    """
    app = Flask(__name__)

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
        return jsonify(get_state())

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

    port = _pick_free_port()
    # First line on stdout MUST be the port. The bridge waits for this
    # exact line before it considers the handshake complete.
    # Keep the format stable: `HUNTER_PORT=<int>`.
    sys.stdout.write(f"HUNTER_PORT={port}\n")
    sys.stdout.flush()

    log.info("hunter python backend starting on 127.0.0.1:%d", port)

    app = create_app()
    # use_reloader=False: the reloader spawns a child process and would
    # print a second HUNTER_PORT line, confusing the bridge.
    # threaded=True: we don't need async, but Flask's default dev server
    # is single-threaded which would serialize our future /state + /xp
    # + /quests/* calls. Threading is the cheap fix.
    app.run(
        host="127.0.0.1",
        port=port,
        debug=False,
        use_reloader=False,
        threaded=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
