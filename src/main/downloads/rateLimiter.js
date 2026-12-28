'use strict';

// Adaptive download pacing: short pauses while TIDAL answers cleanly, widening
// pauses (and a 429 backoff floor) once the services push back.

const DEFAULT_TRACK_DELAY_MS = 1000;
const DEFAULT_RELEASE_GAP_MS = 2500;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 4000;
const PAUSE_SLICE_MS = 250;
// A throttle doubles the base pause; a clean streak of tracks takes one step back.
const PACING_STRIKE_STEPS = 2;
const PACING_DECAY_STREAK = 3;
const PACING_IDLE_RESET_MS = 45000;

function defaultDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDelayResolver(value, fallbackMs) {
  if (typeof value === 'function') {
    return (job) => {
      const ms = Number(value(job));
      return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
    };
  }
  if (value === undefined || value === null) {
    return () => fallbackMs;
  }
  const numeric = Number(value);
  const ms = Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : 0;
  return () => ms;
}

class DownloadRateLimiter {
  constructor({
    trackDelayMs = DEFAULT_TRACK_DELAY_MS,
    releaseGapMs = DEFAULT_RELEASE_GAP_MS,
    backoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
    sliceMs = PAUSE_SLICE_MS,
    delayFn = defaultDelay,
  } = {}) {
    this.getTrackDelayMs = createDelayResolver(trackDelayMs, DEFAULT_TRACK_DELAY_MS);
    this.getReleaseGapMs = createDelayResolver(releaseGapMs, DEFAULT_RELEASE_GAP_MS);
    this.getBackoffMs = createDelayResolver(backoffMs, DEFAULT_RATE_LIMIT_BACKOFF_MS);
    const slice = Math.round(Number(sliceMs));
    this.sliceMs = Number.isFinite(slice) && slice > 0 ? slice : PAUSE_SLICE_MS;
    this.delayFn = typeof delayFn === 'function' ? delayFn : defaultDelay;
    // Throttle strikes widen every pause that follows; clean tracks walk them back.
    this.strikes = 0;
    this.cleanStreak = 0;
    this.lastActivityAt = 0;
  }

  touchActivity() {
    this.lastActivityAt = Date.now();
  }

  _maybeResetAfterIdle() {
    const now = Date.now();
    if (this.lastActivityAt > 0 && now - this.lastActivityAt >= PACING_IDLE_RESET_MS) {
      this.strikes = 0;
      this.cleanStreak = 0;
    }
    this.lastActivityAt = now;
  }

  // Pause multiplier learned from throttles: 1x, 2x, 4x.
  pacingScale() {
    return Math.pow(2, Math.min(this.strikes, PACING_STRIKE_STEPS));
  }

  // Any 429 in the flow (a failed track or a segment that recovered) widens the pacing.
  noteThrottle() {
    this._maybeResetAfterIdle();
    this.strikes = Math.min(PACING_STRIKE_STEPS, this.strikes + 1);
    this.cleanStreak = 0;
    return this.pacingScale();
  }

  // A track that ran without a single throttle walks the pacing back towards its base.
  noteClean() {
    this._maybeResetAfterIdle();
    if (this.strikes <= 0) return;
    this.cleanStreak += 1;
    if (this.cleanStreak >= PACING_DECAY_STREAK) {
      this.cleanStreak = 0;
      this.strikes -= 1;
    }
  }

  reset() {
    this.strikes = 0;
    this.cleanStreak = 0;
    this.lastActivityAt = 0;
  }

  trackPauseMs(job, { throttled = false } = {}) {
    this._maybeResetAfterIdle();
    const trackDelayMs = Math.round(this.getTrackDelayMs(job) * this.pacingScale());
    if (!throttled) return trackDelayMs;
    return Math.max(trackDelayMs, this.getBackoffMs(job));
  }

  releasePauseMs(job, { throttled = false } = {}) {
    this._maybeResetAfterIdle();
    const releaseGapMs = Math.round(this.getReleaseGapMs(job) * this.pacingScale());
    if (!throttled) return releaseGapMs;
    return Math.max(releaseGapMs, this.getBackoffMs(job));
  }

  async wait(ms, isCancelled = () => false) {
    let remaining = Math.max(0, Math.round(Number(ms) || 0));
    while (remaining > 0) {
      if (isCancelled()) return false;
      const slice = Math.min(remaining, this.sliceMs);
      await this.delayFn(slice);
      remaining -= slice;
    }
    return !isCancelled();
  }
}

module.exports = {
  DEFAULT_TRACK_DELAY_MS,
  DEFAULT_RELEASE_GAP_MS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  PAUSE_SLICE_MS,
  DownloadRateLimiter,
};
