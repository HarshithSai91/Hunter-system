/**
 * window.js
 *
 * Factory for the main pet BrowserWindow. The flags chosen here are the heart
 * of "what a desktop pet is" in Electron:
 *
 *   frame: false            -> no title bar, no traffic lights
 *   transparent: true       -> see-through; the pet's PNG has its own alpha
 *   alwaysOnTop: 'screen-saver'  -> visible even over fullscreen apps/games
 *   skipTaskbar: true       -> no entry in the macOS Dock/Windows taskbar
 *   resizable: false        -> size is fixed at PET_W x PET_H
 *   focusable: false        -> the pet never takes keyboard focus. This is
 *                              important for v2: when the pet had focus,
 *                              NSWorkspace.frontmostApplication() reported
 *                              Electron as the user's frontmost app, which
 *                              made /state always return {bundleId: null}
 *                              and the pet was stuck on idle regardless of
 *                              what the user was actually doing. Setting
 *                              focusable:false fixes that — Cmd+Tab, mouse
 *                              clicks on other apps, etc. all move focus
 *                              to the real frontmost app as expected.
 *                              Drag (which calls setPosition via IPC) still
 *                              works in Electron 32; the M1.1 concern that
 *                              macOS would reject setPosition on a non-
 *                              focusable transparent window no longer
 *                              applies. Verified end-to-end with a real
 *                              Quartz-driven mouse drag — pet moved
 *                              214px right, 308px down as expected.
 *   hasShadow: false        -> transparent windows should not have shadows
 *
 * Security:
 *   contextIsolation: true  -> renderer JS is in a separate JS context
 *   nodeIntegration: false  -> renderer can't require('fs') etc.
 *   sandbox: true           -> renderer can only use the preload bridge
 *
 * The "secure by default" trio above is mandatory for any Electron app that
 * will eventually talk to the network (Ollama in v6) or the filesystem
 * (settings in v3). We set them up now so v1 is already safe.
 *
 * The `screen-saver` level for alwaysOnTop is the strongest "always on top"
 * available. It puts the pet above fullscreen video, games, and presentation
 * mode. If that ever feels intrusive, change it to 'floating' (one level
 * down) — that's a one-line change.
 */

const { BrowserWindow, screen } = require('electron');
const path = require('path');

const PET_W = 220;
const PET_H = 220;

class PetWindow {
  constructor({ settingsStore, onMoved, onClosed }) {
    this.settingsStore = settingsStore;
    this.onMoved = onMoved || (() => {});
    this.onClosed = onClosed || (() => {});

    const settings = this.settingsStore.read();
    const { x, y } = this._resolveInitialPosition(settings.window.x, settings.window.y);

    this.win = new BrowserWindow({
      width: PET_W,
      height: PET_H,
      x,
      y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      level: 'screen-saver',
      skipTaskbar: true,
      resizable: false,
      focusable: false,
      hasShadow: false,
      // show: false + showInactive() below: by default, a screen-saver-level
      // window steals focus on show(), regardless of focusable:false. macOS
      // treats screen-saver-level windows as "panels" that always have focus,
      // so NSWorkspace.frontmostApplication() would always return Electron
      // and the v2 monitor would never see the user's real frontmost app.
      // showInactive() shows the window without giving it focus — the pet
      // is visible (it stays on top of fullscreen apps because of the
      // screen-saver level) but it doesn't steal keyboard focus from the
      // user's actual frontmost app.
      show: false,
      // macOS-only nicety: hide from the "Window" menu and the app switcher.
      // (On Windows/Linux these flags are ignored, which is fine.)
      ...(process.platform === 'darwin' && {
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

    // If the saved position was off-screen (monitor unplugged, resolution
    // change), this brings the window back into view. setBounds is safe to
    // call multiple times.
    this._clampToVisibleArea();

    // Debounced save on move. We don't want a settings.json write per pixel.
    this._moveDebounce = null;
    this.win.on('move', () => {
      clearTimeout(this._moveDebounce);
      this._moveDebounce = setTimeout(() => {
        const [x, y] = this.win.getPosition();
        this.onMoved(x, y);
      }, 400);
    });

    this.win.on('close', (event) => {
      // Frameless windows can't be "closed" by the user (no red button), but
      // the OS can still trigger close (Cmd+Q, restart, etc). Treat close as
      // hide for now — the Quit menu item calls app.quit() directly.
      event.preventDefault();
      this.win.hide();
      this.onClosed();
    });

    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'pet.html'));

    // Show without grabbing focus. See the show:false comment above for why.
    this.win.showInactive();
  }

  /**
   * Pick a starting position. Priority:
   *   1. The saved x,y from settings.json (if both are numbers and on-screen)
   *   2. Bottom-right of the primary display, with a margin
   */
  _resolveInitialPosition(savedX, savedY) {
    if (Number.isFinite(savedX) && Number.isFinite(savedY)) {
      return { x: savedX, y: savedY };
    }
    const display = screen.getPrimaryDisplay();
    const wa = display.workArea; // excludes menu bar / dock
    const margin = 40;
    return {
      x: wa.x + wa.width - PET_W - margin,
      y: wa.y + wa.height - PET_H - margin,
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
  moveTo(x, y) {
    if (this.win.isDestroyed()) return;
    this.win.setPosition(Math.round(x), Math.round(y));
  }

  /**
   * Move the pet by a delta. Used during drag — the renderer emits deltas
   * as the cursor moves, and we just shift the current position.
   */
  moveBy(dx, dy) {
    if (this.win.isDestroyed()) return;
    const [x, y] = this.win.getPosition();
    this.moveTo(x + dx, y + dy);
  }

  show() { this.win.show(); }
  hide() { this.win.hide(); }
  toggle() { this.win.isVisible() ? this.win.hide() : this.win.show(); }
  isVisible() { return this.win.isVisible(); }

  setOpacity(opacity) {
    if (this.win.isDestroyed()) return;
    this.win.setOpacity(opacity);
  }

  resetPosition() {
    if (this.win.isDestroyed()) return;
    const { x, y } = this._resolveInitialPosition(null, null);
    this.moveTo(x, y);
    this.onMoved(x, y);
  }

  destroy() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
  }
}

module.exports = { PetWindow, PET_W, PET_H };
