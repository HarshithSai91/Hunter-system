/**
 * xp.js — renderer entry point for the XP rank-progression popover.
 *
 * Mirrors quests.js: sandboxed renderer, async IIFE, polls /progress
 * on a 5s cadence, pauses on visibility hidden.
 *
 * Renders three things from the /progress snapshot:
 *   1. Hero card: big colored rank letter + "Rank X" + current XP
 *   2. Progress bar (% to next rank)
 *   3. Tiers list (6 rows: cleared / current / locked)
 *
 * Same defensive rankIndex clamp as pet.js:renderXpBar / xp.js:30
 * — anything outside 0..5 falls back to 0 (E).
 */

(async () => {
  'use strict';

  // ---------------------------------------------------------------- helpers

  const hunter = window.hunter;
  if (!hunter) {
    console.error('[xp] window.hunter bridge missing; preload did not run');
    return;
  }

  // Cache DOM elements once.
  const $heroLetter = document.getElementById('xp-hero-letter');
  const $heroRank = document.getElementById('xp-hero-rank');
  const $heroProgress = document.getElementById('xp-hero-progress');
  const $heroNext = document.getElementById('xp-hero-next');
  const $fill = document.getElementById('xp-fill');
  const $tiers = document.getElementById('xp-tiers');
  const $empty = document.getElementById('xp-empty');

  if (!$heroLetter || !$heroRank || !$heroProgress || !$heroNext ||
      !$fill || !$tiers || !$empty) {
    console.error('[xp] required DOM elements not found');
    return;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Render the /progress snapshot. Two modes:
   *   - offline: clear all hero + tier text, show the placeholder.
   *   - online: populate hero + progress bar + tier list.
   */
  function render(snapshot) {
    if (!snapshot || snapshot.offline === true) {
      $heroLetter.textContent = 'E';
      $heroLetter.setAttribute('data-rank', 'E');
      $heroRank.textContent = 'Rank E';
      $heroProgress.textContent = '— XP';
      $heroNext.textContent = 'Backend offline';
      $fill.style.width = '0%';
      $tiers.innerHTML = '';
      $empty.hidden = false;
      return;
    }

    $empty.hidden = true;

    // Defensive rankIndex clamp. Mirrors pet.js:renderXpBar.
    let rankIndex = typeof snapshot.rankIndex === 'number' ? snapshot.rankIndex : 0;
    if (!Number.isInteger(rankIndex) || rankIndex < 0 || rankIndex > 5) rankIndex = 0;

    // Resolve rank name. The ranks table from python is the
    // source of truth; fall back to snapshot.rank, then 'E'.
    const letter = (Array.isArray(snapshot.ranks) && snapshot.ranks[rankIndex] && snapshot.ranks[rankIndex].name)
      || snapshot.rank
      || 'E';
    const xpInRank = Math.max(0, Number(snapshot.xpInRank) || 0);
    const xpForRank = Math.max(0, Number(snapshot.xpForRank) || 0);
    const xpToNext = Math.max(0, Number(snapshot.xpToNext) || 0);
    const totalXp = Math.max(0, Number(snapshot.xp) || 0);
    const pct = xpForRank > 0 ? Math.min(100, (xpInRank / xpForRank) * 100) : 100;
    const nextName = (Array.isArray(snapshot.ranks) && snapshot.ranks[rankIndex + 1] && snapshot.ranks[rankIndex + 1].name) || null;

    // Hero
    $heroLetter.textContent = letter;
    $heroLetter.setAttribute('data-rank', letter);
    $heroRank.textContent = `Rank ${letter}`;
    $heroProgress.textContent = xpForRank > 0
      ? `${xpInRank.toLocaleString()} / ${xpForRank.toLocaleString()} XP`
      : `${totalXp.toLocaleString()} XP (max)`;
    $heroNext.textContent = nextName
      ? `${xpToNext.toLocaleString()} XP to ${nextName}`
      : 'MAX rank';

    // Progress bar
    $fill.style.width = `${pct}%`;

    // Tiers list. 6 rows: cleared / current / locked.
    const rows = [];
    for (const t of (snapshot.ranks || [])) {
      const isCurrent = t.index === rankIndex;
      const isCleared = t.index < rankIndex;
      const classes = ['xp__tier'];
      if (isCurrent) classes.push('xp__tier--current');
      if (isCleared) classes.push('xp__tier--cleared');
      rows.push(
        '<li class="' + classes.join(' ') + '">' +
          '<span class="xp__tier-letter">' + escapeHtml(t.name) + '</span>' +
          '<span class="xp__tier-name">' + (isCurrent ? 'Current' : (isCleared ? 'Cleared' : 'Locked')) + '</span>' +
          '<span class="xp__tier-threshold">' + t.threshold.toLocaleString() + ' XP</span>' +
        '</li>'
      );
    }
    $tiers.innerHTML = rows.join('');
  }

  // ---------------------------------------------------------------- polling

  const POLL_MS = 5000;
  let pollTimer = null;

  async function pollOnce() {
    if (!hunter.progress || typeof hunter.progress.get !== 'function') return;
    let snapshot;
    try {
      snapshot = await hunter.progress.get();
    } catch (_err) {
      return;
    }
    render(snapshot);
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

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else {
      startPolling();
      pollOnce();
    }
  });

  // ---------------------------------------------------------------- boot

  pollOnce().catch((err) => console.warn('[xp] initial poll failed:', err));
  startPolling();

  console.log('[xp] popover online');
})();
