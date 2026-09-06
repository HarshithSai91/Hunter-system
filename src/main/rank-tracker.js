/**
 * rank-tracker.js — main-process detection of rank transitions (M3.3).
 *
 * Pull model: the caller invokes `observe(progressSnapshot)` after each
 * /progress response (from the PROGRESS_GET IPC handler). We compare the
 * new rank to the last seen one. If it changed, return a transition
 * object; the caller broadcasts an EXPRESSION_SET('rank-up'). Otherwise
 * return null.
 *
 * State is intentionally process-local and ephemeral. A restart of
 * Electron loses "last rank" — acceptable per the v3 plan: rank-ups
 * while the app is closed are missed, not replayed. (v7 notifications
 * territory.)
 *
 * The "from" name is resolved against the rank table cached from the
 * most recent snapshot. We never hardcode E/D/C/B/A/S in main — the
 * python backend is the source of truth and ships the table on every
 * /progress response (xp.build_progress returns `ranks` as a list of
 * {name, threshold, index}). If the user tunes the thresholds in
 * python/ranks.py, main picks it up on the next poll automatically.
 *
 * Why this is JS, not python: the v3 plan (D8) explicitly puts
 * transition detection in main. Python stays pure math; main already
 * owns EXPRESSION_SET broadcasts (M2.3 added them). Pushing this
 * decision to python would re-introduce push semantics (D5: pull,
 * not push) and leak "have I shown this yet" state into /progress,
 * which would make the endpoint unsafe to call from dev tools or
 * the future dashboard.
 *
 * Pure module — no I/O, no electron deps, no globals. Trivially
 * unit-testable with `node -e "..."` (see M3.3 plan verification).
 */

'use strict';

class RankTracker {
  constructor() {
    // Sentinel: -1 means "never observed." Using -1 instead of null
    // because rankIndex is a non-negative integer from python. A real
    // poll always returns rankIndex >= 0, so the seed branch fires
    // exactly once on the first /progress response.
    this._lastRankIndex = -1;
    // Cached from the most recent snapshot's `ranks` array. We use it
    // to resolve "what rank was I before this transition?" without
    // hardcoding the E/D/C/B/A/S table in JS. Starts empty; first
    // observe() populates it.
    this._ranksByIndex = new Map();
  }

  /**
   * @param {object} snapshot  the /progress JSON response from python,
   *                           or the synthetic {offline:true,...} payload
   *                           that the main handler returns when python
   *                           is unreachable.
   * @returns {{from: string, to: string, at: string} | null}
   *          - null on first observation (seed), no change, or offline
   *          - transition object on a strict rank increase
   *
   * Side effect: mutates internal `_lastRankIndex` and `_ranksByIndex`.
   * The caller does not need to handle the side effect — it's all
   * contained here so the next call sees an up-to-date state.
   */
  observe(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;

    // Ignore offline payloads. If python is down, the rank didn't
    // change — the backend just isn't talking to us. Treating an
    // offline response as a rank change would fire a phantom
    // rank-up animation when the user comes back online.
    if (snapshot.offline === true) return null;

    // Refresh the rank-name cache from whatever ranks the backend just
    // gave us. Cheap (6 entries), idempotent, and tolerates the first
    // poll before any ranks have been received (cache stays empty, the
    // `?? '?'` fallback below handles it).
    if (Array.isArray(snapshot.ranks)) {
      this._ranksByIndex = new Map(
        snapshot.ranks
          .filter((r) => r && typeof r.index === 'number' && typeof r.name === 'string')
          .map((r) => [r.index, r.name])
      );
    }

    // Defensive: snapshot.rankIndex must be a non-negative integer. The
    // python rank_index() function already clamps, but a corrupted
    // payload shouldn't crash the main process.
    const newIndex = snapshot.rankIndex;
    if (typeof newIndex !== 'number' || !Number.isInteger(newIndex) || newIndex < 0) {
      return null;
    }

    // First observation: seed, don't trigger. Otherwise launching the
    // app after crossing a threshold offline would fake a rank-up.
    if (this._lastRankIndex === -1) {
      this._lastRankIndex = newIndex;
      return null;
    }

    // No change.
    if (newIndex === this._lastRankIndex) return null;

    // Downgrade (e.g. DB restored from an older backup). Silent. The
    // v3 plan calls for no rank-down event.
    if (newIndex < this._lastRankIndex) {
      this._lastRankIndex = newIndex;
      return null;
    }

    // Strict upgrade. Multi-rank jumps collapse to one event: the user
    // sees "you jumped to S" not "E→D→C→B→A→S." This matches
    // Solo-Leveling's "you leveled up" UX — one dramatic moment, not
    // a cascade. _lastRankIndex jumps to the new value so subsequent
    // polls don't re-fire the same transition.
    const from = this._ranksByIndex.get(this._lastRankIndex) ?? '?';
    const to = this._ranksByIndex.get(newIndex) ?? snapshot.rank ?? '?';
    this._lastRankIndex = newIndex;
    return {
      from,
      to,
      at: typeof snapshot.at === 'string' ? snapshot.at : new Date().toISOString(),
    };
  }

  /**
   * Re-seed the tracker on the next observation. Used by the
   * M3.6 Reset XP flow after a successful wipe.
   *
   * Why: today's tracker state is no longer accurate — the DB
   * has been wiped and the user is at rank E. Without reset(),
   * the next /progress poll would see newIndex=0 vs an old
   * _lastRankIndex of (say) 1, which is a downgrade, and the
   * existing code at lines 102-107 would silently swallow it
   * (the correct behavior — downgrades are silent per the M3.3
   * plan). The bar would still update on the next render. So
   * this is symmetry/insurance rather than a correctness fix
   * today. We call it anyway so the in-process state matches
   * the wiped DB exactly.
   *
   * Idempotent.
   */
  reset() {
    this._lastRankIndex = -1;
  }
}

module.exports = { RankTracker };
