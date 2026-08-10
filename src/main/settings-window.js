/**
 * settings-window.js
 *
 * Factory for the settings BrowserWindow. The settings page is a small
 * popover — opacity slider, Reset Position, Close. The window is:
 *   - frameless + macOS vibrancy (no title bar, translucent body)
 *   - single-instance: one window for the life of the app, hidden by default
 *   - blur-to-hide: clicking away dismisses it (popover semantics)
 *   - alwaysOnTop: floating (NOT screen-saver) — the settings page should
 *     not appear over a fullscreen video or game; the pet does, the
 *     settings does not.
 *
 * Why a separate window, not a panel inside the pet?
 *   - Settings needs form controls that are awkward inside a 220x220
 *     transparent draggable pet.
 *   - The user can resize/scroll settings in the future without
 *     affecting the pet layout.
 *
 * The architecture mirrors src/main/window.js (PetWindow): same security
 * trio, same contextBridge pattern, same single-instance pattern.
 * Differences are noted in the comments below.
 */

const { BrowserWindow, screen } = require('electron');
const path = require('path');

// M2.4c: bumped height from 240 to 380 so the two new override sections
// (Coding apps / Distractor apps) fit without scrolling on most displays.
// Also enabled resizable: true as a safety net for users with many bundle
// IDs or smaller screens — the body-level scrollbar handles overflow when
// content exceeds the window.
const SETTINGS_W = 360;
const SETTINGS_H = 380;

class SettingsWindow {
  /**
   * @param {object} ctx
   * @param {() => void} [ctx.onClosed]  called when the window is hidden
   *                                     via close (not via user-click hide)
   * @param {() => number} [ctx.getPetPos]
   *        optional — returns the pet window's current [x, y]. Used to
   *        position the settings popover near the pet. If not provided,
   *        the settings window centers on the primary display.
   */
  constructor({ onClosed, getPetPos } = {}) {
    this.onClosed = onClosed || (() => {});
    this.getPetPos = getPetPos || (() => null);

    this.win = new BrowserWindow({
      width: SETTINGS_W,
      height: SETTINGS_H,
      // Position will be set in _resolveInitialPosition; passing no x/y
      // here means Electron uses its default (center of screen), but we
      // override immediately.
      show: false,            // never show on construct; only via open()
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      level: 'floating',
      skipTaskbar: true,
      resizable: true,        // M2.4c: allow user to enlarge if chips overflow
      focusable: true,        // needed for the slider to take focus
      hasShadow: false,
      // macOS vibrancy. We use the older `vibrancy` flag because Electron
      // 32 still supports it (deprecated in 36). vibrancyEffect is the
      // future-proof option for Sequoia+, but it requires extra setup
      // (NSVisualEffectView bridging) that we don't need yet.
      ...(process.platform === 'darwin' && {
        vibrancy: 'popover',  // the standard popover material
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

    // Popover semantics: clicking outside dismisses. We listen on 'blur'
    // (the OS-driven "window lost focus" event). The initial show()
    // triggers a brief focus acquisition that fires 'blur' immediately
    // when something else was already focused; we suppress that race
    // window with a timestamp guard.
    this._suppressBlurUntil = 0;
    this.win.on('blur', () => {
      if (Date.now() < this._suppressBlurUntil) return;
      this.win.hide();
    });

    // Frameless windows can't be "closed" by user (no red button), but
    // the OS can still trigger close (Cmd+W, etc). Treat close as hide.
    this.win.on('close', (event) => {
      event.preventDefault();
      this.win.hide();
      this.onClosed();
    });

    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'settings.html'));
  }

  /**
   * Pick a starting position. Try to anchor to the pet's current position
   * so the settings popover feels contextually attached. If the pet
   * position is unknown, center on the primary display.
   */
  _resolveInitialPosition() {
    const petPos = this.getPetPos();
    const display = screen.getPrimaryDisplay();
    const wa = display.workArea;

    if (petPos && Number.isFinite(petPos[0]) && Number.isFinite(petPos[1])) {
      // Anchor to the left of the pet, vertically centered on it.
      // Falls back gracefully if there's no room on the left.
      const margin = 16;
      const desiredX = petPos[0] - SETTINGS_W - margin;
      const x = (desiredX >= wa.x)
        ? desiredX
        : Math.max(wa.x, Math.min(petPos[0] + 220 + margin, wa.x + wa.width - SETTINGS_W));
      const y = Math.max(
        wa.y,
        Math.min(petPos[1] - Math.round(SETTINGS_H / 2) + 110, // 110 ≈ pet/2
                 wa.y + wa.height - SETTINGS_H)
      );
      return { x, y };
    }

    // No pet position: center on primary display.
    return {
      x: wa.x + Math.round((wa.width - SETTINGS_W) / 2),
      y: wa.y + Math.round((wa.height - SETTINGS_H) / 2),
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
   * Idempotent open. If hidden, position (recomputed against current pet
   * position) + show + focus. If already visible, just focus.
   */
  open() {
    if (this.win.isDestroyed()) return;
    if (!this.win.isVisible()) {
      // Recompute position each time we open — the pet may have moved.
      const { x, y } = this._resolveInitialPosition();
      this.win.setPosition(x, y);
      // Suppress the blur event that fires ~immediately on first focus
      // acquisition. 250ms is enough for the OS focus event to land.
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

module.exports = { SettingsWindow, SETTINGS_W, SETTINGS_H };
