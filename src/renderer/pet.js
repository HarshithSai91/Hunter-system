/**
 * pet.js — renderer entry point.
 *
 * Runs inside the BrowserWindow's renderer process. The renderer is
 * *sandboxed* — it has no `require`, no Node globals, no direct IPC.
 * The only privileged API it sees is `window.hunter.*`, defined by the
 * preload script (see src/preload/preload.js).
 *
 * What this file is responsible for in V1:
 *   1. Load the set of expressions the preload baked in.
 *   2. Render a frame into the single <img id="pet-frame"> element.
 *   3. Cycle frames on a timer according to the active expression's
 *      `frameDurationMs`.
 *   4. React to drag — switch to the 'walking' expression while the user
 *      is holding the mouse, back to 'idle' on release.
 *   5. React to expression requests from the main process (e.g. when
 *      monitoring in V2 says "you're on YouTube, get angry").
 *   6. Expose a tiny `window.__hunter.setExpression(name)` hook so you can
 *      preview any expression from devtools without needing the V2
 *      monitoring layer.
 *
 * What this file does NOT do (intentionally):
 *   - Persistence. The renderer is stateless. Position save happens in
 *     main, on the `move` event of the BrowserWindow.
 *   - Right-click context menu. That's in M1.2, added next to this file.
 *   - Settings UI. That's M1.3, lives in a separate window.
 */

(async () => {
  'use strict';

  // ---------------------------------------------------------------- helpers

  // Read the bridge the preload set up. We grab it once and cache the
  // reference so we don't pay a property lookup on every animation tick.
  const hunter = window.hunter;
  if (!hunter) {
    // If this ever happens, the preload script didn't run (or ran in the
    // wrong context). It's a build/preload bug, not a runtime condition
    // we can recover from — log and bail.
    console.error('[pet] window.hunter bridge missing; preload did not run');
    return;
  }

  // Cache the only DOM element we touch. `document.getElementById` is
  // fast, but doing it once at startup makes the hot path (animation tick)
  // a single property read.
  const frameEl = document.getElementById('pet-frame');
  if (!frameEl) {
    console.error('[pet] #pet-frame not found in DOM');
    return;
  }

  // We do NOT load expressions here directly. In a sandboxed renderer we
  // can't require('fs') to read the assets dir — and even before the
  // sandbox, going through main keeps the asset-walking logic in one
  // place. The bundle is fetched over IPC inside boot() at the bottom
  // of this file. EXPRESSIONS / EXPRESSION_NAMES / DEFAULT_EXPRESSION
  // are populated there, then setExpression(DEFAULT_EXPRESSION) starts
  // the animation.

  // ---------------------------------------------------------------- state

  // The current expression object and which frame is showing. We keep this
  // in module-local state instead of as a class so the closure-based IIFE
  // pattern matches the rest of the file.
  let current = {
    name: null,   // 'idle' / 'walking' / ...
    frames: [],
    durationMs: 200,
    loop: true,
    index: 0,
  };

  // Filled in by boot() once the asset bundle is fetched.
  let EXPRESSIONS = {};
  let EXPRESSION_NAMES = [];
  let DEFAULT_EXPRESSION = null;

  // The animation timer. When null, the pet is frozen on its current
  // frame. We always clear before setting a new one — running two timers
  // would double the frame rate.
  let timer = null;

  // ---------------------------------------------------------------- v2 monitoring

  // Polling cadence for /state. M2.4b: was hardcoded 5000ms; now mutable
  // so the settings popover can change it at runtime. Initialized to 5000
  // for the brief window before we read settings — this is fine because
  // the first real poll happens after boot, by which time we've applied
  // the configured value via applyPollInterval().
  let pollIntervalMs = 5000;

  // Clamp helper for pollIntervalMs. Defends against malformed settings
  // (e.g. someone hand-editing settings.json to 0 or 99999999). 1000ms
  // floor = reactive enough; 30000ms ceiling = pet still useful.
  function clampPollInterval(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return 5000;
    return Math.max(1000, Math.min(30000, Math.round(ms)));
  }

  // One-shot flag: log "python not ready" / "lost connection" at most once
  // per session. Without this, the console fills up at 12 lines/minute
  // when the backend is down.
  let backendWarned = false;

  // The setInterval handle for /state polling. null = not running. We
  // pause this during drag and while the document is hidden, then resume
  // (with an immediate poll) on release / visibilitychange.
  let pollTimer = null;

  /**
   * Pure function: map a /state snapshot to one of our expression names.
   *
   * Precedence (M2.3 D4, extended M2.4a):
   *   offline > isDistracted > isCoding > idleSeconds > idle
   *
   * "offline" wins over everything — if the python backend is unreachable,
   * the user must be able to tell, regardless of what /state would have
   * said about their activity. ("offline" was added in M2.4a; before
   * that, a backend failure silently froze the pet on its last
   * expression, which hid a real failure mode from the user.)
   *
   * "isCoding" and "isDistracted" win over idle, so "you're in VS Code but
   * idle for 90s reading docs" stays focused. "You're in Chrome but idle
   * for 90s reading docs" stays angry. Only fully-unclassified + idle
   * falls through to sleeping / idle.
   *
   * @param {object} state  the /state JSON
   * @returns {string}      one of 'offline' | 'angry' | 'focused' | 'sleeping' | 'idle'
   */
  function stateToExpression(state) {
    if (!state) return 'idle';
    if (state.offline) return 'offline';
    if (state.isDistracted) return 'angry';
    if (state.isCoding) return 'focused';
    if (typeof state.idleSeconds === 'number' && state.idleSeconds > 60) return 'sleeping';
    return 'idle';
  }

  /**
   * One poll cycle: ask main for /state, apply it if valid, then
   * piggyback a /quests fetch for the HUD. Returns silently on any
   * error. Logs once when the backend transitions between offline
   * and online so the user (in devtools) can see it.
   *
   * M3.4: the /quests call is added at the end of the same async
   * function. We don't spin a separate setInterval — a single 5s
   * tick per cycle is simpler to reason about and matches the
   * renderer's existing pattern of "one poll, one Promise.all-like
   * chain." The /quests call is best-effort: if it fails, we just
   * don't update the HUD; the existing expression handling is
   * unaffected.
   *
   * @returns {Promise<void>}
   */
  async function pollOnce() {
    if (!hunter.state || typeof hunter.state.get !== 'function') {
      // Bridge not built yet — happens for the first few ms of boot. Skip.
      return;
    }
    let state;
    try {
      state = await hunter.state.get();
    } catch (err) {
      // M2.4a: main's STATE_GET now returns `{offline: true}` instead of
      // throwing on backend failure. Reaching this catch means something
      // more catastrophic — IPC channel itself is broken. Log once.
      if (!backendWarned) {
        const msg = err && err.message ? err.message : String(err);
        console.warn(`[pet] state:get IPC failed: ${msg}`);
        backendWarned = true;
      }
      return;
    }
    if (!state || typeof state !== 'object') {
      if (!backendWarned) {
        console.warn('[pet] state:get returned invalid payload, staying on last expression');
        backendWarned = true;
      }
      return;
    }
    // Transition logging: log once when the backend flips between offline
    // and online, so the user sees the recovery in devtools without the
    // console filling up with the same line every 5s.
    const wasOffline = current.name === 'offline';
    const isOffline = state.offline === true;
    if (wasOffline !== isOffline) {
      if (isOffline) {
        const reason = state.reason || 'unknown';
        console.warn(`[pet] backend offline (${reason}); switching to offline expression`);
      } else {
        console.log('[pet] backend online; resuming monitoring');
      }
      backendWarned = false;
    }
    // M3.3: cache the last known state so a transient (rank-up) can
    // revert to the right expression when its 3s timer ends. Without
    // this, the revert would have to re-poll /state, which is wasteful
    // and racy. The cache is a single object reference — cheap.
    lastKnownState = state;
    const expr = stateToExpression(state);
    // Don't clobber an in-flight transient. If the user just ranked up
    // and 1s later /state returns "isCoding: true", the rank-up
    // animation should keep playing for the remaining 2s. The state
    // update will be applied when the transient reverts.
    if (transientTimer) {
      // Even on a transient-blocked tick, still update the HUD with
      // fresh quest progress — the HUD is a separate visual layer
      // and should not be held hostage by the transient.
      // M3.5: same posture for the XP bar / detail panel.
      pollQuestsOnce();
      pollProgressOnce();
      return;
    }
    setExpression(expr);
    // M3.4: piggyback /quests on the same 5s cadence. This call is
    // best-effort: on failure (IPC layer down, etc.) we just don't
    // update the HUD. We don't await it inline so a slow /quests
    // doesn't delay the next expression update — the awaited
    // /state is the hot path.
    // M3.5: same piggyback for /progress. The bar moves with the
    // same 5s cadence as the quest HUD, so the two stay in sync
    // (a /state tick and a /progress tick are never visibly out
    // of phase for more than one polling interval).
    pollQuestsOnce();
    pollProgressOnce();
  }

  /**
   * One /quests poll + HUD render. Detached from pollOnce so the
   * comment above can call it from two places (the transient
   * branch and the normal branch) without duplication.
   *
   * Failures are silent: the bridge's `quests.get()` is
   * never-rejecting (offline path returns synthetic), so the only
   * way this rejects is a catastrophic IPC failure, which is
   * already logged by the dev hook in M3.5. We swallow the error
   * here to keep pollOnce's contract ("returns silently on any
   * error") intact.
   */
  async function pollQuestsOnce() {
    if (!hunter.quests || typeof hunter.quests.get !== 'function') {
      return; // Bridge not built yet — first few ms of boot.
    }
    let snapshot;
    try {
      snapshot = await hunter.quests.get();
    } catch (_err) {
      // Catastrophic IPC failure. Don't spam the console — the
      // next successful poll will recover.
      return;
    }
    // v4: the in-pet #quest-hud is gone; the daily-quests
    // popover window has its own polling (src/renderer/quests.js).
    // We still poll here for the QuestTracker side-effect (the
    // main-process tracker observes /quests responses for
    // quest-complete events — see src/main/quest-tracker.js).
  }

  /**
   * v4: one /progress poll + XP bar render. The popover window
   * (src/renderer/xp.js) does its own polling for the detail view.
   *
   * We still poll here because (a) the persistent XP bar lives
   * on the pet, and (b) the main-process RankTracker observes
   * /progress responses for rank-up events — both of those
   * effects happen whether or not the in-pet #xp-detail is
   * gone.
   */
  async function pollProgressOnce() {
    if (!hunter.progress || typeof hunter.progress.get !== 'function') {
      return; // Bridge not built yet — first few ms of boot.
    }
    let snapshot;
    try {
      snapshot = await hunter.progress.get();
    } catch (_err) {
      // Catastrophic IPC failure. Don't spam the console — the
      // next successful poll will recover.
      return;
    }
    renderXpBar(snapshot);
  }

  /**
   * Render the /progress snapshot into the persistent XP bar.
   *
   * Always updates the DOM (bar is always visible — no hidden
   * attribute). Three pieces:
   *   1. data-rank attribute → drives the fill color via the six
   *      .xp-bar[data-rank="X"] selectors in pet.css.
   *   2. letter text → the small E/D/C/B/A/S badge on the left.
   *   3. fill width + numeric text → progress within the rank.
   *
   * Defensive against bad payloads: a missing rankIndex falls
   * back to 0 (E), non-numeric XP clamps to 0, a 0 xpForRank
   * (impossible given the rank table, but be defensive) shows
   * 100% fill and "MAX" text. S rank is the only realistic path
   * to xpForRank === 0.
   */
  function renderXpBar(snapshot) {
    if (!xpBarEl) return;
    if (!snapshot || snapshot.offline === true) {
      // Backend unreachable. Same posture as the offline quest
      // HUD: show the default rank (E) with 0% fill and a
      // dimmed "offline" text so the user knows the bar is
      // alive but the backend isn't talking.
      xpBarEl.setAttribute('data-rank', 'E');
      xpBarLetterEl.textContent = 'E';
      xpBarFillEl.style.width = '0%';
      xpBarTextEl.textContent = 'offline';
      return;
    }
    // Defensive rankIndex clamp. Mirror of rank-tracker.js:88-90.
    // Anything outside 0..5 falls back to 0 (E) so a future
    // python regression can't crash the renderer.
    let rankIndex = typeof snapshot.rankIndex === 'number' ? snapshot.rankIndex : 0;
    if (!Number.isInteger(rankIndex) || rankIndex < 0 || rankIndex > 5) rankIndex = 0;
    // Look up the letter from the snapshot's `ranks` table —
    // NOT hardcoded — so any future rank-table changes from
    // python ship through. Fall back to snapshot.rank (the
    // pre-computed field) and finally to 'E' for safety.
    const letter = (Array.isArray(snapshot.ranks) && snapshot.ranks[rankIndex] && snapshot.ranks[rankIndex].name)
      || snapshot.rank
      || 'E';
    // Number(...) coerces, || 0 catches NaN (NaN is falsy), Math.max
    // catches negative values. Same defensive posture as
    // rank-tracker.js for rankIndex.
    const xpInRank = Math.max(0, Number(snapshot.xpInRank) || 0);
    const xpForRank = Math.max(0, Number(snapshot.xpForRank) || 0);
    // xpForRank === 0 means S rank (endgame) — show full bar.
    // The 200ms CSS transition on .xp-bar__fill makes the
    // jump from 99% to 100% on rank-up look intentional.
    const pct = xpForRank > 0 ? Math.min(100, (xpInRank / xpForRank) * 100) : 100;

    xpBarEl.setAttribute('data-rank', letter);
    xpBarLetterEl.textContent = letter;
    xpBarFillEl.style.width = `${pct}%`;
    xpBarTextEl.textContent = xpForRank > 0
      ? `${xpInRank} / ${xpForRank}`
      : 'MAX';
  }

  // v4: the old renderXpDetail() is gone — the in-pet #xp-detail
  // panel was removed. The popover window (src/renderer/xp.js) does
  // the full tier rendering.

  /**
   * Start the polling interval. No-op if already running. Called after
   * boot, after a drag release, and on visibilitychange-to-visible.
   *
   * M2.4b: reads the current `pollIntervalMs` at every call. If the
   * settings broadcast fires while we're paused, applyPollInterval()
   * restarts us with the new interval — see subscribeToSettings().
   */
  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollOnce, pollIntervalMs);
  }

  /**
   * Stop the polling interval. Called on drag start and on
   * visibilitychange-to-hidden. Idempotent.
   */
  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // ---------------------------------------------------------------- core: render

  /**
   * Swap the active expression. Resets the frame index to 0, swaps in the
   * first frame immediately (no fade, no flicker — we just set src), and
   * (re)starts the cycling timer.
   *
   * @param {string} name  one of EXPRESSION_NAMES
   * @returns {boolean}    true if the expression was applied, false if
   *                       the name was unknown (we keep the previous one)
   */
  function setExpression(name) {
    if (!EXPRESSION_NAMES.includes(name)) {
      console.warn(`[pet] unknown expression "${name}"; keeping "${current.name}"`);
      return false;
    }

    const expr = EXPRESSIONS[name];
    current = {
      name,
      frames: expr.frames,
      durationMs: typeof expr.frameDurationMs === 'number' ? expr.frameDurationMs : 200,
      loop: expr.loop !== false,
      index: 0,
    };

    // Show the first frame right away so the user never sees a blank
    // window during the expression change.
    showFrame(0);
    restartTimer();
    return true;
  }

  // ---------------------------------------------------------------- M3.3 transient (rank-up animation)

  // M3.3: 'rank-up' is a transient expression, not a state. It plays
  // for 3s, then we revert to whatever the monitoring layer would
  // currently show. Why a transient, not a state? The rank-up is a
  // "you leveled up" moment — a celebration, not a long-running mode.
  // The M2.3 setExpression() takes a name and starts an animation;
  // there's no concept of "play this for N seconds, then go back." This
  // block adds ONE such mechanism (D9 in the M3.3 plan), and only for
  // 'rank-up'. If M3.4 (daily quests) introduces 'quest-complete' and
  // v7 introduces 'alarm', extract a playTransient() helper then.
  const RANK_UP_DURATION_MS = 3000;

  // Timer handle for the active transient. null = no transient playing.
  let transientTimer = null;
  // If a new transient fires while one is already playing, we defer it
  // to the end of the current one. Edge case: two rank-ups within 3s.
  // (Could happen if /progress returns wildly different XP from a
  // clock glitch, but a real user wouldn't see it.) Cheap to handle.
  let pendingTransient = null;
  // Cached last /state snapshot, so we know what expression to revert
  // to when the transient ends. Populated by pollOnce() on every
  // successful poll.
  let lastKnownState = null;

  /**
   * Play an expression for a fixed duration, then revert to whatever
   * monitoring says. If a transient is already playing, defer the new
   * one (last one wins — D9 in the M3.3 plan).
   *
   * Manual setExpression() cancels any in-flight transient. We don't
   * expect the dev hook to fire mid-transient often, but if it does
   * the manual call should be authoritative.
   *
   * @param {string} name         expression name (e.g. 'rank-up')
   * @param {number} durationMs   how long to play before reverting
   */
  function playTransient(name, durationMs) {
    if (transientTimer) {
      // Defer — the in-flight transient will pick this up on its
      // setTimeout callback. Last one wins.
      pendingTransient = name;
      return;
    }
    setExpression(name);
    transientTimer = setTimeout(() => {
      transientTimer = null;
      if (pendingTransient) {
        const next = pendingTransient;
        pendingTransient = null;
        playTransient(next, durationMs);
        return;
      }
      // Revert to monitoring-derived expression. If we never received
      // a /state snapshot (very early transient), fall back to the
      // default. This is a real edge case — transient fires before
      // the first poll — and the default is the right safety net.
      if (lastKnownState) {
        setExpression(stateToExpression(lastKnownState));
      } else {
        setExpression(DEFAULT_EXPRESSION);
      }
    }, durationMs);
  }

  /**
   * Cancel any in-flight transient. Used when something else (manual
   * setExpression, drag starting) takes over the pet's expression.
   */
  function cancelTransient() {
    if (transientTimer) {
      clearTimeout(transientTimer);
      transientTimer = null;
    }
    pendingTransient = null;
  }

  // ---------------------------------------------------------------- M3.4 daily-quests HUD

  // The HUD is an absolutely-positioned panel in the bottom of the
  // pet window. Hidden by default; the user opens it from the
  // right-click menu's "Show Quests" item. We keep the data fresh
  // regardless of visibility — every /quests poll re-renders the
  // rows, so opening the HUD never shows stale content.
  //
  // v4: the in-window #quest-hud and #xp-detail overlays are gone.
  // "Show Quests" / "Show XP Details" right-click items now open
  // dedicated popover windows (src/renderer/quests.html, xp.html).
  // The pet only keeps the persistent XP bar (#xp-bar), which is
  // the always-visible 12px strip at the top of the 220x220 window.
  //
  // We still need to update the XP bar on every /progress poll —
  // see renderXpBar() below. The old renderQuests() and
  // renderXpDetail() are gone because their target DOM is gone.
  // Polling /quests and /progress continues to fire (the popovers
  // need the data), so the polling layer is unchanged.

  // Cached references to the persistent XP bar (always visible).
  // Grab once at boot, reuse on every poll.
  const xpBarEl = document.getElementById('xp-bar');
  const xpBarLetterEl = document.getElementById('xp-bar-letter');
  const xpBarFillEl = document.getElementById('xp-bar-fill');
  const xpBarTextEl = document.getElementById('xp-bar-text');

  if (!xpBarEl || !xpBarLetterEl || !xpBarFillEl || !xpBarTextEl) {
    // Non-fatal: log so a missing element is visible in devtools.
    // The XP bar will be inert; the rest of the pet still works.
    console.warn('[pet] one or more #xp-bar* elements missing; XP bar will be inert');
  }

  // ---------------------------------------------------------------- v4 focus timer
  // The renderer is a thin display layer. All timer state (running,
  // durationMs, remainingMs) lives in the main process's TimerTracker
  // (src/main/timer-tracker.js). Here we:
  //   - open the duration-picker panel from the right-click menu
  //   - send start/stop commands to main via the preload bridge
  //   - subscribe to TIMER_TICK (1Hz) and update mm:ss
  //   - subscribe to TIMER_DONE (one-shot) and flash the celebration
  //
  // Three DOM surfaces are mutually exclusive: at any moment at
  // most one of #timer-setup, #timer-panel, #timer-done is visible.
  // We enforce that with the showOnly() helper below.
  const timerSetupEl    = document.getElementById('timer-setup');
  const timerSetupCloseEl = document.getElementById('timer-setup-close');
  const timerPanelEl    = document.getElementById('timer-panel');
  const timerPanelTimeEl = document.getElementById('timer-panel-time');
  const timerPanelStopEl = document.getElementById('timer-panel-stop');
  const timerDoneEl     = document.getElementById('timer-done');
  const timerDoneBodyEl = document.getElementById('timer-done-body');
  const timerCustomInputEl = document.getElementById('timer-custom');
  const timerCustomGoEl    = document.getElementById('timer-custom-go');
  const timerChipEls   = timerSetupEl ? timerSetupEl.querySelectorAll('.timer-chip') : [];

  if (!timerSetupEl || !timerPanelEl || !timerPanelTimeEl || !timerPanelStopEl ||
      !timerDoneEl || !timerDoneBodyEl || !timerCustomInputEl || !timerCustomGoEl) {
    // Non-fatal: log so a missing element is visible in devtools.
    // The "Start Timer…" menu item will still appear but be a no-op.
    console.warn('[pet] one or more #timer-* elements missing; focus timer will be inert');
  }

  // Which timer surface is currently showing. One of 'idle',
  // 'setup', 'running', 'done'. Default 'idle' = nothing visible.
  let timerSurface = 'idle';
  // Set when we show #timer-done. Used to auto-hide after 3s.
  let timerDoneHideTimer = null;
  // Set when the user picks a preset chip. Highlights it.
  let timerActiveChipMin = null;

  /**
   * Show exactly one of {setup, running, done}; hide the other two.
   * The `hidden` attribute is the source of truth for CSS.
   */
  function showOnly(surface) {
    timerSurface = surface;
    if (timerSetupEl) timerSetupEl.hidden = (surface !== 'setup');
    if (timerPanelEl) timerPanelEl.hidden = (surface !== 'running');
    if (timerDoneEl)  timerDoneEl.hidden  = (surface !== 'done');
  }

  /**
   * Format a milliseconds duration as mm:ss. Clamps to 0
   * (a finished timer may briefly report 0ms remaining in the
   * last tick before the done broadcast arrives).
   *
   * Examples: 0 -> "00:00", 59000 -> "00:59", 1500000 -> "25:00",
   * 3600000 -> "60:00". We never overflow 99 hours in practice
   * (the main tracker clamps to 480min = 8h) but the format
   * stays correct for arbitrary ms.
   */
  function formatMmSs(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const mm = Math.floor(total / 60);
    const ss = total % 60;
    return String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
  }

  /**
   * Highlight the active preset chip. `min` is one of {5,15,25,45}
   * or null to clear highlighting. We toggle a modifier class
   * rather than inline styles so the chip style stays in pet.css.
   */
  function setActiveChip(min) {
    timerActiveChipMin = min;
    for (const chip of timerChipEls) {
      const chipMin = Number(chip.dataset.min);
      chip.classList.toggle('timer-chip--active', chipMin === min);
    }
  }

  /**
   * Open the duration-picker panel. Called from the right-click
   * menu's "Start Timer…" item. If a timer is already running,
   * we leave the running panel alone — the user has to use the
   * Stop button on the panel to cancel first. This matches the
   * "the in-flight timer is the source of truth" model: clicking
   * "Start Timer…" twice in a row should not cancel the user's
   * first focus block.
   */
  function openTimerSetup() {
    if (timerSurface === 'running') {
      // Already running. Nudge: flash the panel briefly so the
      // user knows the click registered, then return.
      if (timerPanelEl) {
        timerPanelEl.classList.add('timer-panel--flash');
        setTimeout(() => timerPanelEl.classList.remove('timer-panel--flash'), 200);
      }
      return;
    }
    if (timerSurface === 'done') {
      // Celebration is still showing — cancel it and open the
      // picker immediately. The user clearly wants a new timer.
      if (timerDoneHideTimer) {
        clearTimeout(timerDoneHideTimer);
        timerDoneHideTimer = null;
      }
    }
    showOnly('setup');
  }

  /**
   * Close the duration-picker panel without starting anything.
   * Mirrors the context-menu "outside-click / Escape" pattern.
   *
   * Three triggers:
   *   - the × button in the panel's title row
   *   - the Escape key (handled by a document keydown below)
   *   - a mousedown on the pet sprite outside the panel
   *     (handled by a document mousedown below)
   *
   * No-op when the panel isn't open, so the document listeners
   * can fire freely without coordination.
   */
  function closeTimerSetup() {
    if (timerSurface !== 'setup') return;
    // Clear the highlighted chip and the free-form input so the
    // next open starts from a clean state.
    setActiveChip(null);
    if (timerCustomInputEl) timerCustomInputEl.value = '';
    showOnly('idle');
  }

  /**
   * Called when the user picks a preset chip. Sends the start
   * command to main and transitions to the running panel.
   * The main-side handler clamps the duration to 1..480; we
   * mirror that here for the displayed countdown.
   */
  async function startTimerMinutes(minutes) {
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    // Optimistically mark the chip as active and switch the
    // surface; if main rejects, the TIMER_TICK listener will
    // correct the displayed value (the new duration's mm:ss).
    setActiveChip(minutes);
    showOnly('running');
    if (timerPanelTimeEl) timerPanelTimeEl.textContent = formatMmSs(minutes * 60_000);
    try {
      await hunter.timer.start(minutes);
    } catch (err) {
      console.warn('[pet] timer.start failed:', err && err.message);
    }
  }

  /**
   * Called when the user clicks Start with a custom minutes
   * value. Empty / invalid input is silently ignored.
   */
  async function startCustomTimer() {
    if (!timerCustomInputEl) return;
    const raw = timerCustomInputEl.value.trim();
    if (raw === '') return;
    const minutes = Math.round(Number(raw));
    if (!Number.isFinite(minutes) || minutes < 1) return;
    setActiveChip(null); // free-form — no preset is "active"
    showOnly('running');
    if (timerPanelTimeEl) timerPanelTimeEl.textContent = formatMmSs(minutes * 60_000);
    try {
      await hunter.timer.start(minutes);
      // Clear the input so the next open starts blank.
      timerCustomInputEl.value = '';
    } catch (err) {
      console.warn('[pet] timer.start (custom) failed:', err && err.message);
    }
  }

  /**
   * Called when the user clicks Stop on the running panel.
   * Cancellation is silent — no XP, no celebration, no notification.
   *
   * Named `stopFocusTimer` (not `stopTimer`) to avoid colliding with
   * the frame-animation `stopTimer` defined later in this IIFE
   * (~line 1000). Two `function foo()` declarations in the same
   * scope both hoist; the LATER one wins. If we used `stopTimer`
   * here, the click handler would bind to the animation-timer
   * stopTimer and the focus-timer Stop button would silently
   * call clearInterval on the frame loop instead of cancelling
   * the focus timer. Renaming makes the bug impossible.
   */
  async function stopFocusTimer() {
    setActiveChip(null);
    if (timerDoneHideTimer) {
      clearTimeout(timerDoneHideTimer);
      timerDoneHideTimer = null;
    }
    showOnly('idle');
    try {
      await hunter.timer.stop();
    } catch (err) {
      console.warn('[pet] timer.stop failed:', err && err.message);
    }
  }

  /**
   * Handle a TIMER_TICK broadcast. Main is the source of truth;
   * we just update the mm:ss display. The remainingMs value can
   * briefly land on 0 (the last tick before the done broadcast
   * fires), which is why formatMmSs() clamps to 0:00.
   */
  function onTimerTick(payload) {
    if (!payload || !timerPanelTimeEl) return;
    if (timerSurface === 'running') {
      timerPanelTimeEl.textContent = formatMmSs(payload.remainingMs);
    }
  }

  /**
   * Handle a TIMER_DONE broadcast. Switch to the celebration
   * surface for ~3s, then return to idle. Body text is
   * context-aware:
   *   - xpGranted: "+25 XP earned"
   *   - offline:   "Timer done. (XP grant skipped — offline.)"
   */
  function onTimerDone(payload) {
    setActiveChip(null);
    if (timerDoneHideTimer) {
      clearTimeout(timerDoneHideTimer);
      timerDoneHideTimer = null;
    }
    if (timerDoneBodyEl) {
      if (payload && payload.xpGranted) {
        timerDoneBodyEl.textContent = '+25 XP earned. Great work.';
        if (timerDoneEl) timerDoneEl.classList.remove('timer-done--offline');
      } else if (payload && payload.offline) {
        timerDoneBodyEl.textContent = 'XP grant skipped (backend offline).';
        if (timerDoneEl) timerDoneEl.classList.add('timer-done--offline');
      } else {
        // grantXp=false (user opted out in settings).
        timerDoneBodyEl.textContent = 'Focus block complete.';
        if (timerDoneEl) timerDoneEl.classList.remove('timer-done--offline');
      }
    }
    showOnly('done');
    timerDoneHideTimer = setTimeout(() => {
      timerDoneHideTimer = null;
      showOnly('idle');
    }, 3000);
  }

  // Wire the chip + custom-input + Stop buttons. Click delegation
  // on the chip container handles all 4 preset buttons in one
  // listener.
  if (timerSetupEl) {
    timerSetupEl.addEventListener('click', (e) => {
      const chip = e.target.closest('.timer-chip');
      if (chip) {
        const min = Number(chip.dataset.min);
        if (Number.isFinite(min)) startTimerMinutes(min);
        return;
      }
      // Custom-start button is inside the panel but not a chip.
      if (e.target === timerCustomGoEl) {
        startCustomTimer();
      }
    });
    // Enter on the number input also starts the timer — common
    // muscle memory.
    if (timerCustomInputEl) {
      timerCustomInputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          startCustomTimer();
        }
      });
    }
  }
  if (timerPanelStopEl) {
    timerPanelStopEl.addEventListener('click', stopFocusTimer);
  }

  // v4 followup: close the duration-picker panel. The × button
  // is the explicit affordance; Escape and outside-click are
  // convenience shortcuts that mirror the context-menu behavior.
  if (timerSetupCloseEl) {
    timerSetupCloseEl.addEventListener('click', closeTimerSetup);
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && timerSurface === 'setup') {
      e.preventDefault();
      closeTimerSetup();
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (timerSurface !== 'setup') return;
    // Clicks inside the panel itself are handled by the panel's
    // own listeners (chip click, custom-start, × button). Only
    // outside clicks dismiss.
    if (timerSetupEl && timerSetupEl.contains(e.target)) return;
    // mousedown (not click) so a drag-start on the pet still
    // dismisses the panel — the drag handler will then take
    // over. Using click would feel laggy.
    closeTimerSetup();
  });

  // Subscribe to main-process broadcasts. Returns unsubscribe
  // functions we don't currently store (renderer lives the life
  // of the window) — but the function exists for future use
  // (e.g. settings window subscribing to the same broadcast).
  if (hunter.timer && typeof hunter.timer.onTick === 'function') {
    hunter.timer.onTick(onTimerTick);
  }
  if (hunter.timer && typeof hunter.timer.onDone === 'function') {
    hunter.timer.onDone(onTimerDone);
  }

  // Resync on init. If a timer was running when the renderer last
  // loaded (e.g. dev hot-reload, or the user reloaded pet.html in
  // devtools), the timer's still ticking in main. Pull the state
  // once and render the right surface.
  if (hunter.timer && typeof hunter.timer.get === 'function') {
    hunter.timer.get().then((state) => {
      if (state && state.running) {
        showOnly('running');
        if (timerPanelTimeEl) {
          timerPanelTimeEl.textContent = formatMmSs(state.remainingMs);
        }
        // Best-effort chip highlight. The exact preset doesn't
        // round-trip from main, but if durationMs is one of the
        // presets, highlight it for visual continuity.
        const minutes = Math.round(state.durationMs / 60000);
        if ([5, 15, 25, 45].includes(minutes)) setActiveChip(minutes);
      } else {
        showOnly('idle');
      }
    }).catch((err) => {
      console.warn('[pet] timer.get failed:', err && err.message);
    });
  }

  /**
   * Set the <img> src to a specific frame index. Bounds-checks first;
   * out-of-range is treated as "no change" rather than an error.
   */
  function showFrame(i) {
    if (current.frames.length === 0) return;
    const safe = ((i % current.frames.length) + current.frames.length) % current.frames.length;
    if (safe === current.index && frameEl.src === current.frames[safe]) {
      // Already showing this frame — no DOM write needed.
      return;
    }
    current.index = safe;
    frameEl.src = current.frames[safe];
  }

  /**
   * Advance by one frame. If the expression is non-looping and we've
   * reached the end, freeze on the last frame and stop the timer.
   */
  function tick() {
    const next = current.index + 1;
    if (next >= current.frames.length) {
      if (current.loop) {
        showFrame(0);
      } else {
        showFrame(current.frames.length - 1);
        stopTimer();
      }
    } else {
      showFrame(next);
    }
  }

  // ---------------------------------------------------------------- core: timer

  function startTimer() {
    if (timer) return; // already running
    timer = setInterval(tick, current.durationMs);
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function restartTimer() {
    stopTimer();
    if (current.frames.length > 1) {
      // Single-frame expressions (most of our placeholders) don't need
      // a timer. Setting one would be wasted work.
      startTimer();
    }
  }

  // ---------------------------------------------------------------- drag handling

  // We reuse the drag state from the previous version. The drag itself
  // (asking main to moveBy) is unchanged. What M1.1 adds: while the
  // mouse is down, switch to the 'walking' expression. On release, go
  // back to 'idle' (or whatever the user has forced via the dev hook).
  //
  // The 'previous expression' is recorded at drag start so we can return
  // to it on release, instead of always forcing 'idle'. This matters if
  // the user previews 'happy' via devtools and then drags the pet.

  let dragState = null;
  let preDragExpression = null; // what was playing before the drag started

  function onMouseDown(e) {
    // Accept primary (left, button 0) and secondary (right, button 2).
    // Right-click drag is the main affordance; left-click drag is kept as
    // a convenience and matches the original behavior. Middle-click and
    // anything else is ignored.
    if (e.button !== 0 && e.button !== 2) return;
    dragState = {
      startMouseX: e.screenX,
      startMouseY: e.screenY,
      hasMoved: false,
    };
    // If 'walking' is available, switch to it. If the asset bundle is
    // missing it for some reason, the drag still works — setExpression
    // just logs a warning and we keep whatever was already showing.
    if (EXPRESSION_NAMES.includes('walking')) {
      preDragExpression = current.name;
      setExpression('walking');
    }
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    e.preventDefault();
  }

  function onMouseMove(e) {
    if (!dragState) return;
    const dx = e.screenX - dragState.startMouseX;
    const dy = e.screenY - dragState.startMouseY;
    if (!dragState.hasMoved && Math.abs(dx) < 2 && Math.abs(dy) < 2) {
      return; // sub-pixel jitter
    }
    if (!dragState.hasMoved) {
      // First real movement — the drag is committed now. Pause monitoring
      // polling so the pet stays on 'walking' for the duration of the drag.
      // A poll firing mid-drag could otherwise try to override 'walking'
      // with whatever the frontmost app happens to be, which feels jittery.
      stopPolling();
    }
    dragState.hasMoved = true;
    if (hunter.window) {
      hunter.window.moveBy(dx, dy);
    }
    dragState.startMouseX = e.screenX;
    dragState.startMouseY = e.screenY;
  }

  function onMouseUp() {
    const wasDragging = dragState && dragState.hasMoved;
    dragState = null;
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    // Return to the expression that was playing before the drag. If
    // something else (main or the dev hook) has changed it in the
    // meantime, current.name will already reflect that and we keep it.
    if (preDragExpression && preDragExpression !== 'walking') {
      setExpression(preDragExpression);
    } else {
      setExpression(DEFAULT_EXPRESSION);
    }
    preDragExpression = null;
    // If we paused polling during a real drag, resume it now — and do an
    // immediate poll so the pet reacts right away instead of waiting up
    // to 5s for the next interval tick.
    if (wasDragging) {
      startPolling();
      pollOnce();
    }
  }

  document.addEventListener('mousedown', onMouseDown);

  // ---------------------------------------------------------------- right-click menu

  // The right-click menu is an HTML <ul> we own completely (CSS, position,
  // close behavior). We position it at the cursor on `contextmenu`, then
  // close on Escape / outside-click / item-click. The four items map to
  // methods already exposed on window.hunter.window by preload.js:
  //   hide        -> window:hide
  //   settings    -> window:open-settings
  //   resetPos    -> window:reset-pos
  //   quit        -> window:quit
  //
  // Why HTML, not Electron's native Menu.popup()? Two reasons:
  //   1. v3 will add quest / skills overlays that follow the same pattern;
  //      doing HTML now means we already know how to build those popovers.
  //   2. Native menu lives in main process, so each click would need an
  //      IPC round-trip. HTML menu runs entirely in the renderer.

  const menuEl = document.getElementById('ctx-menu');
  if (!menuEl) {
    console.error('[pet] #ctx-menu not found in DOM');
    return;
  }

  /**
   * Map a data-action string to the corresponding window.hunter.window
   * method. Kept as a small table so adding an item in pet.html is a
   * one-line change here.
   *
   * v4: `toggleTimer` is the only action that doesn't go through
   * `window.hunter.window.*` — it's a local toggle for the in-pet
   * timer-setup panel. We call a local function because the panel
   * visibility is purely visual; main doesn't need to know about it.
   *
   * `openQuests` / `openXp` go through the bridge because they
   * create+show dedicated BrowserWindow popovers. The bridge method
   * is a one-way send (fire-and-forget) — main returns no payload.
   */
  const MENU_ACTIONS = {
    hide:           () => hunter.window.hide(),
    settings:       () => hunter.window.openSettings(),
    // v4: "Show Quests" and "Show XP Details" now open dedicated
    // popover windows (src/renderer/quests.html, xp.html) via the
    // preload bridge. The pet no longer hosts in-window HUDs.
    openQuests:     () => hunter.window.openQuests(),
    openXp:         () => hunter.window.openXp(),
    toggleTimer:    () => openTimerSetup(),
    resetPos:       () => hunter.window.resetPos(),
    quit:           () => hunter.window.quit(),
  };

  /**
   * Position the menu at (clientX, clientY) — the click coordinates in
   * the pet window's coordinate space — clamped so the menu doesn't
   * extend past the window edges. The window is 220x220; the menu is up
   * to 180px wide and ~120px tall, so we usually have room, but clamping
   * handles small edge cases (e.g. right-click at the bottom-right
   * pixel of the window).
   */
  function positionMenu(clientX, clientY) {
    // Reset to visible so getBoundingClientRect reports the real size.
    // We do this before measuring because hidden elements have zero rect.
    menuEl.hidden = false;

    const winW = window.innerWidth;
    const winH = window.innerHeight;
    const menuW = menuEl.offsetWidth;
    const menuH = menuEl.offsetHeight;
    // 4px breathing room from the window edge so the menu doesn't look
    // glued to the border.
    const PAD = 4;

    const x = Math.max(PAD, Math.min(clientX, winW - menuW - PAD));
    const y = Math.max(PAD, Math.min(clientY, winH - menuH - PAD));

    menuEl.style.left = `${x}px`;
    menuEl.style.top  = `${y}px`;
  }

  function openMenu(clientX, clientY) {
    positionMenu(clientX, clientY);
  }

  function closeMenu() {
    if (menuEl.hidden) return;
    menuEl.hidden = true;
  }

  function isMenuOpen() {
    return !menuEl.hidden;
  }

  // contextmenu fires on right-click (and Ctrl+click on macOS). We
  // always preventDefault — the default would be the OS / Chromium
  // context menu, which is not what we want for a frameless pet.
  //
  // If the right-click already started a drag that has moved, suppress
  // the menu. This is what makes right-click-and-drag feel like a single
  // gesture instead of "drag + flash menu mid-drag". A pure right-click
  // (no movement) still opens the menu, because dragState.hasMoved is
  // still false at the time contextmenu fires.
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (dragState && dragState.hasMoved) return;
    openMenu(e.clientX, e.clientY);
  });

  // Esc closes the menu. Listener is on the document so it works
  // regardless of focus (the pet window is focusable: false, so the
  // window itself never gets keyboard focus; document-level capture
  // is the right place).
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isMenuOpen()) {
      e.preventDefault();
      closeMenu();
    }
  });

  // Click anywhere on the document closes the menu. We use mousedown
  // (not click) so the close happens *before* any item click handler
  // would fire — gives a snappier feel. The menu's own items stop
  // propagation so a click ON the menu doesn't immediately close
  // it (see below).
  document.addEventListener('mousedown', (e) => {
    if (isMenuOpen() && !menuEl.contains(e.target)) {
      closeMenu();
    }
  });

  // Item clicks: dispatch the action, then close. The menu's mousedown
  // handler stops propagation so the document-level close doesn't
  // double-fire and so item clicks don't get treated as "outside".
  menuEl.addEventListener('mousedown', (e) => {
    e.stopPropagation();
    const item = e.target.closest('.ctx-menu__item');
    if (!item) return;
    const action = item.dataset.action;
    const fn = MENU_ACTIONS[action];
    if (!fn) {
      console.warn(`[pet] unknown menu action "${action}"`);
      return;
    }
    // Close first, then dispatch. Closing first means the menu vanishes
    // before the (potentially slow) IPC round-trip, which feels instant.
    closeMenu();
    fn();
  });

  // ---------------------------------------------------------------- expression requests from main

  // Main process can ask the renderer to change expression. V1 has no
  // production caller, but the settings window will use this in M1.3 to
  // (e.g.) preview the focused expression, and V2's monitoring will
  // fire it when distractions are detected.
  //
  // M3.3: 'rank-up' is special — it should play for 3s and revert,
  // not stick. Other names (and the legacy dev hook) still do a plain
  // setExpression, which cancels any in-flight transient so the
  // manual call is authoritative.
  //
  // M3.4: 'quest-complete' is the second transient. It uses the same
  // 3s duration and the same playTransient() machinery — the only
  // reason it's special-cased is so a manual setExpression('focused')
  // during a celebration still wins (per the cancelTransient() branch
  // below). If M3.4+ adds more transients, the check would become a
  // Set; for two cases an `||` is the readable form.
  //
  // The unsubscribe is intentionally not stored — the pet lives as long
  // as the window, so we never need to remove the listener.
  if (hunter.window && typeof hunter.window.onExpressionRequest === 'function') {
    hunter.window.onExpressionRequest((expression) => {
      if (expression === 'rank-up' || expression === 'quest-complete') {
        playTransient(expression, RANK_UP_DURATION_MS);
      } else {
        // Manual expression set — cancel any in-flight transient and
        // respect the manual choice. Otherwise a dev-hook call to
        // setExpression('focused') would be ignored for up to 3s if it
        // raced a rank-up.
        cancelTransient();
        setExpression(expression);
      }
    });
  }

  // ---------------------------------------------------------------- dev test hook

  // Exposed on `window.__hunter` for use from devtools. Not part of the
  // bridge; the renderer writes it directly. The leading underscores
  // signal "internal, not for the preload" to anyone reading the code.
  window.__hunter = Object.freeze({
    /** List the names of all known expressions. */
    listExpressions: () => EXPRESSION_NAMES.slice(),
    /** Force a specific expression. Returns true on success. */
    setExpression: (name) => setExpression(name),
    /** What is currently playing. */
    getCurrent: () => ({ name: current.name, index: current.index, total: current.frames.length }),
    /** Force one /state poll and apply the mapping. Useful from devtools. */
    pollOnce: () => pollOnce(),
    /** Run the /state -> expression mapping without polling. */
    mapState: (state) => stateToExpression(state),
    /** M3.3: trigger a rank-up transient locally, without actually earning XP. */
    testRankUp: () => playTransient('rank-up', RANK_UP_DURATION_MS),
    /** M3.5: force a /progress poll and apply the XP bar render. */
    pollProgress: () => pollProgressOnce(),
    /** M3.5: read the XP bar's current state. Useful for verifying
     *  that data-rank flipped correctly after a rank-up, or that
     *  the fill width is in [0, 100]. */
    getXpBar: () => ({
      rank: xpBarEl ? xpBarEl.getAttribute('data-rank') : null,
      letter: xpBarLetterEl ? xpBarLetterEl.textContent : null,
      width: xpBarFillEl ? xpBarFillEl.style.width : null,
      text: xpBarTextEl ? xpBarTextEl.textContent : null,
    }),
  });

  // ---------------------------------------------------------------- boot

  // Boot has to happen *before* the early-return guards below. Until we
  // await hunter.getExpressions() and populate the renderer's state, we
  // don't know what expressions are available — so the "no expressions
  // loaded" check would always fire and the pet would never show.
  //
  // Why an async boot: getExpressions() is an IPC round-trip to main,
  // which walks assets/expressions/ and returns the base64 frame bundle.
  // In a sandboxed renderer we can't read the disk ourselves; main is the
  // only place that can. The IPC is fast (already cached in main after
  // first call) so the cost is one round-trip.
  try {
    EXPRESSIONS = await hunter.getExpressions();
    EXPRESSION_NAMES = Object.keys(EXPRESSIONS);
    // Default expression = first one in the bundle, or 'idle' if present.
    // We don't hardcode 'idle' because the asset folder might be named
    // differently in the future (e.g. a local-translation variant).
    DEFAULT_EXPRESSION = EXPRESSION_NAMES.includes('idle')
      ? 'idle'
      : EXPRESSION_NAMES[0];
  } catch (err) {
    console.error('[pet] failed to load expressions from main:', err);
    return;
  }

  if (EXPRESSION_NAMES.length === 0) {
    console.error('[pet] no expressions loaded; check assets/expressions/');
    return;
  }

  setExpression(DEFAULT_EXPRESSION);

  // ---------------------------------------------------------------- v2 polling cadence (M2.4b)

  /**
   * Apply a new pollIntervalMs value. If polling is currently running,
   * stop and restart so the new interval takes effect immediately
   * (without waiting for the next interval tick). If polling is
   * stopped (e.g. drag or document hidden), just store the value —
   * startPolling() will pick it up on resume.
   *
   * @param {number} ms  raw pollIntervalMs (will be clamped)
   */
  function applyPollInterval(ms) {
    const next = clampPollInterval(ms);
    if (next === pollIntervalMs) return; // no-op if unchanged
    pollIntervalMs = next;
    if (pollTimer) {
      stopPolling();
      startPolling();
    }
  }

  /**
   * Subscribe to settings changes broadcast by main. Initializes the
   * polling cadence from the current settings (so the first poll uses
   * the user's preferred value, not the 5000ms fallback), then
   * re-applies on every subsequent broadcast.
   *
   * The initial read is async (IPC round-trip), so there's a brief
   * window during boot where pollIntervalMs is still 5000. The first
   * poll happens ~5s after boot anyway (after the asset bundle loads),
   * by which time the read has resolved.
   */
  function subscribeToSettings() {
    if (!hunter.settings) return;
    // Initial value pull — best-effort. If it fails, we keep 5000.
    hunter.settings.get()
      .then((s) => {
        applyPollInterval(s?.monitoring?.pollIntervalMs);
        // v4: highlight the user's chosen default on the
        // duration-picker chip. Only highlight if it matches one
        // of the 4 preset chips; arbitrary values get no
        // highlight (the free-form field is for them).
        const defMin = Math.round(s?.timer?.defaultMinutes ?? 25);
        if ([5, 15, 25, 45].includes(defMin)) {
          // Don't override if a timer is already running — the
          // running timer's chip stays highlighted.
          if (timerSurface === 'idle' || timerSurface === 'setup') {
            setActiveChip(defMin);
          }
        }
      })
      .catch((err) => console.warn('[pet] failed to read initial settings:', err));
    // Subscribe to broadcasts. Main fires SETTINGS_CHANGED after every
    // successful SETTINGS_UPDATE, so dragging the cadence slider triggers
    // a live restart.
    if (typeof hunter.settings.onChanged === 'function') {
      hunter.settings.onChanged((s) => {
        applyPollInterval(s?.monitoring?.pollIntervalMs);
        // v4: same chip-highlight behavior on live broadcasts.
        const defMin = Math.round(s?.timer?.defaultMinutes ?? 25);
        if ([5, 15, 25, 45].includes(defMin)) {
          if (timerSurface === 'idle' || timerSurface === 'setup') {
            setActiveChip(defMin);
          }
        }
      });
    }
  }

  subscribeToSettings();

  // Start v2 monitoring. The renderer is the source of truth for cadence
  // (M2.3 D1) — pulling every 5s by default, pausing on drag / hidden,
  // resuming with an immediate poll on release / visibilitychange.
  startPolling();

  // ---------------------------------------------------------------- v3 progress polling (M3.3)

  // M3.3 D10: 30s cadence for /progress. Rank-ups are rare (one per
  // ~3-50 days at 4h/day focused) so 5s polling is overkill. Single-
  // purpose timer is easier to reason about and tear down than
  // piggybacking on the /state poll.
  //
  // The renderer's pollProgress() doesn't do anything with the result
  // yet — M3.5 (HUD) will render it. The poll itself is the trigger
  // for the main-process rank tracker, which observes each /progress
  // response and broadcasts EXPRESSION_SET('rank-up') on transition.
  // Without this poll, the tracker never gets called and the user
  // never sees the celebration.
  const PROGRESS_POLL_INTERVAL_MS = 30_000;
  let progressPollTimer = null;

  /**
   * One /progress poll. Currently we don't act on the response — M3.3
   * only needs the poll to fire so the main-process RankTracker sees
   * each snapshot. M3.5 will read the response to render the HUD.
   *
   * Failures are silent: the bridge's `progress.get()` is
   * never-rejecting (offline path returns synthetic), so we just log
   * the unexpected case.
   */
  async function pollProgress() {
    // Kept as a no-op shim so the dev hook below still works, but
    // the actual rank-up detection loop lives in main (see
    // src/main/ipc.js — the pet window is `showInactive()` which
    // throttles renderer setInterval). The HUD (M3.5) will read
    // progress via `hunter.progress.get()` on its own cadence.
    void hunter;
  }

  function startProgressPolling() { /* no-op; see pollProgress */ }
  function stopProgressPolling() { /* no-op; see pollProgress */ }

  // (legacy) progressPollTimer / PROGRESS_POLL_INTERVAL_MS were
  // removed when the polling moved to main. Reference to the symbols
  // is preserved via the empty shims above so we don't break any
  // future rollback diff. The dev hook below still calls
  // playTransient directly, which doesn't need these.

  // Pause polling while the pet window is hidden or occluded. Resuming
  // fires an immediate poll so the pet reflects current state on show.
  // document.hidden is set by Electron when the BrowserWindow is hidden,
  // minimized, or covered by another window.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else {
      startPolling();
      pollOnce();
    }
  });

  if (hunter.env) {
    console.log('[pet] hunter system online', hunter.env.versions, 'expressions:', EXPRESSION_NAMES);
  }
})();
