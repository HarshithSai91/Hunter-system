/**
 * quests.js — renderer entry point for the daily-quests popover.
 *
 * Mirrors the architecture of pet.js and settings.js:
 *   - Runs in a sandboxed renderer; no Node globals.
 *   - Talks to main exclusively via window.hunter.* (preload bridge).
 *   - Wraps everything in an async IIFE so we can `await` the
 *     initial quests.get() read.
 *
 * The popover polls /quests on the same 5s cadence as the pet
 * window. Each poll re-renders the <ul>. We don't need to
 * diff — the list is 4 rows, innerHTML replacement is sub-ms.
 *
 * Pause-on-blur: a popover window is `showInactive`-style for our
 * purposes (frameless, transparent, may be unfocused). Chromium
 * throttles setInterval in unfocused windows. We pause polling
 * when document.hidden so we don't waste IPC round-trips while the
 * user is away. Resume on visibilitychange.
 */

(async () => {
  'use strict';

  // ---------------------------------------------------------------- helpers

  const hunter = window.hunter;
  if (!hunter) {
    console.error('[quests] window.hunter bridge missing; preload did not run');
    return;
  }

  // Cache DOM elements once. quests.html is small.
  const $list = document.getElementById('quests-list');
  const $today = document.getElementById('quests-today');
  const $empty = document.getElementById('quests-empty');

  if (!$list || !$today || !$empty) {
    console.error('[quests] required DOM elements not found');
    return;
  }

  // Tiny HTML escape. Mirrors the in-pet version. Used to safely
  // inject quest titles via innerHTML. Only escapes the three
  // characters that matter for HTML context.
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Render the /quests snapshot. Two modes:
   *   - offline: clear the list, show the "Backend offline" placeholder.
   *   - online: clear the list, render one <li> per quest. Completed
   *     quests get the `quests__row--done` modifier (strikethrough +
   *     checkmark); incomplete quests show "X / Y min" progress.
   *
   * @param {object} snapshot
   */
  function renderQuests(snapshot) {
    if (!snapshot || snapshot.offline === true) {
      $list.innerHTML = '';
      $today.textContent = '—';
      $empty.hidden = false;
      return;
    }

    $empty.hidden = true;
    $today.textContent = `${snapshot.todayMinutes} min`;

    const rows = [];
    for (const q of snapshot.quests) {
      const check = q.completed ? '✓' : '·';
      const progress = q.completed
        ? 'done'
        : `${Math.min(snapshot.todayMinutes, q.targetMinutes)}/${q.targetMinutes} min`;
      rows.push(
        '<li class="quests__row' + (q.completed ? ' quests__row--done' : '') + '">' +
          '<span class="quests__check">' + check + '</span>' +
          '<span class="quests__name">' + escapeHtml(q.title) + '</span>' +
          '<span class="quests__progress">' + progress + '</span>' +
          '<span class="quests__reward">+' + q.rewardXp + ' XP</span>' +
        '</li>'
      );
    }
    $list.innerHTML = rows.join('');
  }

  // ---------------------------------------------------------------- polling

  // 5s matches the pet window's cadence so the two stay in sync.
  // A quest that completes in the pet's poll completes in ours
  // within the same 5s window.
  const POLL_MS = 5000;
  let pollTimer = null;

  /**
   * One /quests poll. Never throws — the bridge's quests.get() is
   * never-rejecting (offline path returns synthetic), so the only
   * way this rejects is a catastrophic IPC failure, which is
   * already logged by the IPC layer. We swallow the error here
   * to keep the contract ("returns silently on any error").
   */
  async function pollOnce() {
    if (!hunter.quests || typeof hunter.quests.get !== 'function') return;
    let snapshot;
    try {
      snapshot = await hunter.quests.get();
    } catch (_err) {
      return;
    }
    renderQuests(snapshot);
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollOnce, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // Pause on hidden, resume on visible. We DON'T poll while the
  // window is hidden — Chromium throttles setInterval in unfocused
  // windows, and the user isn't looking at the popover. Resume
  // fires an immediate poll so the data is fresh on show.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else {
      startPolling();
      pollOnce();
    }
  });

  // ---------------------------------------------------------------- boot

  // Initial render + start polling. We do one immediate poll so
  // the popover doesn't show empty for the first 5s of being open.
  pollOnce().catch((err) => console.warn('[quests] initial poll failed:', err));
  startPolling();

  console.log('[quests] popover online');
})();
