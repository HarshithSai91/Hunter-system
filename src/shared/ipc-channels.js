/**
 * IPC channel name constants.
 *
 * Both the main process (which registers handlers) and the renderer (which
 * calls them via the preload bridge) import from this file. Defining channel
 * names in one place means a typo can't silently break communication.
 *
 * Naming convention: <domain>:<action> — e.g. "settings:get".
 */

const IPC = {
  // Settings (read/write the JSON file in userData)
  SETTINGS_GET:    'settings:get',    // renderer asks for current settings
  SETTINGS_UPDATE: 'settings:update', // renderer pushes a partial update

  // Broadcast (main -> all renderers) fired after a successful SETTINGS_UPDATE.
  // Payload is the full new settings object. The pet renderer uses this to
  // live-update its polling cadence without a restart (M2.4b). Other future
  // settings-driven UI (per-app override lists in M2.4c) will subscribe too.
  SETTINGS_CHANGED: 'settings:changed',

  // Window control
  WINDOW_MOVE:      'window:move',       // renderer absolute move (x, y)
  WINDOW_MOVE_BY:   'window:move-by',    // renderer relative drag (dx, dy)
  WINDOW_HIDE:      'window:hide',       // context menu -> Hide
  WINDOW_SHOW:      'window:show',       // tray or context menu -> Show
  WINDOW_RESET_POS: 'window:reset-pos',  // settings -> Reset Position
  WINDOW_QUIT:      'window:quit',       // context menu -> Quit
  WINDOW_OPEN_SETTINGS: 'window:open-settings',

  // v4 popovers: daily-quests and XP rank-progression as
  // separate frameless windows (mirrors the Settings window's
  // popover pattern). Lazy-instantiated by main, single-instance
  // for the life of the app. Context-menu items "Show Quests"
  // and "Show XP Details" fire these instead of toggling in-pet
  // overlays.
  WINDOW_OPEN_QUESTS: 'window:open-quests',
  WINDOW_OPEN_XP:     'window:open-xp',

  // Expression / animation (renderer-internal for v1, but the channel exists
  // so main can request a state change later without refactoring)
  EXPRESSION_SET:   'expression:set',

  // Asset bundle: renderer asks main for the set of expressions + their
  // base64 frames. We ship these over IPC rather than reading the assets
  // dir from preload because Electron's sandboxed renderer cannot require
  // 'fs'/'path'. Main has full Node access and does the read.
  EXPRESSIONS_GET:  'expressions:get',

  // v2 monitoring: renderer polls the python backend's /state snapshot.
  // Pull, not push — the renderer is the source of truth for cadence
  // (M2.3 D1). Main-process handler in ipc.js calls
  // pythonStatus.getClient().getJson('/state').
  //
  // Contract (M2.4a): the handler NEVER throws. On backend failure it
  // returns a synthetic state with `offline: true` plus a `reason`
  // string from offline-detector.js, so the renderer can show a
  // dedicated "offline" expression instead of silently freezing.
  STATE_GET:        'state:get',

  // v3 progress: renderer polls the python backend's /progress snapshot
  // (XP, rank, totalFocusedMinutes, rank table). Same pull contract as
  // STATE_GET — main is the proxy, python is the source of truth.
  //
  // Contract (M3.2): same never-throws behavior as STATE_GET. On
  // backend failure the handler returns { offline: true, reason, ...
  // zero fields }, mirroring STATE_GET's degraded shape so the
  // renderer can branch on `offline` uniformly.
  PROGRESS_GET:     'progress:get',

  // v3 daily quests: renderer polls the python backend's /quests
  // snapshot (today's date, today's focused minutes, quest rows with
  // completion status). Same pull contract as STATE_GET / PROGRESS_GET.
  //
  // Polled on the same 5s cadence as /state (piggybacked inside
  // pet.js:pollOnce). M3.4 — the response also feeds the main-process
  // QuestTracker, which diffs the completed-ID set and broadcasts
  // EXPRESSION_SET('quest-complete') for any newly-completed quest.
  //
  // Contract (M3.4): same never-throws behavior. On backend failure
  // the handler returns { offline: true, reason, ..., todayMinutes: 0,
  // quests: [] }.
  QUESTS_GET:       'quests:get',

  // v3 Reset XP (M3.6): settings renderer calls this to wipe the
  // sessions + daily_quests tables and return the user to rank E
  // with 0 XP. Request/response (handle/invoke) because the
  // renderer needs to know success/failure to decide whether to
  // close the settings window and to show an inline error.
  //
  // Python endpoint: POST /progress/reset.
  //
  // Contract: never throws. On backend failure the handler returns
  // { ok: false, error: <reason> } where reason is one of the
  // classifyError() return values (e.g. 'python-not-ready',
  // 'http-error', etc.). The python-side 503 path (db_conn is
  // None) becomes 'http-error' here.
  PROGRESS_RESET:   'progress:reset',

  // v4 Focus timer (user-declared focus blocks). The timer state
  // lives entirely in main (a Node setInterval — never throttled by
  // Chromium in the unfocused pet window). The renderer is a thin
  // display layer that asks for the current state and listens for
  // tick/done broadcasts.
  //
  // TIMER_GET — renderer pulls the current state. Used on
  //   renderer reload to resync without a fresh start.
  //
  // TIMER_START — args: { durationMinutes }. The handler clamps
  //   to 1..480 and replaces any in-flight timer (last write wins).
  //
  // TIMER_STOP — user cancels. The interval is cleared, no XP is
  //   granted, the broadcast fires once with the final remainingMs.
  //
  // TIMER_TICK — main → renderer broadcast at 1Hz while a timer
  //   is running. Payload: { durationMs, remainingMs, startedAt }.
  //   The renderer never computes time itself — it only renders
  //   whatever the tracker just said, so a renderer pause/reload
  //   resyncs via TIMER_GET.
  //
  // TIMER_DONE — main → renderer one-shot broadcast when the
  //   countdown reaches 0. Payload: { durationMinutes,
  //   xpGranted, offline }. The IPC handler also fires
  //   EXPRESSION_SET('happy') at the same moment so the pet
  //   plays the existing transient mechanism.
  //
  // Contract: TIMER_GET / TIMER_START / TIMER_STOP never throw.
  // On python-side grant failure (xpGranted=false) the timer
  // still completes locally — the user always gets the
  // celebration; only the persistent reward is skipped.
  TIMER_GET:        'timer:get',
  TIMER_START:      'timer:start',
  TIMER_STOP:       'timer:stop',
  TIMER_TICK:       'timer:tick',
  TIMER_DONE:       'timer:done',
};

module.exports = IPC;
