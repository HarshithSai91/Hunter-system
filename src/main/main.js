/**
 * main.js — Electron entry point.
 *
 * Run with: `npm start` (which runs `electron .`)
 *
 * Responsibilities:
 *   1. Wait for `app.whenReady()`.
 *   2. Create the PetWindow and apply saved settings (opacity, etc.).
 *   3. Register all IPC handlers.
 *   4. Set up app lifecycle: hide on all-windows-closed (macOS), quit on
 *      second-instance or non-macOS.
 *   5. Expose a global "quit" function so the IPC layer can request exit.
 *
 * Note: we do NOT use `app.on('window-all-closed', app.quit)` on macOS. macOS
 * apps are expected to keep running with no windows; the user quits
 * explicitly via the menu bar. This matches the "pet lives in the menu bar
 * tray" pattern we'll add in M5.
 */

const { app, Menu } = require('electron');
const path = require('path');
const { PetWindow } = require('./window.js');
const { SettingsStore } = require('./settings-store.js');
const { registerIpcHandlers } = require('./ipc.js');

// Single-instance lock: clicking the app icon twice shouldn't launch two
// pets. On second launch, focus the existing pet window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let petWindow = null;
let settingsStore = null;

function quitApp() {
  // Flush any pending save, then quit.
  app.quit();
}

app.on('second-instance', () => {
  if (petWindow) petWindow.show();
});

app.whenReady().then(() => {
  // 1. Settings file lives in userData (per-user, per-app).
  const settingsPath = path.join(app.getPath('userData'), 'settings.json');
  settingsStore = new SettingsStore(settingsPath);

  // 2. Create the pet window. It reads its own initial position from settings.
  petWindow = new PetWindow({
    settingsStore,
    onMoved: (x, y) => {
      // Save position to disk. Wrapped in try/catch because a disk error
      // shouldn't crash the whole app — the pet keeps working, we just
      // lose the save.
      try {
        settingsStore.update({ window: { x, y } });
      } catch (e) {
        console.warn('[main] failed to persist window position:', e.message);
      }
    },
    onClosed: () => {
      // Pet was "closed" -> window is hidden. The app keeps running so
      // the user can bring the pet back via the tray icon (M5).
    },
  });

  // 3. Apply persisted opacity to the live window.
  const initial = settingsStore.read();
  if (typeof initial.window.opacity === 'number') {
    petWindow.setOpacity(initial.window.opacity);
  }

  // 4. Register IPC handlers. Settings window doesn't exist yet in M1;
  //    we pass undefined and the handler will no-op.
  //    assetsRoot is resolved relative to the app path inside ipc.js.
  registerIpcHandlers({
    settingsStore,
    petWindow,
    settingsWindow: undefined,
    assetsRoot: 'assets/expressions',
    quitApp,
  });

  // 5. On macOS, hide the default menu bar — we'll add a custom one in M5.
  //    For M1, leaving the default menu is fine; it has File > Quit which
  //    the user can use.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(null);
  }

  petWindow.show();
});

app.on('window-all-closed', () => {
  // On macOS, the app stays alive. On other platforms, quit.
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  // macOS: clicking the dock icon with no windows open should show the pet.
  if (petWindow) petWindow.show();
});
