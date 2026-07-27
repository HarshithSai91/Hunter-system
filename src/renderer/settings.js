/**
 * settings.js — renderer entry point for the settings window.
 *
 * Mirrors the architecture of pet.js:
 *   - Runs in a sandboxed renderer; no Node globals.
 *   - Talks to main exclusively via window.hunter.* (preload bridge).
 *   - Wraps everything in an async IIFE so we can `await` the
 *     initial settings.get() read.
 *
 * Three controls:
 *   1. Opacity slider — input event fires for every value change while
 *      the user drags. We update settings on every event (cheap, and
 *      the user expects immediate visual feedback on the pet).
 *   2. Reset Position button — calls hunter.window.resetPos().
 *   3. Close button — calls window.close(); the BrowserWindow's close
 *      handler in main hides the window instead of quitting.
 */

(async () => {
  'use strict';

  // ---------------------------------------------------------------- helpers

  const hunter = window.hunter;
  if (!hunter) {
    console.error('[settings] window.hunter bridge missing; preload did not run');
    return;
  }

  // Cache DOM elements once. settings.html only has a handful.
  const $opacity = document.getElementById('opacity');
  const $opacityValue = document.getElementById('opacity-value');
  const $resetPos = document.getElementById('reset-pos');
  const $close = document.getElementById('close-btn');

  if (!$opacity || !$opacityValue || !$resetPos || !$close) {
    console.error('[settings] required DOM elements not found');
    return;
  }

  // ---------------------------------------------------------------- state

  // Whether the slider is being dragged. We use this to avoid feedback
  // loops: if main later broadcasts a settings change back to us, we
  // don't want to clobber the user's in-progress drag with the old
  // value. (No broadcast exists yet, but cheap to guard now.)
  let userIsDragging = false;

  // ---------------------------------------------------------------- boot

  // Read current settings and populate the slider. window.hunter.settings.get()
  // returns the full DEFAULT_SETTINGS-merged object (see settings-store.js).
  try {
    const settings = await hunter.settings.get();
    const opacityPct = Math.round((settings.window.opacity ?? 1.0) * 100);
    $opacity.value = String(opacityPct);
    $opacityValue.textContent = `${opacityPct}%`;
  } catch (err) {
    console.error('[settings] failed to read initial settings:', err);
    // Continue with the default 100% rather than blocking the UI.
  }

  // ---------------------------------------------------------------- opacity slider

  /**
   * The 'input' event fires on every value change while the user drags
   * the slider. We send a partial update to main; main writes to disk
   * AND applies the new opacity to the pet window in the same handler
   * (see src/main/ipc.js: SETTINGS_UPDATE).
   *
   * Why update on every input event instead of 'change' (which fires
   * only on release): the user expects the pet to become translucent
   * AS they drag the slider, not after they release. Settings writes
   * are debounced in main via the same pattern as window position.
   */
  $opacity.addEventListener('input', () => {
    const pct = Number($opacity.value);
    $opacityValue.textContent = `${pct}%`;
    userIsDragging = true;
    hunter.settings.update({ window: { opacity: pct / 100 } })
      .catch((err) => console.error('[settings] update failed:', err))
      .finally(() => { userIsDragging = false; });
  });

  // ---------------------------------------------------------------- buttons

  $resetPos.addEventListener('click', () => {
    // WINDOW_RESET_POS is registered in ipc.js; main's handler calls
    // petWindow.resetPosition() which snaps the pet back to the
    // bottom-right default and persists the new x/y.
    if (hunter.window && typeof hunter.window.resetPos === 'function') {
      hunter.window.resetPos();
    } else {
      console.warn('[settings] hunter.window.resetPos not available');
    }
  });

  $close.addEventListener('click', () => {
    // window.close() triggers the BrowserWindow 'close' event in main,
    // which calls event.preventDefault() + win.hide(). So this is a
    // soft dismiss, not a quit.
    window.close();
  });

  // Esc also dismisses. The document is the right listener target
  // because the window has focusable:true and the input can take focus.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      window.close();
    }
  });
})();
