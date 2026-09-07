/**
 * timer-tracker.js — main-process state for the focus timer (v4).
 *
 * Why this is JS, not python: the v4 plan puts the countdown in main
 * so a Node setInterval can drive it. A renderer setInterval would
 * be throttled (or paused) by Chromium whenever the pet window is
 * unfocused — and the user is unfocused exactly when they're
 * supposed to be focusing. Python would also work, but introduces a
 * network round-trip per second; main is one process, one timer.
 *
 * State machine:
 *   idle  --start()-->  running  --endAt reached-->  done (once)  -->  idle
 *                     |
 *                     +--stop()-->  idle  (no XP, no onDone)
 *
 * Critical detail: time math is `Date.now()` against a stored
 * `endAt` timestamp, not a decrement counter. Node's setInterval can
 * drift by hundreds of ms over 45 minutes (the OS scheduler is
 * best-effort); subtracting from an absolute endAt is jitter-free
 * and survives a paused/dispatched event loop.
 *
 * No Electron deps. No I/O. No globals. Trivially unit-testable
 * with `node -e "..."` and a fake `getNow`.
 */

'use strict';

/** Minimum allowed timer duration in minutes. */
const MIN_MINUTES = 1;
/** Maximum allowed timer duration in minutes (8 hours). */
const MAX_MINUTES = 480;
/** How often we broadcast a tick (ms). 1Hz matches the renderer's
 *  own display cadence (mm:ss updates once per second). */
const TICK_INTERVAL_MS = 1000;

class TimerTracker {
  /**
   * @param {object} [opts]
   * @param {(payload: {durationMs: number, remainingMs: number, startedAt: string}) => void} [opts.onTick]
   *        Called every TICK_INTERVAL_MS while a timer is running.
   *        Payload is the renderer's view of the timer state.
   * @param {(payload: {durationMinutes: number}) => void} [opts.onDone]
   *        Called exactly once when the countdown reaches 0.
   *        The tracker returns to `idle` immediately after this fires.
   * @param {() => number} [opts.getNow]
   *        Returns the current epoch ms. Defaults to Date.now.
   *        Injected so tests can advance time without sleeping.
   * @param {(fn: () => void, ms: number) => NodeJS.Timeout} [opts.setIntervalFn]
   *        Injected so tests can drive the tick loop manually.
   *        Defaults to globalThis.setInterval.
   * @param {(handle: NodeJS.Timeout) => void} [opts.clearIntervalFn]
   *        Injected so tests can clear the tick loop manually.
   *        Defaults to globalThis.clearInterval.
   */
  constructor({
    onTick = () => {},
    onDone = () => {},
    getNow = () => Date.now(),
    setIntervalFn = (fn, ms) => globalThis.setInterval(fn, ms),
    clearIntervalFn = (h) => globalThis.clearInterval(h),
  } = {}) {
    this._onTick = onTick;
    this._onDone = onDone;
    this._getNow = getNow;
    this._setInterval = setIntervalFn;
    this._clearInterval = clearIntervalFn;

    /** @type {NodeJS.Timeout | null} */
    this._tickHandle = null;
    /** @type {{durationMs: number, startedAtMs: number, endAtMs: number, startedAt: string} | null} */
    this._state = null;
  }

  /**
   * @returns {{
   *   running: false
   * } | {
   *   running: true,
   *   durationMs: number,
   *   remainingMs: number,
   *   startedAt: string,
   * }}
   */
  getState() {
    if (!this._state) {
      return { running: false };
    }
    return this._snapshot();
  }

  /**
   * Start (or restart) the timer with a new duration. Replaces any
   * in-flight timer — last write wins. Duration is clamped to
   * MIN_MINUTES..MAX_MINUTES.
   *
   * @param {number} durationMinutes
   * @returns {object} the new state snapshot
   */
  start(durationMinutes) {
    const clamped = this._clampMinutes(durationMinutes);
    const now = this._getNow();
    const durationMs = clamped * 60 * 1000;

    // Replace any in-flight timer.
    this._cancelInterval();

    this._state = {
      durationMs,
      startedAtMs: now,
      endAtMs: now + durationMs,
      // ISO 8601 UTC of the start moment. The renderer can format
      // this if it ever wants to show "started at HH:MM" — v1
      // doesn't use it but the field is cheap to include.
      startedAt: new Date(now).toISOString(),
    };

    // Fire the first tick immediately so the renderer doesn't have
    // to wait up to TICK_INTERVAL_MS to see mm:ss update.
    this._emitTick();
    this._tickHandle = this._setInterval(() => this._onTickInterval(), TICK_INTERVAL_MS);

    return this._snapshot();
  }

  /**
   * Cancel the running timer. Returns to `idle`. onDone is NOT
   * fired — cancellation is silent.
   *
   * @returns {{ running: false }}
   */
  stop() {
    this._cancelInterval();
    this._state = null;
    return { running: false };
  }

  /**
   * Tear down. Idempotent. Called from the main process on app quit
   * so a stray setInterval doesn't keep the event loop alive.
   */
  dispose() {
    this._cancelInterval();
  }

  // ----------------------------------------------------------------

  _cancelInterval() {
    if (this._tickHandle !== null) {
      this._clearInterval(this._tickHandle);
      this._tickHandle = null;
    }
  }

  _clampMinutes(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return MIN_MINUTES;
    const rounded = Math.round(num);
    if (rounded < MIN_MINUTES) return MIN_MINUTES;
    if (rounded > MAX_MINUTES) return MAX_MINUTES;
    return rounded;
  }

  _snapshot() {
    // _state is non-null when this is called. Defensive check
    // anyway — TS-style.
    if (!this._state) return { running: false };
    const now = this._getNow();
    const remainingMs = Math.max(0, this._state.endAtMs - now);
    return {
      running: true,
      durationMs: this._state.durationMs,
      remainingMs,
      startedAt: this._state.startedAt,
    };
  }

  _emitTick() {
    if (!this._state) return;
    const snap = this._snapshot();
    if (snap.running) {
      this._onTick({
        durationMs: snap.durationMs,
        remainingMs: snap.remainingMs,
        startedAt: snap.startedAt,
      });
    }
  }

  /**
   * Internal: called by setInterval every TICK_INTERVAL_MS while
   * running. Two responsibilities:
   *   1. Emit a tick with the current remainingMs.
   *   2. If we've crossed endAt, fire onDone exactly once and
   *      transition to idle.
   */
  _onTickInterval() {
    if (!this._state) return; // race: dispose() between ticks

    const now = this._getNow();
    if (now >= this._state.endAtMs) {
      // Capture the duration before clearing state — onDone
      // observers may want to know "you just finished a 25m timer".
      const durationMinutes = Math.round(this._state.durationMs / 60000);
      this._cancelInterval();
      this._state = null;
      // Fire onDone LAST so observers can call getState() and see
      // the post-completion idle state without a stale read.
      try {
        this._onDone({ durationMinutes });
      } catch (err) {
        // The tracker's onDone callback is user-supplied (the IPC
        // handler in ipc.js). An exception there must not leave
        // the timer in a half-state — we've already cleared
        // _state above, so the next start() will work.
        // eslint-disable-next-line no-console
        console.error('[timer-tracker] onDone handler threw:', err);
      }
      return;
    }

    this._emitTick();
  }
}

module.exports = { TimerTracker, MIN_MINUTES, MAX_MINUTES };
