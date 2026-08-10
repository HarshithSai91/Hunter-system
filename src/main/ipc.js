/**
 * ipc.js
 *
 * Registers all main-process IPC handlers in one place. The renderer talks
 * to us through the preload bridge (see src/preload/preload.js) using the
 * channel names in src/shared/ipc-channels.js.
 *
 * Why a single file for all handlers? Easier to scan "what can the renderer
 * ask for?" and easier to add a new handler — open one file, add one block.
 */

const { ipcMain, app } = require('electron');
const path = require('path');
const IPC = require('../shared/ipc-channels.js');
const { loadAllExpressions } = require('./asset-loader.js');
const { getFrontmostApp } = require('./frontmost-app.js');
const {
  CODING_BUNDLE_IDS,
  DISTRACTOR_BUNDLE_IDS,
  CODING_IDLE_THRESHOLD_SECONDS,
  DISTRACTOR_IDLE_THRESHOLD_SECONDS,
} = require('./detector-lists.js');

/**
 * @param {object} ctx
 * @param {import('./settings-store').SettingsStore} ctx.settingsStore
 * @param {import('./window').PetWindow} ctx.petWindow
 * @param {() => import('./settings-window').SettingsWindow} ctx.getSettingsWindow
 *        Lazy factory: invoked the first time the renderer asks to open
 *        settings. Returns the same SettingsWindow instance on subsequent
 *        calls. The settings window is not constructed at app startup —
 *        we don't pay its cost until the user actually clicks "Settings".
 * @param {string} ctx.assetsRoot  absolute path to the assets/expressions folder
 * @param {() => void} ctx.quitApp
 * @param {import('./python-status').PythonStatus} ctx.pythonStatus
 *        Singleton wrapper around the HttpClient. The STATE_GET handler
 *        calls .getClient().getJson('/state') on it. If the bridge never
 *        reached 'ready', .getClient() throws PythonNotReadyError — we
 *        log and re-throw so the renderer sees a meaningful error.
 */
function registerIpcHandlers({ settingsStore, petWindow, getSettingsWindow, assetsRoot, quitApp, pythonStatus }) {
  // Load expressions once at startup and cache. The renderer will fetch
  // this bundle over IPC. We resolve the path relative to the project
  // root unless an absolute path was passed in.
  const resolvedAssetsRoot = path.isAbsolute(assetsRoot)
    ? assetsRoot
    : path.join(app.getAppPath(), assetsRoot);
  const EXPRESSIONS = loadAllExpressions(resolvedAssetsRoot);
  console.log(`[ipc] loaded ${Object.keys(EXPRESSIONS).length} expressions from ${resolvedAssetsRoot}`);

  // ------------------------------------------------------ asset bundle
  ipcMain.handle(IPC.EXPRESSIONS_GET, () => EXPRESSIONS);

  // ------------------------------------------------------ settings
  ipcMain.handle(IPC.SETTINGS_GET, () => {
    return settingsStore.read();
  });

  ipcMain.handle(IPC.SETTINGS_UPDATE, (_event, patch) => {
    const next = settingsStore.update(patch);

    // Side effects: any window-affecting setting must be applied live.
    if (patch && patch.window) {
      if (typeof patch.window.opacity === 'number') {
        petWindow.setOpacity(patch.window.opacity);
      }
      // x/y are saved for next launch; we don't move the live window
      // mid-drag (that would be a feedback loop). resetPosition is
      // explicit via its own channel.
    }
    return next;
  });

  // ------------------------------------------------------ window control
  ipcMain.on(IPC.WINDOW_MOVE, (_event, x, y) => {
    petWindow.moveTo(x, y);
  });

  ipcMain.on(IPC.WINDOW_MOVE_BY, (_event, dx, dy) => {
    petWindow.moveBy(dx, dy);
  });

  ipcMain.on(IPC.WINDOW_HIDE, () => {
    petWindow.hide();
  });

  ipcMain.on(IPC.WINDOW_SHOW, () => {
    petWindow.show();
  });

  ipcMain.on(IPC.WINDOW_RESET_POS, () => {
    petWindow.resetPosition();
  });

  ipcMain.on(IPC.WINDOW_OPEN_SETTINGS, () => {
    // Lazy: first call constructs the SettingsWindow (and its BrowserWindow,
    // preload, etc); subsequent calls just open() the existing one.
    // settings-window.js:open() is idempotent — if already visible, it
    // just refocuses. So this handler is safe to spam.
    if (typeof getSettingsWindow === 'function') {
      getSettingsWindow().open();
    }
  });

  ipcMain.on(IPC.WINDOW_QUIT, () => {
    quitApp();
  });

  // ------------------------------------------------------ expression
  // For v1 the renderer manages expressions locally. We register the channel
  // so v2+ can request an expression change from main (e.g. "you opened
  // YouTube, switch to ANGRY").
  ipcMain.on(IPC.EXPRESSION_SET, (_event, expression) => {
    // Forward to the pet window's webContents. The renderer attaches a
    // listener via the preload bridge.
    if (petWindow && petWindow.win && !petWindow.win.isDestroyed()) {
      petWindow.win.webContents.send(IPC.EXPRESSION_SET, expression);
    }
  });

  // ------------------------------------------------------ v2 monitoring
  // Pull-based: the renderer calls invoke('state:get') on its 5s polling
  // timer. We forward to the python backend and re-throw on failure so
  // the renderer can detect "no data" and keep the current expression.
  //
  // Why re-throw instead of returning { error: 'not-ready' }: the renderer's
  // try/catch around hunter.state.get() is the natural place to handle
  // failure. A typed error envelope would force the renderer to also
  // check the response shape. One way or the other — we picked re-throw.
  ipcMain.handle(IPC.STATE_GET, async () => {
    let client;
    try {
      client = pythonStatus.getClient();
    } catch (err) {
      // pythonStatus.getClient() throws PythonNotReadyError if the bridge
      // never reached 'ready'. Common during the first ~200ms-2s after app
      // start (Flask cold start). Renderer treats this as "no data."
      console.warn('[main] state:get python backend not ready:', err.message);
      throw err;
    }
    let result;
    try {
      result = await client.getJson('/state');
    } catch (err) {
      // TimeoutError, HttpError, ECONNREFUSED — python started but died, or
      // the bridge is mid-restart. Same renderer treatment as not-ready:
      // log once and re-throw.
      console.warn(`[main] state:get ${err.name || 'error'}:`, err.message);
      throw err;
    }

    // Override frontmostApp with a live NSWorkspace query from the main
    // process. The Electron-spawned python child's NSWorkspace sometimes
    // returns a stale value because macOS attributes focus to the python
    // child based on what was frontmost when it was spawned. The main
    // process runs as a regular user app and tracks live focus correctly.
    // Recompute isCoding/isDistracted against the fresh bundle ID so the
    // renderer's stateToExpression sees consistent values.
    const liveApp = await getFrontmostApp();
    if (liveApp && (liveApp.bundleId || liveApp.name)) {
      const idle = typeof result.idleSeconds === 'number' ? result.idleSeconds : 0;
      result = {
        ...result,
        frontmostApp: liveApp,
        isCoding: (liveApp.bundleId && CODING_BUNDLE_IDS.has(liveApp.bundleId) && idle < CODING_IDLE_THRESHOLD_SECONDS),
        isDistracted: (liveApp.bundleId && DISTRACTOR_BUNDLE_IDS.has(liveApp.bundleId) && idle < DISTRACTOR_IDLE_THRESHOLD_SECONDS),
      };
    }
    return result;
  });
}

module.exports = { registerIpcHandlers };
