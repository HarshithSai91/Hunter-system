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
      // next successful poll will recover. The HUD shows whatever
      // it last rendered.
      return;
    }
    renderQuests(snapshot);
  }

  /**
   * M3.5: one /progress poll + XP bar/detail render. Mirror of
   * pollQuestsOnce — same contract (best-effort, never throws,
   * silent on catastrophic IPC failure), same call sites
   * (transient branch + normal branch of pollOnce).
   *
   * The renderers below are pure functions of the snapshot. They
   * always update the DOM regardless of whether #xp-detail is
   * currently hidden — opening the detail panel later shows
   * fresh data without a flash of stale content.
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
    renderXpDetail(snapshot);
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

  /**
   * Render the /progress snapshot into the XP details panel
   * (the "Show XP Details" right-click item). The panel is
   * hidden by default; this renderer always updates the DOM
   * regardless of visibility, same as renderQuests.
   *
   * Output: a 6-row <ul> with one row per rank tier. The
   * current tier is bolded, cleared tiers are dimmed, locked
   * tiers are plain. The header line shows "Next: D in 1,243
   * XP" or "MAX rank" at S.
   */
  function renderXpDetail(snapshot) {
    if (!xpDetailEl) return;
    if (!snapshot || snapshot.offline === true) {
      // Offline: clear the list, show the "Backend offline"
      // placeholder. Same shape as the offline quest HUD.
      xpDetailTiersEl.innerHTML = '';
      xpDetailNextEl.textContent = '';
      xpDetailEmptyEl.hidden = false;
      return;
    }
    xpDetailEmptyEl.hidden = true;
    // Header next-line. At S rank, xpToNext is 0 and there's
    // no ranks[currentIdx + 1] — show "MAX rank" instead.
    const xpToNext = Number(snapshot.xpToNext) || 0;
    const currentIdx = Number(snapshot.rankIndex) || 0;
    const nextName = (Array.isArray(snapshot.ranks) && snapshot.ranks[currentIdx + 1] && snapshot.ranks[currentIdx + 1].name) || null;
    xpDetailNextEl.textContent = nextName
      ? `Next: ${nextName} in ${xpToNext} XP`
      : 'MAX rank';

    // Build the 6 tier rows. We rebuild the whole list each
    // poll (mirrors the M3.4 quest HUD pattern at pet.js — 6
    // rows, sub-ms cost, simpler than diffing). rank letters
    // are hardcoded A-Z so escaping is paranoia, but it's
    // consistent with the M3.4 pattern and the cost is one
    // function call per row.
    const rows = [];
    for (const t of (snapshot.ranks || [])) {
      const isCurrent = t.index === currentIdx;
      const isCleared = t.index < currentIdx;
      const classes = ['xp-detail__tier'];
      if (isCurrent) classes.push('xp-detail__tier--current');
      if (isCleared) classes.push('xp-detail__tier--cleared');
      rows.push(
        '<li class="' + classes.join(' ') + '">' +
          '<span class="xp-detail__tier-letter">' + escapeHtml(t.name) + '</span>' +
          '<span class="xp-detail__tier-name">' + (isCurrent ? 'Current' : (isCleared ? 'Cleared' : 'Locked')) + '</span>' +
          '<span class="xp-detail__tier-threshold">' + t.threshold.toLocaleString() + ' XP</span>' +
        '</li>'
      );
    }
    xpDetailTiersEl.innerHTML = rows.join('');
  }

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
  // Why a boolean instead of reading the `hidden` attribute: the
  // attribute is the source of truth for CSS, but reading it on
  // every render is a DOM call. The boolean is one property read
  // and matches the existing "cache the only DOM element we touch"
  // pattern in this file.
  let hudOpen = false;

  // Cached references to the HUD's DOM nodes. We grab them once at
  // boot and reuse — same pattern as the frame element above.
  const questHudEl = document.getElementById('quest-hud');
  const questHudListEl = document.getElementById('quest-hud-list');
  const questHudTodayEl = document.getElementById('quest-hud-today');
  const questHudEmptyEl = document.getElementById('quest-hud-empty');

  if (!questHudEl || !questHudListEl || !questHudTodayEl || !questHudEmptyEl) {
    // Non-fatal: log so the user can see in devtools that one of
    // the HUD nodes is missing. The right-click menu item will
    // still appear but the toggle will be a no-op. We don't bail
    // (return;) because the rest of the pet functionality is
    // independent of the HUD.
    console.warn('[pet] one or more #quest-hud* elements missing; HUD will be inert');
  }

  // M3.5: cached references to the persistent XP bar (always visible)
  // and the XP details panel (right-click toggled). Same boot-time
  // pattern as the quest HUD above — grab once, reuse on every poll.
  const xpBarEl = document.getElementById('xp-bar');
  const xpBarLetterEl = document.getElementById('xp-bar-letter');
  const xpBarFillEl = document.getElementById('xp-bar-fill');
  const xpBarTextEl = document.getElementById('xp-bar-text');
  const xpDetailEl = document.getElementById('xp-detail');
  const xpDetailNextEl = document.getElementById('xp-detail-next');
  const xpDetailTiersEl = document.getElementById('xp-detail-tiers');
  const xpDetailEmptyEl = document.getElementById('xp-detail-empty');

  if (!xpBarEl || !xpBarLetterEl || !xpBarFillEl || !xpBarTextEl ||
      !xpDetailEl || !xpDetailNextEl || !xpDetailTiersEl || !xpDetailEmptyEl) {
    // Same non-fatal posture as the quest HUD: log, but don't break
    // the rest of the pet. The "Show XP Details" menu item still
    // appears, the toggle is just a no-op.
    console.warn('[pet] one or more #xp-bar*/#xp-detail* elements missing; XP HUD will be inert');
  }

  /**
   * Toggle the daily-quests HUD. Pure DOM: flips the `hidden`
   * attribute and the `hudOpen` boolean. Main process is not
   * involved — the HUD is a renderer-only overlay.
   *
   * Called from the right-click menu's "Show Quests" item. We do
   * NOT auto-close on outside-click; the user closes via the menu
   * again. (Outside-click would conflict with the pet's drag
   * affordance — the user might be trying to drag, not close.)
   */
  function toggleHud() {
    if (!questHudEl) return;
    hudOpen = !hudOpen;
    questHudEl.hidden = !hudOpen;
  }

  // M3.5: parallel to toggleHud, for the "Show XP Details" menu
  // item. The persistent XP bar (#xp-bar) is always visible; this
  // toggles the larger #xp-detail panel that shows the full 6-tier
  // roadmap. Same renderer-only pattern — main never knows whether
  // the panel is open.
  let xpDetailOpen = false;
  function toggleXpDetail() {
    if (!xpDetailEl) return;
    xpDetailOpen = !xpDetailOpen;
    xpDetailEl.hidden = !xpDetailOpen;
  }

  /**
   * Render the /quests snapshot into the HUD's <ul>. Safe to call
   * when the HUD is hidden — we always update the DOM so opening
   * the panel later shows fresh data without a flash.
   *
   * Two modes:
   *   - offline: clear the list, show the "Backend offline" placeholder.
   *   - online: clear the list, render one <li> per quest. Completed
   *     quests get the `quest-hud__row--done` modifier (strikethrough
   *     + ✓); incomplete quests show "X / Y min" progress.
   *
   * We rebuild the whole list every poll rather than diffing. The
   * list is 4 rows; the cost of innerHTML replacement is sub-ms and
   * the code is dramatically simpler than a per-row diff.
   *
   * @param {object} snapshot  the /quests JSON response
   */
  function renderQuests(snapshot) {
    if (!questHudEl) return;

    if (!snapshot || snapshot.offline === true) {
      // Backend offline. Empty the list and show the placeholder.
      questHudListEl.innerHTML = '';
      questHudTodayEl.textContent = '';
      questHudEmptyEl.hidden = false;
      return;
    }

    questHudEmptyEl.hidden = true;
    questHudTodayEl.textContent = `${snapshot.todayMinutes}m today`;

    // Build the rows. We escape the title with a tiny helper
    // rather than using innerHTML with template literals directly;
    // a quest title with a `<` in it (unlikely from our starter
    // set, but possible from a future user-editable source) would
    // otherwise inject HTML.
    const rows = [];
    for (const q of snapshot.quests) {
      const check = q.completed ? '✓' : '·'; // ✓ vs ·
      const progress = q.completed
        ? 'done'
        : `${Math.min(snapshot.todayMinutes, q.targetMinutes)}/${q.targetMinutes}m`;
      rows.push(
        '<li class="quest-hud__row' + (q.completed ? ' quest-hud__row--done' : '') + '">' +
          '<span class="quest-hud__check">' + check + '</span>' +
          '<span class="quest-hud__name">' + escapeHtml(q.title) + '</span>' +
          '<span class="quest-hud__progress">' + progress + '</span>' +
          '<span class="quest-hud__reward">+' + q.rewardXp + ' XP</span>' +
        '</li>'
      );
    }
    questHudListEl.innerHTML = rows.join('');
  }

  /**
   * Tiny HTML escape. Used by renderQuests so quest titles are
   * safe to inject via innerHTML. Only escapes the three
   * characters that matter for HTML context; we don't need a
   * full library.
   */
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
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
   * M3.4: `toggleHud` is the only action that doesn't go through
   * `window.hunter.window.*` — it's a renderer-local toggle for the
   * daily-quests panel. We call a local function instead of
   * dispatching through the preload bridge because the panel state
   * is purely visual; main doesn't need to know whether the user
   * has the panel open.
   */
  const MENU_ACTIONS = {
    hide:           () => hunter.window.hide(),
    settings:       () => hunter.window.openSettings(),
    toggleHud:      () => toggleHud(),
    toggleXpDetail: () => toggleXpDetail(),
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
      .then((s) => applyPollInterval(s?.monitoring?.pollIntervalMs))
      .catch((err) => console.warn('[pet] failed to read initial settings:', err));
    // Subscribe to broadcasts. Main fires SETTINGS_CHANGED after every
    // successful SETTINGS_UPDATE, so dragging the cadence slider triggers
    // a live restart.
    if (typeof hunter.settings.onChanged === 'function') {
      hunter.settings.onChanged((s) => applyPollInterval(s?.monitoring?.pollIntervalMs));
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
