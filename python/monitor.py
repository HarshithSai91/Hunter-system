"""
monitor.py — Hunter System productivity monitor.

A thin wrapper around two macOS native APIs:

  - NSWorkspace.frontmostApplication()  (Cocoa)  — current app bundle ID + name.
  - CGEventSourceSecondsSinceLastEventType() (Quartz) — wall-clock seconds since
    the last keyboard / mouse / trackpad input on the HID system.

These two facts are combined into a single /state JSON for the renderer to
poll in M2.3.

Why this file exists separately from main.py:
  - main.py is the Flask app factory + the HUNTER_PORT handshake. Keeping the
    monitoring logic in its own module means we can `python3 -c "from monitor
    import get_state; ..."` without booting Flask (useful for tests and for
    the M2.2 standalone smoke).
  - The detector lists below change more often than the Flask plumbing does.
    Putting them in a sibling module keeps the churn local.

Why no window-title detection:
  - CGWindowListCopyWindowInfo (the API that gives window titles) requires
    Screen Recording permission on macOS 10.15+. We don't want a TCC prompt
    on first launch. Bundle ID alone is enough for v1 of the heuristic; we
    can add window-title matching in a later milestone once the user flow
    for granting Screen Recording is designed.
"""

from __future__ import annotations

import logging
import os
import time
from datetime import datetime, timezone
from typing import Optional, TypedDict

from AppKit import NSWorkspace  # provided by pyobjc-framework-Cocoa
from Quartz import (  # provided by pyobjc-framework-Quartz
    CGEventSourceSecondsSinceLastEventType,
    kCGEventSourceStateHIDSystemState,
    kCGAnyInputEventType,
)


log = logging.getLogger("hunter.monitor")


# Bundle IDs we should NEVER report as "frontmost", because they are us.
# If the pet window has focus (which it does on launch — focusable: true is
# required for transparent frameless windows on macOS), NSWorkspace reports
# the Electron app's bundle ID. Without filtering, the pet would see itself
# as the user's "frontmost app" and get_state() would return idle for what
# is actually "user is in Chrome behind the pet."
#
# Default Electron bundle ID is com.github.Electron. We override it via the
# HUNTER_ELECTRON_BUNDLE_ID env var so a packaged build can set its own
# productName without code changes here.
_SELF_BUNDLE_IDS: frozenset[str] = frozenset({
    os.environ.get("HUNTER_ELECTRON_BUNDLE_ID", "com.github.Electron"),
})


# --- detector lists ---------------------------------------------------------
#
# Bundle IDs, not display names. The name we return in /state comes from
# NSApplication.localizedName() so users see the right thing even if they
# rename their app. Adding an app is a one-line append; please keep the
# list sorted alphabetically within each group.

# Apps we consider "the user is coding." Terminal + editor + IDE only.
# Discord-in-a-browser-tab is not in this list (it's in the distractor list).
_CODING_BUNDLE_IDS: frozenset[str] = frozenset({
    # VS Code family
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    # Cursor
    "com.cursor.Cursor",
    # Terminal emulators
    "com.apple.Terminal",           # Terminal.app
    "com.googlecode.iterm2",        # iTerm2
    # JetBrains IDEs (Community / Pro where the bundle ID differs)
    "com.jetbrains.intellij",
    "com.jetbrains.intellij.ce",
    "com.jetbrains.WebStorm",
    "com.jetbrains.pycharm",
    "com.jetbrains.pycharm.ce",
    "com.jetbrains.CLion",
    "com.jetbrains.goland",
    "com.jetbrains.rubymine",
    "com.jetbrains.rider",
    # Sublime
    "com.sublimetext.4",
    "com.sublimetext.3",
    # Vim GUIs
    "org.vim.MacVim",
    "com.qvacua.VimR",
    "com.github.neovide",           # Neovide (Neovim GUI)
})

# Apps we consider "the user is distracted." Browsers + chat + video.
# Keeping this list on the conservative side: if you're typing in a browser
# (Google Docs, GitHub web editor), idle < 30s means we won't false-positive.
# If you're scrolling, idle stays low and we WILL fire "angry".
_DISTRACTOR_BUNDLE_IDS: frozenset[str] = frozenset({
    # Browsers
    "com.google.Chrome",
    "com.apple.Safari",
    "company.thebrowser.Browser",   # Arc
    "com.brave.Browser",
    "org.mozilla.firefox",
    "com.opera.Opera",
    "com.microsoft.edgemac",
    # Chat / social
    "com.hnc.Discord",
    "com.tinyspeck.chatlyio",       # Slack (verify on first run)
    # Twitter / X
    "com.twitter.twitter-mac",
    "com.atebits.Tweetie2",
    "com.tapbots.TweetbotMac",
    # Music / video
    "com.spotify.client",
    "com.apple.Music",
    # Reddit
    "com.reddit.reddit",
})


# --- thresholds -------------------------------------------------------------

# isCoding: if you've been idle > 60s, you're not coding anymore (you're
# reading, stuck, or AFK). 60s matches Activity Monitor's "stuck" threshold.
_CODING_IDLE_THRESHOLD_SECONDS = 60.0

# isDistracted: if you've been idle > 30s, you're not actively engaging
# with the distractor (probably just had it open in the background).
_DISTRACTOR_IDLE_THRESHOLD_SECONDS = 30.0

# idleSeconds clamp upper bound. Beyond 24h, the user closed the laptop;
# we don't believe them and we don't want to scare the renderer with a
# 1e9-second number.
_IDLE_CLAMP_MAX_SECONDS = 86400.0


# --- public types -----------------------------------------------------------

class FrontmostApp(TypedDict):
    bundleId: Optional[str]
    name: Optional[str]


class State(TypedDict):
    frontmostApp: FrontmostApp
    isCoding: bool
    idleSeconds: float
    isDistracted: bool
    at: str  # ISO 8601 UTC, e.g. "2026-08-01T12:34:56.789012+00:00"


# --- public API -------------------------------------------------------------

def get_state() -> State:
    """Build the current productivity snapshot.

    Never raises. If any native call fails, we degrade to sensible defaults
    (bundleId=None, idleSeconds=clamped) and let the consumer decide.
    """
    app = _frontmost_app()
    idle = _idle_seconds()
    coding = (app["bundleId"] in _CODING_BUNDLE_IDS) and (idle < _CODING_IDLE_THRESHOLD_SECONDS)
    distracted = (app["bundleId"] in _DISTRACTOR_BUNDLE_IDS) and (idle < _DISTRACTOR_IDLE_THRESHOLD_SECONDS)
    return {
        "frontmostApp": app,
        "isCoding": coding,
        "idleSeconds": idle,
        "isDistracted": distracted,
        "at": datetime.now(timezone.utc).isoformat(),
    }


# --- internals --------------------------------------------------------------

def _frontmost_app() -> FrontmostApp:
    """Return the frontmost app's bundle ID and display name.

    Returns {bundleId: None, name: None} on any error (locked screen, no
    GUI session, NSWorkspace throwing). Also returns None when the
    frontmost app is the pet itself (see _SELF_BUNDLE_IDS) — otherwise
    the pet would see itself as the user's frontmost app whenever it
    has focus. Never raises.
    """
    try:
        ns_app = NSWorkspace.sharedWorkspace().frontmostApplication()
    except Exception as err:  # noqa: BLE001 — we deliberately swallow
        log.warning("frontmostApplication() raised: %s", err)
        return {"bundleId": None, "name": None}

    if ns_app is None:
        # Locked screen / loginwindow on some macOS versions returns nil.
        return {"bundleId": None, "name": None}

    try:
        bundle_id = ns_app.bundleIdentifier()
    except Exception as err:  # noqa: BLE001
        log.warning("bundleIdentifier() raised: %s", err)
        bundle_id = None

    try:
        name = ns_app.localizedName()
    except Exception as err:  # noqa: BLE001
        log.warning("localizedName() raised: %s", err)
        name = None

    # Filter self: if the pet is frontmost, report nothing — same shape as
    # locked screen. The pet renders idle, which is correct (we can't
    # infer what the user is "really" doing behind the alwaysOnTop window).
    if bundle_id in _SELF_BUNDLE_IDS:
        return {"bundleId": None, "name": None}

    return {"bundleId": bundle_id, "name": name}


def _idle_seconds() -> float:
    """Return seconds since the last keyboard / mouse / trackpad input.

    Clamped to [0, 86400]. Returns 0.0 on any error rather than raising —
    the renderer will just see "fresh activity" and pick the idle expression
    if everything else checks out.
    """
    try:
        raw = CGEventSourceSecondsSinceLastEventType(
            kCGEventSourceStateHIDSystemState,
            kCGAnyInputEventType,
        )
    except Exception as err:  # noqa: BLE001
        log.warning("CGEventSourceSecondsSinceLastEventType() raised: %s", err)
        return 0.0

    # raw is a float. Some macOS versions can return a tiny negative number
    # immediately after wake-from-sleep. Clamp.
    if not isinstance(raw, (int, float)):
        log.warning("idle seconds not a number: %r", raw)
        return 0.0
    if raw < 0.0:
        return 0.0
    if raw > _IDLE_CLAMP_MAX_SECONDS:
        return _IDLE_CLAMP_MAX_SECONDS
    return float(raw)
