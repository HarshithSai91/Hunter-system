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

(() => {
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

  // The full set of expressions, baked in by the preload. Shape:
  //   { idle: { frames: [dataUri, ...], frameDurationMs: 250, loop: true }, ... }
  const EXPRESSIONS = hunter.expressions || {};

  // The names of expressions the renderer knows how to play. Used as a
  // safety check: if main or the dev hook requests a name we don't have,
  // we ignore the request instead of crashing.
  const EXPRESSION_NAMES = Object.keys(EXPRESSIONS);

  // Fallback: if 'idle' isn't in the bundle for some reason, pick the
  // first available expression. This keeps the pet visible even with a
  // partial asset bundle.
  const DEFAULT_EXPRESSION = EXPRESSION_NAMES.includes('idle')
    ? 'idle'
    : EXPRESSION_NAMES[0];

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

  // The animation timer. When null, the pet is frozen on its current
  // frame. We always clear before setting a new one — running two timers
  // would double the frame rate.
  let timer = null;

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
    if (e.button !== 0) return; // primary button only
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
    dragState.hasMoved = true;
    if (hunter.window) {
      hunter.window.moveBy(dx, dy);
    }
    dragState.startMouseX = e.screenX;
    dragState.startMouseY = e.screenY;
  }

  function onMouseUp() {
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
  }

  document.addEventListener('mousedown', onMouseDown);

  // ---------------------------------------------------------------- expression requests from main

  // Main process can ask the renderer to change expression. V1 has no
  // production caller, but the settings window will use this in M1.3 to
  // (e.g.) preview the focused expression, and V2's monitoring will
  // fire it when distractions are detected.
  //
  // The unsubscribe is intentionally not stored — the pet lives as long
  // as the window, so we never need to remove the listener.
  if (hunter.window && typeof hunter.window.onExpressionRequest === 'function') {
    hunter.window.onExpressionRequest((expression) => {
      setExpression(expression);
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
  });

  // ---------------------------------------------------------------- boot

  if (EXPRESSION_NAMES.length === 0) {
    console.error('[pet] no expressions loaded; check assets/expressions/');
    return;
  }

  setExpression(DEFAULT_EXPRESSION);

  if (hunter.env) {
    console.log('[pet] hunter system online', hunter.env.versions, 'expressions:', EXPRESSION_NAMES);
  }
})();
