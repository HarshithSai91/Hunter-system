/**
 * quests-window.js
 *
 * Factory for the daily-quests popover BrowserWindow. Mirrors the
 * architecture of settings-window.js:
 *   - frameless + macOS vibrancy (no title bar, translucent body)
 *   - single-instance: one window for the life of the app, hidden by default
 *   - blur-to-hide: clicking away dismisses (popover semantics)
 *   - alwaysOnTop + level: 'floating' so the popover floats above
 *     normal windows but not above fullscreen apps
 *   - anchored to the pet's current position so the popover feels
 *     contextually attached
 *
 * Why a separate window, not the in-pet overlay HUD?
 *   - v3.4 had a tiny 220x220-wide HUD overlaid on the pet bottom
 *     (M3.4). With 4 quest rows + 6 XP-tier rows + 1 timer panel,
 *     the pet window is too small to host all of them as overlays
 *     without crowding the chibi.
 *   - Popovers let the user resize/scroll for accessibility.
 *   - A proper window with a title bar makes the data feel like a
 *     first-class surface, not a debug overlay.
 *
 * The renderer (renderer/quests.html + quests.js) polls /quests
 * via the existing preload bridge — no new IPC needed.
 */

const { BrowserWindow, screen } = require('electron');
const path = require('path');

const QUESTS_W = 360;
const QUESTS_H = 340;

class QuestsWindow {
  /**
   * @param {object} [ctx]
   * @param {() => void} [ctx.onClosed]
   * @param {() => number[] | null} [ctx.getPetPos]
   *        Returns the pet window's current [x, y]. Used to anchor
   *        the popover. If unavailable, the popover centers on
   *        the primary display.
   */
  constructor({ onClosed, getPetPos } = {}) {
    this.onClosed = onClosed || (() => {});
    this.getPetPos = getPetPos || (() => null);

    this.win = new BrowserWindow({
      width: QUESTS_W,
      height: QUESTS_H,
      show: false,            // never show on construct; only via open()
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      level: 'floating',
      skipTaskbar: true,
      resizable: true,
      focusable: true,        // needed for the renderer's polls to keep firing
      hasShadow: false,
      // macOS vibrancy. Same reasoning as settings-window.js: the
      // `vibrancy` flag is still supported in Electron 32 (deprecated
      // in 36) and we don't need the full Sequoia+ NSVisualEffectView
      // bridge yet.
      ...(process.platform === 'darwin' && {
        vibrancy: 'popover',
        visualEffectState: 'active',
        titleBarStyle: 'hidden',
        visibleOnAllWorkspaces: true,
      }),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      },
    });

    this._clampToVisibleArea();

    // Popover semantics: clicking outside dismisses. Same blur guard
    // as SettingsWindow — the initial show() fires a 'blur' that
    // would otherwise hide us before the user can see us.
    this._suppressBlurUntil = 0;
    this.win.on('blur', () => {
      if (Date.now() < this._suppressBlurUntil) return;
      this.win.hide();
    });

    this.win.on('close', (event) => {
      event.preventDefault();
      this.win.hide();
      this.onClosed();
    });

    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'quests.html'));
  }

  /**
   * Pick a starting position. Try to anchor to the right of the pet
   * (the settings popover anchors to the left, so the two can sit
   * side by side if both are open in dev). Fall back gracefully if
   * there's no room.
   */
  _resolveInitialPosition() {
    const petPos = this.getPetPos();
    const display = screen.getPrimaryDisplay();
    const wa = display.workArea;

    if (petPos && Number.isFinite(petPos[0]) && Number.isFinite(petPos[1])) {
      // Anchor to the right of the pet.
      const margin = 16;
      const petW = 220; // matches PetWindow's default
      const desiredX = petPos[0] + petW + margin;
      const x = (desiredX + QUESTS_W <= wa.x + wa.width)
        ? desiredX
        : Math.max(wa.x, Math.min(petPos[0] - QUESTS_W - margin, wa.x + wa.width - QUESTS_W));
      const y = Math.max(
        wa.y,
        Math.min(petPos[1] - Math.round(QUESTS_H / 2) + 110,
                 wa.y + wa.height - QUESTS_H),
      );
      return { x, y };
    }

    // No pet position: center on primary display.
    return {
      x: wa.x + Math.round((wa.width - QUESTS_W) / 2),
      y: wa.y + Math.round((wa.height - QUESTS_H) / 2),
    };
  }

  _clampToVisibleArea() {
    if (this.win.isDestroyed()) return;
    const bounds = this.win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const wa = display.workArea;
    const clampedX = Math.max(wa.x, Math.min(bounds.x, wa.x + wa.width - bounds.width));
    const clampedY = Math.max(wa.y, Math.min(bounds.y, wa.y + wa.height - bounds.height));
    if (clampedX !== bounds.x || clampedY !== bounds.y) {
      this.win.setPosition(clampedX, clampedY);
    }
  }

  // ------------------------------------------------------------------ public

  /**
   * Idempotent open. Mirrors SettingsWindow.open() so the user
   * gets the same popover feel across the three windows.
   */
  open() {
    if (this.win.isDestroyed()) return;
    if (!this.win.isVisible()) {
      const { x, y } = this._resolveInitialPosition();
      this.win.setPosition(x, y);
      this._suppressBlurUntil = Date.now() + 250;
      this.win.show();
      this.win.focus();
    } else {
      this.win.focus();
    }
  }

  isOpen() {
    return !this.win.isDestroyed() && this.win.isVisible();
  }

  destroy() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
  }
}

module.exports = { QuestsWindow, QUESTS_W, QUESTS_H };
