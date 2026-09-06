/**
 * quest-tracker.js — main-process detection of quest completions (M3.4).
 *
 * Pull model: the caller invokes `observe(questsSnapshot)` after each
 * /quests response (from the QUESTS_GET IPC handler). We compare the
 * new set of completed quest IDs to the last seen one. Any new IDs
 * are returned as a transitions list; the caller broadcasts an
 * EXPRESSION_SET('quest-complete') for each, which the renderer
 * plays as a 3s transient (via the existing playTransient() function
 * that M3.3 set up).
 *
 * State is intentionally process-local and ephemeral. A restart of
 * Electron loses "what was the last completed set" — but each /quests
 * call also calls recompute_completions() in python, so on the next
 * poll after restart, this tracker sees all currently-completed
 * quests as "new" and would fire a cascade of transient animations.
 *
 * To prevent that, the first observation is a SEED: we record the
 * completed set silently and return []. Only subsequent observations
 * can produce transitions. This matches the RankTracker pattern
 * (src/main/rank-tracker.js:62-122) and gives a fresh-install user
 * (or a post-restart Electron) a clean state without spurious
 * celebrations.
 *
 * Multi-quest completion in a single /quests response (e.g. user
 * crosses both 1h and 2h thresholds on the same focus block) fires
 * one transient per quest. The renderer's playTransient() handles
 * serialization (a transient in flight defers the next; last one
 * wins), so the user sees one celebration at a time, in order.
 *
 * Why this is JS, not python: mirror of the RankTracker decision
 * (D8 in the M3.3 plan). Python stays pure math; transition
 * detection is presentation logic that the existing main-process
 * broadcastExpression() already serves. Pushing this decision to
 * python would re-introduce push semantics (D5: pull, not push)
 * and leak "have I shown this yet" state into /quests, which would
 * make the endpoint unsafe to call from dev tools.
 *
 * Pure module — no I/O, no electron deps, no globals. Trivially
 * unit-testable with `node -e "..."`.
 */

'use strict';

class QuestTracker {
  constructor() {
    // Sentinel: null means "never observed." The first observe() call
    // seeds silently and returns []. Using null instead of an empty
    // Set() so we can distinguish "haven't seen the user" from "saw
    // the user with zero quests complete" — the latter is a real
    // post-launch state (just-installed user) and we want to seed
    // silently on it too.
    this._lastCompletedIds = null;
  }

  /**
   * @param {object} snapshot  the /quests JSON response from python,
   *                           or the synthetic {offline:true,...} payload
   *                           that the main handler returns when python
   *                           is unreachable.
   * @returns {Array<{id: number, title: string, rewardXp: number}>}
   *          - [] on first observation (seed), offline, no change, or
   *            invalid payload
   *          - one entry per newly-completed quest, in ascending id
   *            order (so the transient sequence matches the HUD's
   *            "focus 1h then 2h" progression)
   *
   * Side effect: mutates internal `_lastCompletedIds`. The caller
   * does not need to handle the side effect — it's all contained
   * here so the next call sees an up-to-date state.
   */
  observe(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return [];

    // Ignore offline payloads. If python is down, no quest completed
    // — the backend just isn't talking to us. Treating an offline
    // response as "all quests completed now" would fire a cascade of
    // phantom transient animations when the user comes back online.
    if (snapshot.offline === true) return [];

    // Validate the quests array. A malformed payload shouldn't crash
    // the main process; we return [] (silent) and let the next poll
    // try again. (This is the same defensive posture RankTracker
    // takes for `rankIndex`.)
    if (!Array.isArray(snapshot.quests)) return [];

    // Build the current set of completed quest IDs. We capture
    // title + rewardXp at the same time so the caller can render a
    // rich transient without a second IPC round-trip.
    const current = new Map(); // id -> {title, rewardXp}
    for (const q of snapshot.quests) {
      if (
        q && typeof q === 'object' &&
        typeof q.id === 'number' &&
        q.completed === true
      ) {
        current.set(q.id, {
          title: typeof q.title === 'string' ? q.title : '',
          rewardXp: typeof q.rewardXp === 'number' ? q.rewardXp : 0,
        });
      }
    }

    // First observation: seed silently. We record the state so the
    // NEXT poll can produce real transitions.
    if (this._lastCompletedIds === null) {
      this._lastCompletedIds = new Set(current.keys());
      return [];
    }

    // Compute the delta. `newlyCompleted` is the set of IDs that are
    // in `current` but were not in `last`. Sorted ascending by id
    // so the transient sequence is deterministic.
    const newlyCompleted = [];
    for (const [id, meta] of current) {
      if (!this._lastCompletedIds.has(id)) {
        newlyCompleted.push({ id, title: meta.title, rewardXp: meta.rewardXp });
      }
    }
    newlyCompleted.sort((a, b) => a.id - b.id);

    // Update state. We replace the Set, not mutate it, so a
    // subsequent observe() call sees exactly the IDs we just
    // observed. (Mutating-in-place is also fine, but the replace
    // pattern matches RankTracker's `_lastRankIndex = newIndex`
    // style and is easier to read.)
    this._lastCompletedIds = new Set(current.keys());

    return newlyCompleted;
  }

  /**
   * Re-seed the tracker on the next observation. Used by the
   * M3.6 Reset XP flow after a successful wipe.
   *
   * Why: this is a CORRECTNESS fix, not just symmetry. Without
   * reset(), the next /quests poll after a wipe would insert
   * 4 fresh quest rows with new IDs, and the tracker would
   * diff all 4 as newly-completed, firing 4 phantom
   * EXPRESSION_SET('quest-complete') transients in a row. The
   * renderer's playTransient() serializes them but the user
   * would see a 12-second celebration cascade on a clean-slate
   * launch. reset() makes the next observation a seed.
   *
   * Idempotent.
   */
  reset() {
    this._lastCompletedIds = null;
  }
}

module.exports = { QuestTracker };
