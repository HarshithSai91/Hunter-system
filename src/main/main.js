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
const { SettingsWindow } = require('./settings-window.js');
const { QuestsWindow } = require('./quests-window.js');
const { XpWindow } = require('./xp-window.js');
const { SettingsStore } = require('./settings-store.js');
const { registerIpcHandlers } = require('./ipc.js');
const { PythonBridge, resolvePythonPath } = require('./python-bridge.js');
const { pythonStatus } = require('./python-status.js');

// Single-instance lock: clicking the app icon twice shouldn't launch two
// pets. On second launch, focus the existing pet window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let petWindow = null;
let settingsStore = null;
// SettingsWindow is lazily constructed on first open request (see ipc.js
// WINDOW_OPEN_SETTINGS handler). We hold a reference so the instance is
// reused for the life of the app — opening settings twice is a show()
// of the same window, not a new one.
let settingsWindow = null;
// v4: same lazy pattern for the popover windows.
let questsWindow = null;
let xpWindow = null;
// PythonBackend is the v2 child process. Started in app.whenReady(),
// stopped in app.on('before-quit'). The bridge writes the chosen port
// to userData/python-port.json so the http-client (and any future
// standalone consumer) can find it.
let pythonBridge = null;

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

  // 4. Register IPC handlers. The settings window is a lazy singleton —
  //    we pass a factory that constructs it on first open() and returns
  //    the same instance thereafter. The factory closes over `petWindow`
  //    so the popover can anchor to the pet's current screen position.
  //    assetsRoot is resolved relative to the app path inside ipc.js.
  registerIpcHandlers({
    settingsStore,
    petWindow,
    getSettingsWindow: () => {
      if (!settingsWindow || settingsWindow.win.isDestroyed()) {
        settingsWindow = new SettingsWindow({
          getPetPos: () => {
            if (!petWindow || !petWindow.win || petWindow.win.isDestroyed()) {
              return null;
            }
            const [x, y] = petWindow.win.getPosition();
            return [x, y];
          },
        });
      }
      return settingsWindow;
    },
    // v4: popover windows. Same getPetPos helper as Settings
    // so all three popovers anchor to the live pet position
    // (which may have moved since the last open).
    getQuestsWindow: () => {
      if (!questsWindow || questsWindow.win.isDestroyed()) {
        questsWindow = new QuestsWindow({
          getPetPos: () => {
            if (!petWindow || !petWindow.win || petWindow.win.isDestroyed()) {
              return null;
            }
            const [x, y] = petWindow.win.getPosition();
            return [x, y];
          },
        });
      }
      return questsWindow;
    },
    getXpWindow: () => {
      if (!xpWindow || xpWindow.win.isDestroyed()) {
        xpWindow = new XpWindow({
          getPetPos: () => {
            if (!petWindow || !petWindow.win || petWindow.win.isDestroyed()) {
              return null;
            }
            const [x, y] = petWindow.win.getPosition();
            return [x, y];
          },
        });
      }
      return xpWindow;
    },
    assetsRoot: 'assets/expressions',
    quitApp,
    pythonStatus,
  });

  // 5. On macOS, hide the default menu bar — we'll add a custom one in M5.
  //    For M1, leaving the default menu is fine; it has File > Quit which
  //    the user can use.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(null);
  }

  // NOTE: petWindow is already shown via showInactive() in the PetWindow
  // constructor. Calling show() here would steal focus and cause NSWorkspace
  // to return the wrong frontmost app. Left here commented for reference.
  // petWindow.show();

  // 6. Start the v2 Python backend. We don't block petWindow.show() on
  //    this — the pet is fully functional without Python (it just stays
  //    on the idle expression). If the bridge fails to start (e.g. a
  //    missing dep), we log and continue; v2's polling will fail at
  //    request time and show the degraded state in the renderer.
  //
  //    M3.1: pass HUNTER_USER_DATA_DIR so the python child opens the
  //    SQLite DB in the same userData dir as settings.json (which is
  //    where the user expects persistent app data to live). Without
  //    this, the python child would fall back to ~/.hunter-system —
  //    fine for standalone runs, but separate from the Electron app's
  //    data when both exist on the same machine.
  pythonBridge = new PythonBridge({
    pythonPath: resolvePythonPath(),
    mainPath: path.join(app.getAppPath(), 'python', 'main.py'),
    userDataDir: app.getPath('userData'),
    onEvent: (event) => {
      // Bridge events are visible in the main-process console. v2's
      // polling layer (M2.3) will also surface failures to the renderer
      // via http-client errors; this is just the main-process breadcrumb.
      if (event.type === 'ready') {
        // Initialize the python-status singleton now that the bridge
        // has the port. The HttpClient is constructed lazily here so
        // the pet window doesn't pay any cost for the python backend
        // beyond the bridge spawn. M2.2/M3.x will call getClient() on
        // the singleton to talk to the backend.
        pythonStatus.init({
          port: event.detail.port,
          portFile: path.join(app.getPath('userData'), 'python-port.json'),
        });
        console.log(`[main] python backend ready on port ${event.detail.port}`);
      } else if (event.type === 'error') {
        console.warn('[main] python backend error:', event.detail?.message || event.detail);
      } else if (event.type === 'exit') {
        console.warn(`[main] python backend exited (code=${event.detail?.code}, signal=${event.detail?.signal})`);
      }
    },
  });
  // We intentionally don't await this — a slow Python start shouldn't
  // delay the pet showing. The renderer can poll /health once the bridge
  // fires 'ready'. If start() rejects, the next IPC call will surface
  // the error.
  //
  // M3.1: the spawn() inside PythonBridge.start() inherits process.env;
  // we want to inject HUNTER_USER_DATA_DIR specifically so python
  // opens its DB in our userData dir. python-bridge.js doesn't know
  // about M3.1's DB path. The cleanest fix: monkey-patch the env
  // before start() runs by spawning with custom env… but PythonBridge
  // doesn't expose that. Workaround: pass via process.env here and
  // have python-bridge.js include it in `env = { ...process.env }`.
  // For M3.1 we set it on the parent process so the inherited value
  // is correct; future milestones can move this into a proper
  // PythonBridge option if more env vars appear.
  process.env.HUNTER_USER_DATA_DIR = app.getPath('userData');
  pythonBridge.start().catch((err) => {
    console.warn('[main] python bridge failed to start:', err.message);
  });
});

// Flag set to true once the Python backend has been stopped during the
// current quit cycle. before-quit uses it to avoid re-entering the
// stop() path on the second app.quit() call (see below).
let pythonBridgeStopped = false;

app.on('before-quit', async (event) => {
  // Stop the Python backend before Electron exits. The bridge sends
  // SIGTERM; the child gets a 500ms grace window before we move on.
  //
  // Why a re-quit dance: app.on('before-quit') is sync; if we just
  // await stop() here, Electron's teardown races with us. The reliable
  // pattern is to preventDefault on the first quit, do async work, then
  // call app.quit() again with the flag set so the handler is a no-op
  // the second time around.
  if (!pythonBridge || pythonBridgeStopped) return;
  event.preventDefault();
  pythonBridgeStopped = true;
  try {
    await pythonBridge.stop();
  } catch (err) {
    console.warn('[main] python bridge stop failed:', err.message);
  }
  pythonBridge = null;
  app.quit();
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
