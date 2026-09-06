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

const { ipcMain, app, BrowserWindow } = require('electron');
const path = require('path');
const IPC = require('../shared/ipc-channels.js');
const { loadAllExpressions } = require('./asset-loader.js');
const { getFrontmostApp } = require('./frontmost-app.js');
const {
  getCodingIds,
  getDistractorIds,
  CODING_IDLE_THRESHOLD_SECONDS,
  DISTRACTOR_IDLE_THRESHOLD_SECONDS,
} = require('./detector-lists.js');
const { classifyError } = require('./offline-detector.js');
const { RankTracker } = require('./rank-tracker.js');
const { QuestTracker } = require('./quest-tracker.js');

// M3.3: rank-up detection cadence lives in main, not the renderer.
// Chromium throttles (or pauses) setInterval timers in windows that
// aren't focused — and our pet window is `showInactive()` by design
// (M2.3 fix). The renderer's 30s setInterval would fire 0 or 1 times
// before the user focuses the pet. So main owns the poll loop. Main
// is a regular Node process and is never throttled.
//
// 30s is rare enough that one timer per Electron app is cheap. The
// tracker ignores offline payloads, so a python outage doesn't fire
// false transitions.
const PROGRESS_POLL_INTERVAL_MS = 30_000;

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

    // Broadcast (M2.4b): every successful update notifies every other
    // renderer of the new full settings. The pet renderer subscribes to
    // live-update its polling cadence; future renderers (M2.4c override
    // lists) will subscribe too. We broadcast the full settings object
    // — payload is tiny (~100 bytes) and removes the need for each
    // subscriber to track deltas.
    broadcastSettingsChanged(next);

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
  // timer. We forward to the python backend and on failure return a
  // synthetic state with `offline: true` so the renderer can show a
  // dedicated "offline" expression instead of silently freezing.
  //
  // M2.4a contract change (vs M2.3): this handler used to re-throw on
  // any failure, leaving the renderer to keep its previous expression.
  // That hid a real failure mode — if Flask is down, the user had no
  // way to tell. Returning `{offline: true, reason, ...zero fields}`
  // lets the renderer branch on a single boolean, just like it would
  // branch on isCoding / isDistracted. The renderer's pollOnce stays
  // linear: one state → one expression, no separate error path.
  //
  // We still log the original error in main so debugging is possible
  // without re-running with renderer devtools open.
  ipcMain.handle(IPC.STATE_GET, async () => {
    let client;
    try {
      client = pythonStatus.getClient();
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] state:get offline (${reason}):`, err.message);
      return offlineState(reason);
    }
    let result;
    try {
      result = await client.getJson('/state');
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] state:get offline (${reason}):`, err.message);
      return offlineState(reason);
    }

    // Override frontmostApp with a live NSWorkspace query from the main
    // process. The Electron-spawned python child's NSWorkspace sometimes
    // returns a stale value because macOS attributes focus to the python
    // child based on what was frontmost when it was spawned. The main
    // process runs as a regular user app and tracks live focus correctly.
    // Recompute isCoding/isDistracted against the fresh bundle ID so the
    // renderer's stateToExpression sees consistent values.
    //
    // M2.4c: isCoding/isDistractor lists now include user-added bundle
    // IDs (settings.monitoring.codingBundleIds / distractorBundleIds).
    // We re-read settings on every poll so changes the user makes in
    // the popover take effect within one poll cycle (default 5s).
    const liveApp = await getFrontmostApp();
    if (liveApp && (liveApp.bundleId || liveApp.name)) {
      const idle = typeof result.idleSeconds === 'number' ? result.idleSeconds : 0;
      const settings = settingsStore.read();
      const codingIds = getCodingIds(settings);
      const distractorIds = getDistractorIds(settings);
      result = {
        ...result,
        frontmostApp: liveApp,
        isCoding: (liveApp.bundleId && codingIds.has(liveApp.bundleId) && idle < CODING_IDLE_THRESHOLD_SECONDS),
        isDistracted: (liveApp.bundleId && distractorIds.has(liveApp.bundleId) && idle < DISTRACTOR_IDLE_THRESHOLD_SECONDS),
      };
    }
    return result;
  });

  // ------------------------------------------------------ v3 progress
  // Pull-based: the renderer calls invoke('progress:get') whenever it
  // needs a fresh snapshot (M3.5 HUD will drive the cadence). Same
  // offline-fallback contract as STATE_GET (M3.2): never throws. On
  // backend failure the handler returns a synthetic payload with
  // `offline: true` plus zero-valued fields, mirroring the /state
  // degraded shape so the renderer can branch on `offline` uniformly.
  //
  // python exposes the actual response in xp.build_progress() which
  // returns { xp, rank, rankIndex, xpInRank, xpForRank, xpToNext,
  // totalFocusedMinutes, ranks, at }. We pass it through as-is.
  //
  // M3.3: rank-up detection lives here, in main, NOT in python (D8).
  // Python is pure math; transition detection is presentation logic.
  // The tracker is process-local + ephemeral — a restart of Electron
  // re-seeds at the current rank, no false rank-up on launch.
  const rankTracker = new RankTracker();
  // M3.4: quest-completion detection lives here, mirroring the
  // RankTracker pattern. The tracker diffs the set of completed
  // quest IDs against the last observation; any new IDs are
  // broadcast as EXPRESSION_SET('quest-complete') so the renderer
  // plays the 3s transient. Multi-quest completions in one poll
  // (e.g. user crosses 1h and 2h in the same focus block) fire
  // one transient per quest; the renderer's playTransient()
  // serializes them so the user sees one celebration at a time.
  const questTracker = new QuestTracker();
  ipcMain.handle(IPC.PROGRESS_GET, async () => {
    let client;
    try {
      client = pythonStatus.getClient();
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] progress:get offline (${reason}):`, err.message);
      return offlineProgress(reason);
    }
    let result;
    try {
      result = await client.getJson('/progress');
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] progress:get offline (${reason}):`, err.message);
      return offlineProgress(reason);
    }
    // Detect rank-up. The tracker ignores offline payloads and seeds
    // silently on first observation, so a brand-new install never
    // sees a phantom rank-up animation. broadcastExpression is
    // fire-and-forget — the renderer still gets the snapshot back
    // instantly, the EXPRESSION_SET message arrives a few ms later.
    const transition = rankTracker.observe(result);
    if (transition) {
      console.log(`[main] rank up: ${transition.from} -> ${transition.to}`);
      broadcastExpression('rank-up');
    }
    return result;
  });

  // M3.6: Reset XP — destructive inverse of /progress. The settings
  // popover calls this when the user confirms a wipe. We hit
  // POST /progress/reset on the python side and, on a successful
  // 200, reset our in-process trackers so the next /progress /
  // /quests poll re-seeds cleanly instead of firing phantom
  // transitions.
  //
  // The two trackers are reset ONLY on success. A python-side
  // failure (503, timeout, ECONNREFUSED) leaves the trackers
  // alone — the DB is unwiped and the user's UI degrades to
  // "stale rank badge for 5s" rather than "tracker crash on
  // the next poll." Mirrors the never-throws contract of
  // STATE_GET / PROGRESS_GET / QUESTS_GET but returns
  // {ok: false, error: <reason>} instead of a synthetic payload —
  // the *read* paths return degraded data; the *write* path
  // returns an error string.
  ipcMain.handle(IPC.PROGRESS_RESET, async () => {
    let client;
    try {
      client = pythonStatus.getClient();
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] progress:reset offline (${reason}):`, err.message);
      return { ok: false, error: reason };
    }
    let result;
    try {
      // null body: postJson sends content-length: 0, content-type:
      // application/json (because body !== undefined). The python
      // route reads no fields from the body, so this is the
      // minimal-cost POST. An empty object would also work.
      result = await client.postJson('/progress/reset', null);
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] progress:reset failed (${reason}):`, err.message);
      return { ok: false, error: reason };
    }
    // The wipe is authoritative. Reset our in-process trackers so
    // they don't fire phantom transitions on the next poll.
    //
    // questTracker.reset() is a CORRECTNESS fix: without it, the
    // next /quests poll inserts 4 fresh quest rows with new IDs,
    // and the tracker would diff all 4 as newly-completed, firing
    // 4 phantom transients in a row. The user would see a
    // 12-second celebration cascade on a clean-slate launch.
    //
    // rankTracker.reset() is SYMMETRY/INSURANCE: downgrades are
    // silent today per rank-tracker.js:102-107, so the existing
    // code already produces the correct behavior (no animation,
    // bar updates on next render). We call reset() anyway so the
    // in-process state matches the wiped DB exactly — symmetry
    // with questTracker.reset() and insurance against future
    // tracker changes.
    rankTracker.reset();
    questTracker.reset();
    console.log('[main] progress:reset: wiped sessions + daily_quests, trackers re-seeded');
    return { ok: true };
  });

  // M3.3: main owns the progress polling loop (NOT the renderer).
  // Reason: the pet window is `showInactive()` (M2.3 fix), which
  // means Chromium throttles setInterval in it. Renderer-driven
  // 30s polls would fire 0–1 times before the user focuses the
  // pet. Main is a regular Node process and is never throttled.
  //
  // M3.5 will move this loop into a more general "session tick"
  // (or the dashboard scheduler) once the HUD adds per-frame
  // needs. For M3.3, one timer is enough.
  let progressPollId = null;
  async function pollProgressOnce() {
    let client;
    try {
      client = pythonStatus.getClient();
    } catch (_err) {
      return; // python not ready — tracker filters out the synthetic anyway
    }
    let result;
    try {
      result = await client.getJson('/progress');
    } catch (_err) {
      return; // same — offline
    }
    const transition = rankTracker.observe(result);
    if (transition) {
      console.log(`[main] rank up: ${transition.from} -> ${transition.to}`);
      broadcastExpression('rank-up');
    }
  }
  // Seed the tracker once at boot (with a tiny delay so python is
  // likely up), then start the 30s interval.
  setTimeout(() => {
    pollProgressOnce();
    progressPollId = setInterval(pollProgressOnce, PROGRESS_POLL_INTERVAL_MS);
  }, 3_000);

  // Cleanup hook for app quit. Not strictly required (Electron tears
  // down on exit) but cheap insurance against dev-time confusion.
  app.on('will-quit', () => {
    if (progressPollId) {
      clearInterval(progressPollId);
      progressPollId = null;
    }
  });

  // ------------------------------------------------------ v3 daily quests (M3.4)
  // Pull-based: the renderer calls invoke('quests:get') on the same 5s
  // cadence as /state (piggybacked inside pet.js:pollOnce). Same
  // offline-fallback contract as STATE_GET / PROGRESS_GET: never throws.
  // On backend failure the handler returns the synthetic payload
  // quests.offline_quests_snapshot() composes in python — mirrored in
  // offlineQuests() below.
  //
  // M3.4: completion detection lives here, in main. We diff the
  // returned completed-ID set against the tracker's last observation;
  // any newly-completed quests are broadcast as
  // EXPRESSION_SET('quest-complete') so the renderer plays the 3s
  // transient. broadcastExpression is fire-and-forget — the renderer
  // still gets the snapshot back instantly, the EXPRESSION_SET message
  // arrives a few ms later.
  ipcMain.handle(IPC.QUESTS_GET, async () => {
    let client;
    try {
      client = pythonStatus.getClient();
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] quests:get offline (${reason}):`, err.message);
      return offlineQuests(reason);
    }
    let result;
    try {
      result = await client.getJson('/quests');
    } catch (err) {
      const reason = classifyError(err);
      console.warn(`[main] quests:get offline (${reason}):`, err.message);
      return offlineQuests(reason);
    }
    // Detect newly-completed quests. The tracker seeds silently on
    // first observation, so a brand-new install never sees a phantom
    // celebration. Each returned transition is one quest that
    // completed since the last poll.
    const transitions = questTracker.observe(result);
    for (const t of transitions) {
      console.log(`[main] quest complete: #${t.id} "${t.title}" (+${t.rewardXp} XP)`);
      broadcastExpression('quest-complete');
    }
    return result;
  });
}

/**
 * Build a synthetic state payload for the renderer when the python
 * backend is unreachable. Shape mirrors the /state JSON response:
 *   { offline: true, reason, frontmostApp: {null,null}, isCoding: false,
 *     isDistracted: false, idleSeconds: 0, at: <now iso> }
 *
 * `at` is stamped fresh every call so the renderer could in the future
 * surface "last seen online <N>s ago" without needing a separate clock.
 *
 * @param {string} reason  one of classifyError's return values
 * @returns {object}
 */
function offlineState(reason) {
  return {
    offline: true,
    reason,
    frontmostApp: { bundleId: null, name: null },
    isCoding: false,
    isDistracted: false,
    idleSeconds: 0,
    at: new Date().toISOString(),
  };
}

/**
 * Build a synthetic quests payload for the renderer when the python
 * backend is unreachable. Shape mirrors quests.offline_quests_snapshot()
 * on the python side:
 *   { offline: true, reason, date: <today>, todayMinutes: 0,
 *     quests: [], at: <now iso> }
 *
 * We compute `date` from JS (the python child would do it, but main
 * runs the same machine in the same timezone — using JS keeps the
 * value consistent with the renderer and avoids needing a fallback
 * `date` from python). `at` is stamped fresh every call.
 *
 * @param {string} reason  one of classifyError's return values
 * @returns {object}
 */
function offlineQuests(reason) {
  const now = new Date();
  // YYYY-MM-DD in the user's local timezone. Matches python's
  // date.today().isoformat() — both rely on the system timezone.
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return {
    offline: true,
    reason,
    date: `${yyyy}-${mm}-${dd}`,
    todayMinutes: 0,
    quests: [],
    at: now.toISOString(),
  };
}

/**
 * Build a synthetic progress payload for the renderer when the python
 * backend is unreachable. Shape mirrors xp.offline_progress() on the
 * python side:
 *   { offline: true, reason, xp: 0, rank: 'E', rankIndex: 0,
 *     xpInRank: 0, xpForRank: 0, xpToNext: 0, totalFocusedMinutes: 0,
 *     ranks: <empty array>, at: <now iso> }
 *
 * Why duplicate the python shape here instead of importing it: ipc.js
 * runs in Electron's main process (Node) and we don't want to require
 * Python modules from JS. Keeping a mirror shape lets the renderer
 * branch on `offline` the same way it does for /state, without
 * needing the python-side module to be reachable.
 *
 * NOTE: `ranks` is an empty array here — the renderer will keep
 * whatever rank table it last received, which is fine because rank
 * thresholds don't change at runtime (only across milestones).
 *
 * @param {string} reason  one of classifyError's return values
 * @returns {object}
 */
function offlineProgress(reason) {
  return {
    offline: true,
    reason,
    xp: 0,
    rank: 'E',
    rankIndex: 0,
    xpInRank: 0,
    xpForRank: 0,
    xpToNext: 0,
    totalFocusedMinutes: 0,
    ranks: [],
    at: new Date().toISOString(),
  };
}

/**
 * Broadcast a settings change to every BrowserWindow's renderer. Used
 * after a successful SETTINGS_UPDATE so listeners (currently the pet
 * renderer for polling cadence; future subscribers for M2.4c override
 * lists) can re-read their config without polling.
 *
 * We iterate `BrowserWindow.getAllWindows()` rather than tracking
 * listeners in a set: it's simpler, the loop is O(number of windows)
 * which is 2 (pet + settings popover), and the cost of `webContents.send`
 * on a closed window is effectively nil (Electron no-ops).
 *
 * @param {object} settings  the full new settings object
 */
function broadcastSettingsChanged(settings) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed() && win.webContents) {
      win.webContents.send(IPC.SETTINGS_CHANGED, settings);
    }
  }
}

/**
 * Broadcast an EXPRESSION_SET to every BrowserWindow's renderer. Used
 * by M3.3 when the rank tracker detects a transition — the pet window
 * shows the 'rank-up' expression for 3s, then reverts to whatever
 * monitoring says. Other windows (settings) ignore the message.
 *
 * Same pattern as broadcastSettingsChanged: iterate all windows, skip
 * destroyed ones. Synchronous, fire-and-forget.
 *
 * @param {string} name  expression name, e.g. 'rank-up'
 */
function broadcastExpression(name) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win && !win.isDestroyed() && win.webContents) {
      win.webContents.send(IPC.EXPRESSION_SET, name);
    }
  }
}

module.exports = { registerIpcHandlers };
