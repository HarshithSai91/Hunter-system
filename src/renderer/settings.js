/**
 * settings.js — renderer entry point for the settings window.
 *
 * Mirrors the architecture of pet.js:
 *   - Runs in a sandboxed renderer; no Node globals.
 *   - Talks to main exclusively via window.hunter.* (preload bridge).
 *   - Wraps everything in an async IIFE so we can `await` the
 *     initial settings.get() read.
 *
 * Four controls:
 *   1. Opacity slider — input event fires for every value change while
 *      the user drags. We update settings on every event (cheap, and
 *      the user expects immediate visual feedback on the pet).
 *   2. Reset Position button — calls hunter.window.resetPos().
 *   3. Close button — calls window.close(); the BrowserWindow's close
 *      handler in main hides the window instead of quitting.
 *   4. M3.6 Reset XP — two-state flow in the "Danger zone" section.
 *      User clicks Reset XP → must type their current rank letter to
 *      enable the destructive button. Calls hunter.progress.reset()
 *      on confirm; auto-closes the window on success, shows inline
 *      error on failure.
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
  const $pollInterval = document.getElementById('poll-interval');
  const $pollIntervalValue = document.getElementById('poll-interval-value');
  const $resetPos = document.getElementById('reset-pos');
  const $close = document.getElementById('close-btn');
  // M2.4c: per-app override inputs and chip containers.
  const $codingInput = document.getElementById('coding-input');
  const $codingAdd = document.getElementById('coding-add');
  const $codingChips = document.getElementById('coding-chips');
  const $distractorInput = document.getElementById('distractor-input');
  const $distractorAdd = document.getElementById('distractor-add');
  const $distractorChips = document.getElementById('distractor-chips');
  // M3.6: Reset XP block — idle button + confirming row + error line.
  const $resetXp = document.getElementById('reset-xp');
  const $resetXpIdle = document.getElementById('reset-xp-idle');
  const $resetXpConfirm = document.getElementById('reset-xp-confirm');
  const $resetXpInput = document.getElementById('reset-xp-input');
  const $resetXpConfirmBtn = document.getElementById('reset-xp-confirm-btn');
  const $resetXpConfirmLetter = document.getElementById('reset-xp-confirm-letter');
  const $resetXpError = document.getElementById('reset-xp-error');
  // v4: focus timer settings — default minutes input + grant-XP checkbox.
  const $timerDefault = document.getElementById('timer-default');
  const $timerGrantXp = document.getElementById('timer-grant-xp');

  if (!$opacity || !$opacityValue || !$pollInterval || !$pollIntervalValue || !$resetPos || !$close ||
      !$codingInput || !$codingAdd || !$codingChips ||
      !$distractorInput || !$distractorAdd || !$distractorChips ||
      !$resetXp || !$resetXpIdle || !$resetXpConfirm ||
      !$resetXpInput || !$resetXpConfirmBtn || !$resetXpConfirmLetter || !$resetXpError ||
      !$timerDefault || !$timerGrantXp) {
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

  // M3.6: cache the user's current rank letter on boot. Used by the
  // "type your rank to confirm" prompt for Reset XP. Cached for the
  // lifetime of the popover (rank rarely changes mid-session). If
  // /progress is offline, fall back to 'E' (the user can type 'E'
  // and proceed; the request will fail or succeed on its own merits).
  //
  // Same defensive lookup as pet.js:renderXpBar — ranks[rankIndex].name
  // is the canonical source, with snapshot.rank and a hardcoded 'E' as
  // fallbacks for partial / offline responses.
  let currentRankLetter = 'E';
  try {
    if (hunter.progress && typeof hunter.progress.get === 'function') {
      const progress = await hunter.progress.get();
      let rankIndex = typeof progress.rankIndex === 'number' ? progress.rankIndex : 0;
      if (!Number.isInteger(rankIndex) || rankIndex < 0 || rankIndex > 5) rankIndex = 0;
      currentRankLetter = (Array.isArray(progress.ranks) && progress.ranks[rankIndex] && progress.ranks[rankIndex].name)
        || progress.rank
        || 'E';
    }
  } catch (err) {
    // Python offline or bridge missing — keep the 'E' fallback.
    // The reset request itself is a handle/invoke that will report
    // its own error if python is actually down, so the user gets a
    // clear "python-not-ready" message instead of a silent success.
    console.warn('[settings] could not cache rank for reset prompt:', err && err.message);
  }

  // Read current settings and populate the slider. window.hunter.settings.get()
  // returns the full DEFAULT_SETTINGS-merged object (see settings-store.js).
  try {
    const settings = await hunter.settings.get();
    const opacityPct = Math.round((settings.window.opacity ?? 1.0) * 100);
    $opacity.value = String(opacityPct);
    $opacityValue.textContent = `${opacityPct}%`;
    // pollIntervalMs is stored in ms (1000-30000). The slider works in
    // seconds (1-30) for friendlier numbers. Round on read in case the
    // stored value isn't a clean second (e.g. legacy 5000 from defaults).
    const pollSec = Math.max(1, Math.min(30, Math.round((settings.monitoring?.pollIntervalMs ?? 5000) / 1000)));
    $pollInterval.value = String(pollSec);
    $pollIntervalValue.textContent = `${pollSec}s`;
    // v4: focus-timer knobs. defaultMinutes is 1..480; clamp on read
    // in case the stored value is out of range (e.g. legacy file).
    // grantXp is a boolean with default true.
    const defMin = Math.max(1, Math.min(480, Math.round(settings.timer?.defaultMinutes ?? 25)));
    $timerDefault.value = String(defMin);
    $timerGrantXp.checked = settings.timer?.grantXp !== false;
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

  // ---------------------------------------------------------------- poll-interval slider

  /**
   * Same 'input' pattern as opacity: live updates as the user drags.
   * main broadcasts SETTINGS_CHANGED after every successful update, so
   * the pet renderer can react without us explicitly notifying it.
   *
   * Slider value is in seconds (1-30, range attribute); we send ms to
   * match the schema and stay consistent with any future code that reads
   * pollIntervalMs directly (no unit conversion noise).
   */
  $pollInterval.addEventListener('input', () => {
    const seconds = Number($pollInterval.value);
    $pollIntervalValue.textContent = `${seconds}s`;
    hunter.settings.update({ monitoring: { pollIntervalMs: seconds * 1000 } })
      .catch((err) => console.error('[settings] poll-interval update failed:', err));
  });

  // ---------------------------------------------------------------- v4 focus timer

  /**
   * Default minutes input. We use 'change' (fires on blur/Enter) rather
   * than 'input' (fires per keystroke) so the user can type freely
   * without spamming IPC writes — settings writes go through
   * JSON.stringify + atomic-rename on the main side, which is cheap
   * but unnecessary on every keystroke. The pet renderer reads the
   * final value via the SETTINGS_CHANGED broadcast.
   */
  $timerDefault.addEventListener('change', () => {
    const minutes = Math.max(1, Math.min(480, Math.round(Number($timerDefault.value) || 25)));
    $timerDefault.value = String(minutes);
    hunter.settings.update({ timer: { defaultMinutes: minutes } })
      .catch((err) => console.error('[settings] timer.defaultMinutes update failed:', err));
  });

  /**
   * Grant XP checkbox. 'change' fires on click + on space/enter
   * (the input is focusable). One IPC write per toggle.
   */
  $timerGrantXp.addEventListener('change', () => {
    hunter.settings.update({ timer: { grantXp: $timerGrantXp.checked } })
      .catch((err) => console.error('[settings] timer.grantXp update failed:', err));
  });

  // ---------------------------------------------------------------- per-app override lists (M2.4c)

  /**
   * Render the chip list for one category (coding or distractor).
   * Replaces all children of the container with one chip per bundle ID.
   * Each chip has a remove button. Rebuilding on every change is cheap
   * (lists are tiny, <30 elements) and removes the need to track DOM
   * children across edits.
   *
   * @param {HTMLElement} container
   * @param {string[]} ids
   * @param {'coding'|'distractor'} category
   */
  function renderChips(container, ids, category) {
    container.textContent = '';
    for (const id of ids) {
      const chip = document.createElement('span');
      chip.className = 'settings__chip';

      const text = document.createElement('span');
      text.className = 'settings__chip-text';
      text.textContent = id;
      chip.appendChild(text);

      const remove = document.createElement('button');
      remove.className = 'settings__chip-remove';
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Remove ${id}`;
      remove.setAttribute('aria-label', `Remove ${id}`);
      remove.addEventListener('click', () => removeBundleId(category, id));
      chip.appendChild(remove);

      container.appendChild(chip);
    }
  }

  /**
   * Add a bundle ID to one of the user override lists.
   * Validates non-empty + trimmed + not-already-present. Sends a partial
   * settings update to main; main writes, broadcasts, and the next /state
   * poll picks up the new ID within `pollIntervalMs`.
   *
   * @param {'coding'|'distractor'} category
   * @param {string} raw  raw input value
   */
  function addBundleId(category, raw) {
    const id = (raw || '').trim();
    if (!id) return;                          // empty input — silent no-op
    if (!/^[A-Za-z0-9.\-]+$/.test(id)) {
      // Bundle IDs are reverse-DNS: alphanumeric, dots, hyphens. Refuse
      // anything else so users don't accidentally add junk that can never
      // match.
      console.warn(`[settings] ignoring invalid bundle ID "${raw}"`);
      return;
    }
    const key = category === 'coding' ? 'codingBundleIds' : 'distractorBundleIds';
    // Read current value to dedupe. We could just call update() and let
    // main dedupe, but checking here gives instant UI feedback (input
    // clears, no "added" flicker if it was a dupe).
    hunter.settings.get()
      .then((settings) => {
        const current = settings.monitoring?.[key] || [];
        if (current.includes(id)) return;    // silent no-op on dupe
        const next = [...current, id];
        return hunter.settings.update({ monitoring: { [key]: next } });
      })
      .catch((err) => console.error(`[settings] ${category} add failed:`, err));
  }

  /**
   * Remove a bundle ID from one of the user override lists.
   *
   * @param {'coding'|'distractor'} category
   * @param {string} id
   */
  function removeBundleId(category, id) {
    const key = category === 'coding' ? 'codingBundleIds' : 'distractorBundleIds';
    hunter.settings.get()
      .then((settings) => {
        const current = settings.monitoring?.[key] || [];
        const next = current.filter((x) => x !== id);
        if (next.length === current.length) return; // already gone
        return hunter.settings.update({ monitoring: { [key]: next } });
      })
      .catch((err) => console.error(`[settings] ${category} remove failed:`, err));
  }

  // Wire up the Add buttons + Enter key on the inputs.
  $codingAdd.addEventListener('click', () => {
    addBundleId('coding', $codingInput.value);
    $codingInput.value = '';
    $codingInput.focus();
  });
  $codingInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $codingAdd.click();
    }
  });
  $distractorAdd.addEventListener('click', () => {
    addBundleId('distractor', $distractorInput.value);
    $distractorInput.value = '';
    $distractorInput.focus();
  });
  $distractorInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $distractorAdd.click();
    }
  });

  // Initial render of the chip lists. Same boot read as the sliders.
  // Note: the boot read happens once at the top of this IIFE; we read
  // again here so we can populate the chips with the same value.
  // (Cheap — one IPC round-trip, cached in main.)
  let lastSettings = null;     // cached for the onChanged callback below
  function refreshChipsFromSettings(settings) {
    lastSettings = settings;
    renderChips($codingChips, settings.monitoring?.codingBundleIds || [], 'coding');
    renderChips($distractorChips, settings.monitoring?.distractorBundleIds || [], 'distractor');
  }

  // Replace the inline init read with one that also refreshes chips.
  // We can't add to the existing try block cleanly (it lives earlier
  // in the file), so we re-read here. The two reads will agree — main
  // returns the same object until something changes it.
  hunter.settings.get()
    .then(refreshChipsFromSettings)
    .catch((err) => console.error('[settings] failed to read initial chip lists:', err));

  // Live-update chips when main broadcasts a settings change (the popover
  // itself also writes here, so this handles: another window edited
  // settings, or the user's own add/remove completing).
  if (typeof hunter.settings.onChanged === 'function') {
    hunter.settings.onChanged((settings) => {
      // Skip re-render if we caused the change ourselves — already
      // updated optimistically by addBundleId/removeBundleId? We don't
      // do optimistic updates here (we wait for the IPC round-trip),
      // so re-rendering on every broadcast is fine and idempotent.
      refreshChipsFromSettings(settings);
    });
  }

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

  // ---------------------------------------------------------------- Reset XP (M3.6)

  /**
   * Two-state machine for the Reset XP block:
   *   - confirming=false → #reset-xp-idle is visible, #reset-xp-confirm
   *     is hidden. The user can click "Reset XP" to enter confirming.
   *   - confirming=true  → #reset-xp-confirm is visible, the text input
   *     is focused, the user must type the rank letter. #reset-xp-idle
   *     is hidden.
   *
   * The `hidden` attribute on each row is the source of truth — JS
   * just sets/unsets it. Same pattern as M3.4's quest HUD.
   *
   * Why two states instead of one confirmation dialog: the "type your
   * rank" prompt IS the deterrent. An additional click would add state
   * without adding safety. GitHub's "type the repo name" UX is
   * always-visible in the danger zone; we mirror that.
   */
  let confirming = false;

  function setConfirming(next) {
    confirming = next;
    $resetXpIdle.hidden = confirming;
    $resetXpConfirm.hidden = !confirming;
    $resetXpError.hidden = true;
    $resetXpError.textContent = '';
    if (confirming) {
      // Pre-fill the placeholder letter in the button label so the
      // user knows what to type without having to read a separate
      // instruction. The input itself is empty — they must still
      // type it themselves.
      $resetXpConfirmLetter.textContent = currentRankLetter;
      $resetXpInput.value = '';
      $resetXpConfirmBtn.disabled = true;
      // Defer focus so the visible row is in the DOM when the
      // browser processes the focus call (otherwise the focus can
      // land on the document body and the input doesn't show its
      // focus ring).
      setTimeout(() => $resetXpInput.focus(), 0);
    }
  }

  // Click "Reset XP" → enter confirming state.
  $resetXp.addEventListener('click', () => {
    setConfirming(true);
  });

  // Typing in the input → enable the destructive button iff the
  // typed letter matches the cached current rank. Case-insensitive
  // (we uppercase both sides). Mirrors the M2.4c "silent no-op on
  // invalid input" posture: the button stays disabled, no inline
  // error message. The disabled state IS the signal.
  $resetXpInput.addEventListener('input', () => {
    const typed = $resetXpInput.value.trim().toUpperCase();
    $resetXpConfirmBtn.disabled = typed !== currentRankLetter;
  });

  // Click the destructive button (only reachable once the input
  // matches). Disable the button immediately to prevent double-
  // clicks while the IPC round-trip is in flight, then call
  // hunter.progress.reset(). On success, close the window so the
  // user sees the pet with the wiped state. On failure, show the
  // error inline and re-enable the button so the user can retry
  // without re-typing the rank letter.
  $resetXpConfirmBtn.addEventListener('click', async () => {
    if ($resetXpConfirmBtn.disabled) return;
    $resetXpConfirmBtn.disabled = true;
    const originalText = $resetXpConfirmBtn.textContent;
    $resetXpConfirmBtn.textContent = 'Resetting…';
    $resetXpError.hidden = true;
    $resetXpError.textContent = '';
    let result;
    try {
      result = await hunter.progress.reset();
    } catch (err) {
      // hunter.progress.reset() never rejects per its preload
      // contract (M2.4a offline-fallback posture), but be
      // defensive — a future regression shouldn't leave the user
      // staring at "Resetting…" forever.
      result = { ok: false, error: (err && err.message) ? err.message : 'unknown' };
    }
    if (result && result.ok === true) {
      // Close the window so the user sees the pet with the wiped
      // state. The pet's next /progress poll (5s) will read the
      // empty sessions table and the XP bar will snap to 0 / 0
      // at rank E. No need to force a poll from here.
      window.close();
      return;
    }
    // Failure path: stay open, show the error, re-enable the
    // button. The text input is preserved so the user can
    // click again without re-typing.
    $resetXpConfirmBtn.textContent = originalText;
    $resetXpConfirmBtn.disabled = false;
    $resetXpError.textContent = `Reset failed: ${result && result.error ? result.error : 'unknown'}`;
    $resetXpError.hidden = false;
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
