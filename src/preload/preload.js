/**
 * preload.js
 *
 * Runs in a privileged context before the pet.html loads. It exposes a
 * minimal, typed API to the renderer via contextBridge. The renderer can
 * only do what we explicitly expose here — nothing more.
 *
 * Think of this as the public surface of the main process. If a function
 * isn't on `window.hunter`, the renderer can't call it.
 *
 * The renderer never has access to `require`, `process`, `fs`, `ipcRenderer`,
 * or any Node API. The bridge is the only door in.
 *
 * Asset bundle: this script does NOT read assets/expressions/ directly.
 * In Electron's sandboxed renderer (sandbox: true in window.js), preload
 * can only require a tiny allow-list of modules. `fs` and `path` are not
 * on it. So we expose a `getExpressions()` method that IPC-fetches the
 * bundle from the main process on demand. Main has full Node access and
 * does the actual directory walk.
 */

const { contextBridge, ipcRenderer } = require('electron');

/*
 * IPC channel names. These are duplicated from src/shared/ipc-channels.js.
 *
 * Why duplicated: this script runs as a *sandboxed* preload (sandbox: true
 * in window.js). Sandboxed preload can only require from a tiny built-in
 * allow-list: electron, events, timers, url, os. It CANNOT require a
 * sibling file in the project. The shared module has to be loaded by
 * main.js, which has full Node access.
 *
 * If you change a channel name here, also change it in the shared
 * channels file. The two must stay in sync; if they drift, the renderer
 * calls a channel the main process never registered, and the call
 * silently no-ops or errors depending on the IPC direction.
 *
 * NOTE: keep the literal require path out of this comment. The Electron
 * sandbox bundler statically scans for require() calls and will treat a
 * string match in a comment as a real dependency, breaking the build.
 */
const IPC = {
  SETTINGS_GET:           'settings:get',
  SETTINGS_UPDATE:        'settings:update',
  SETTINGS_CHANGED:       'settings:changed',
  WINDOW_MOVE:            'window:move',
  WINDOW_MOVE_BY:         'window:move-by',
  WINDOW_HIDE:            'window:hide',
  WINDOW_SHOW:            'window:show',
  WINDOW_RESET_POS:       'window:reset-pos',
  WINDOW_QUIT:            'window:quit',
  WINDOW_OPEN_SETTINGS:   'window:open-settings',
  EXPRESSION_SET:         'expression:set',
  EXPRESSIONS_GET:        'expressions:get',
  STATE_GET:              'state:get',
  PROGRESS_GET:           'progress:get',  // M3.2 — XP / rank / totalFocusedMinutes
  PROGRESS_RESET:         'progress:reset', // M3.6 — wipe XP / sessions / quests
  QUESTS_GET:             'quests:get',    // M3.4 — daily quests snapshot
};

contextBridge.exposeInMainWorld('hunter', {
  // --- assets / expressions --------------------------------------------
  /**
   * Returns a Promise<{ [name]: { frames, frameDurationMs, loop, label } }>.
   * The bundle is built once at app startup in main and cached; this
   * call is cheap (an IPC round-trip + a structured-clone of the cache).
   */
  getExpressions: () => ipcRenderer.invoke(IPC.EXPRESSIONS_GET),

  // --- settings ----------------------------------------------------------
  settings: {
    /** Returns the full settings object. */
    get: () => ipcRenderer.invoke(IPC.SETTINGS_GET),

    /**
     * Patch and persist settings. Only the keys you pass are updated;
     * others are preserved. Returns the new full settings object.
     * @param {object} patch
     */
    update: (patch) => ipcRenderer.invoke(IPC.SETTINGS_UPDATE, patch),

    /**
     * Subscribe to settings changes broadcast by main. The handler
     * receives the full new settings object every time any renderer
     * (typically the settings popover) commits a SETTINGS_UPDATE.
     *
     * Used by the pet renderer (M2.4b) to live-update its polling
     * cadence when the user drags the cadence slider. Also used by any
     * future settings-driven UI (M2.4c per-app override lists).
     *
     * Returns an unsubscribe function.
     */
    onChanged: (cb) => {
      const listener = (_event, newSettings) => cb(newSettings);
      ipcRenderer.on(IPC.SETTINGS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.SETTINGS_CHANGED, listener);
    },
  },

  // --- v2 monitoring ------------------------------------------------------
  state: {
    /**
     * Pull the current productivity snapshot from the python backend.
     * Resolves to { frontmostApp, isCoding, idleSeconds, isDistracted, at }
     * on success. Rejects with an Error on any failure (python not ready,
     * timeout, http error, etc.) — callers should treat a rejected promise
     * as "no data this tick" and keep the current expression.
     */
    get: () => ipcRenderer.invoke(IPC.STATE_GET),
  },

  // --- v3 progress (M3.2) -------------------------------------------------
  progress: {
    /**
     * Pull the XP / rank / totalFocusedMinutes snapshot from the python
     * backend. Resolves to { xp, rank, rankIndex, xpInRank, xpForRank,
     * xpToNext, totalFocusedMinutes, ranks, at } on success. On backend
     * failure, returns a synthetic payload with { offline: true, ...
     * zero fields } — never rejects.
     *
     * Cadence is renderer-controlled (TBD in M3.5). Mirror of state.get()
     * for the gamification layer.
     */
    get: () => ipcRenderer.invoke(IPC.PROGRESS_GET),

    /**
     * M3.6: wipe all XP-bearing data. Resolves to { ok: true } on
     * success. On failure, resolves to { ok: false, error: <reason> }
     * where reason is one of classifyError()'s return values
     * (e.g. 'python-not-ready', 'http-error'). Never rejects.
     *
     * The handler in main also resets the in-process RankTracker
     * and QuestTracker on success, so the next /progress / /quests
     * poll re-seeds cleanly instead of firing phantom transitions.
     */
    reset: () => ipcRenderer.invoke(IPC.PROGRESS_RESET),
  },

  // --- v3 daily quests (M3.4) ---------------------------------------------
  quests: {
    /**
     * Pull today's daily-quests snapshot from the python backend.
     * Resolves to { date, todayMinutes, quests: [{id, title,
     * targetMinutes, rewardXp, completed, completedAt}, ...], at }
     * on success. On backend failure, returns a synthetic payload with
     * { offline: true, ..., todayMinutes: 0, quests: [] } — never
     * rejects.
     *
     * Polled on the same 5s cadence as state.get() (piggybacked
     * inside the renderer's pollOnce). The main-process QuestTracker
     * observes each response and broadcasts EXPRESSION_SET
     * 'quest-complete' for any newly-completed quest, which the
     * renderer plays as a 3s transient.
     */
    get: () => ipcRenderer.invoke(IPC.QUESTS_GET),
  },

  // --- window control ----------------------------------------------------
  window: {
    /** Move the pet window to absolute (x, y) in screen coordinates. */
    moveTo: (x, y) => ipcRenderer.send(IPC.WINDOW_MOVE, x, y),

    /**
     * Move the pet window by a relative (dx, dy) delta. Used during dragging
     * — the renderer doesn't need to know the window's current position.
     */
    moveBy: (dx, dy) => ipcRenderer.send(IPC.WINDOW_MOVE_BY, dx, dy),

    hide:        () => ipcRenderer.send(IPC.WINDOW_HIDE),
    show:        () => ipcRenderer.send(IPC.WINDOW_SHOW),
    resetPos:    () => ipcRenderer.send(IPC.WINDOW_RESET_POS),
    openSettings: () => ipcRenderer.send(IPC.WINDOW_OPEN_SETTINGS),
    quit:        () => ipcRenderer.send(IPC.WINDOW_QUIT),

    /**
     * Subscribe to a request from the main process to change the pet's
     * expression. v1 has nothing that fires this, but v2+ (when monitoring
     * detects distractions) will.
     *
     * Returns an unsubscribe function.
     */
    onExpressionRequest: (cb) => {
      const listener = (_event, expression) => cb(expression);
      ipcRenderer.on(IPC.EXPRESSION_SET, listener);
      return () => ipcRenderer.removeListener(IPC.EXPRESSION_SET, listener);
    },
  },

  // --- version (handy for debugging, used in dev tools only) -----------
  env: {
    platform: process.platform,
    versions: {
      electron: process.versions.electron,
      chrome:   process.versions.chrome,
      node:     process.versions.node,
    },
  },
});
