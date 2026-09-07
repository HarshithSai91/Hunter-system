/**
 * xp-window.js
 *
 * Factory for the XP rank-progression popover BrowserWindow.
 * Mirrors quests-window.js and settings-window.js — same popover
 * pattern, different content.
 *
 *   - frameless + macOS vibrancy
 *   - single-instance, blur-to-hide
 *   - alwaysOnTop + level: 'floating'
 *   - anchored to the pet's current position (right of pet, like
 *     QuestsWindow — they could both be open in dev; settings
 *     anchors left so the three don't overlap)
 *
 * The renderer (renderer/xp.html + xp.js) polls /progress via the
 * existing preload bridge — no new IPC needed.
 *
 * Sized a bit taller than QuestsWindow because the rank-progression
 * panel has 6 tier rows + a header (vs. 4 quest rows).
 */

const { BrowserWindow, screen } = require('electron');
const path = require('path');

const XP_W = 360;
const XP_H = 400;

class XpWindow {
  /**
   * @param {object} [ctx]
   * @param {() => void} [ctx.onClosed]
   * @param {() => number[] | null} [ctx.getPetPos]
   */
  constructor({ onClosed, getPetPos } = {}) {
    this.onClosed = onClosed || (() => {});
    this.getPetPos = getPetPos || (() => null);

    this.win = new BrowserWindow({
      width: XP_W,
      height: XP_H,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      level: 'floating',
      skipTaskbar: true,
      resizable: true,
      focusable: true,
      hasShadow: false,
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

    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'xp.html'));
  }

  /**
   * Anchor to the right of the pet (same side as QuestsWindow, but
   * offset vertically so both can be visible if the user opens both
   * during dev). Falls back to display-center.
   */
  _resolveInitialPosition() {
    const petPos = this.getPetPos();
    const display = screen.getPrimaryDisplay();
    const wa = display.workArea;

    if (petPos && Number.isFinite(petPos[0]) && Number.isFinite(petPos[1])) {
      const margin = 16;
      const petW = 220;
      const desiredX = petPos[0] + petW + margin;
      const x = (desiredX + XP_W <= wa.x + wa.width)
        ? desiredX
        : Math.max(wa.x, Math.min(petPos[0] - XP_W - margin, wa.x + wa.width - XP_W));
      // Offset vertically from the quests window so both can be
      // visible in dev. Production only opens one at a time.
      const y = Math.max(
        wa.y,
        Math.min(petPos[1] + 60, wa.y + wa.height - XP_H),
      );
      return { x, y };
    }

    return {
      x: wa.x + Math.round((wa.width - XP_W) / 2),
      y: wa.y + Math.round((wa.height - XP_H) / 2),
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

module.exports = { XpWindow, XP_W, XP_H };
