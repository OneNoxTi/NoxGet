'use strict';

// Independent process-wide cooldown gates for TIDAL OpenAPI v2 and Playback API v1.

const { createLogger } = require('../logger');

const logger = createLogger('api');

function sleep(ms, signal = null) {
  if (!(ms > 0)) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function createRateGate({
  label = 'TIDAL API',
  cooldownBaseMs = 3000,
  cooldownMaxMs = 15000,
  minSpacingMs = 600,
  adaptiveSpacingStepMs = 600,
  adaptiveSpacingMaxMs = 3000,
  adaptiveDecayStreak = 2,
  adaptiveDecayStepMs = 600,
  idleResetMs = 45000,
} = {}) {
  let cooldownUntil = 0;
  let throttleStrikes = 0;
  let lastRequestAt = 0;
  let currentSpacingMs = minSpacingMs;
  let cleanStreak = 0;

  // Progressive backoff capped by the current strike step so large static Retry-After headers do not stall the queue.
  function computeCooldownMs(retryAfterMs, strikes = 1) {
    const count = Math.max(1, Number(strikes) || 1);
    const stepCap = Math.min(cooldownMaxMs, cooldownBaseMs * Math.pow(2, count - 1));
    const retryAfter = Number(retryAfterMs);
    if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= stepCap) {
      return Math.max(cooldownBaseMs, Math.round(retryAfter));
    }
    return Math.max(cooldownBaseMs, Math.round(stepCap));
  }

  async function waitForSlot(signal = null) {
    for (;;) {
      if (signal?.aborted) return false;

      const now = Date.now();
      if (lastRequestAt > 0 && now - lastRequestAt >= idleResetMs && now >= cooldownUntil) {
        throttleStrikes = 0;
        currentSpacingMs = minSpacingMs;
        cleanStreak = 0;
      }
      const earliestAllowed = Math.max(
        cooldownUntil,
        lastRequestAt > 0 ? lastRequestAt + currentSpacingMs : 0,
      );

      if (earliestAllowed <= now) {
        lastRequestAt = now;
        return true;
      }

      await sleep(earliestAllowed - now, signal);
    }
  }

  function noteRateLimit({ retryAfterMs = null } = {}) {
    const now = Date.now();
    if (now < cooldownUntil) {
      return cooldownUntil - now;
    }
    throttleStrikes += 1;
    cleanStreak = 0;
    currentSpacingMs = Math.min(
      adaptiveSpacingMaxMs,
      currentSpacingMs + adaptiveSpacingStepMs,
    );
    const cooldownMs = computeCooldownMs(retryAfterMs, throttleStrikes);
    cooldownUntil = Math.max(cooldownUntil, now + cooldownMs);
    logger.warn(
      `${label} rate-limited (HTTP 429): cooling down ${Math.round(cooldownMs / 1000)}s ` +
        `(strike ${throttleStrikes}, spacing ${Math.round(currentSpacingMs / 100) / 10}s) before the next request.`,
    );
    return cooldownMs;
  }

  function noteSuccess() {
    if (Date.now() < cooldownUntil) return;
    throttleStrikes = 0;
    cleanStreak += 1;
    if (cleanStreak >= adaptiveDecayStreak) {
      cleanStreak = 0;
      currentSpacingMs = Math.max(minSpacingMs, currentSpacingMs - adaptiveDecayStepMs);
    }
  }

  function getCooldownUntil() {
    return cooldownUntil;
  }

  function reset() {
    cooldownUntil = 0;
    throttleStrikes = 0;
    lastRequestAt = 0;
    currentSpacingMs = minSpacingMs;
    cleanStreak = 0;
  }

  return {
    cooldownMaxMs,
    computeCooldownMs,
    getCooldownUntil,
    noteRateLimit,
    noteSuccess,
    reset,
    waitForSlot,
  };
}

const openApiGate = createRateGate({
  label: 'TIDAL OpenAPI',
  cooldownBaseMs: 3000,
  cooldownMaxMs: 15000,
  minSpacingMs: 600,
  adaptiveSpacingStepMs: 600,
  adaptiveSpacingMaxMs: 3000,
  adaptiveDecayStreak: 2,
  adaptiveDecayStepMs: 600,
  idleResetMs: 45000,
});

const playbackApiGate = createRateGate({
  label: 'TIDAL Playback API',
  cooldownBaseMs: 2500,
  cooldownMaxMs: 12000,
  minSpacingMs: 300,
  adaptiveSpacingStepMs: 400,
  adaptiveSpacingMaxMs: 2000,
  adaptiveDecayStreak: 2,
  adaptiveDecayStepMs: 400,
  idleResetMs: 45000,
});

function resetApiRateGate() {
  openApiGate.reset();
  playbackApiGate.reset();
}

module.exports = {
  API_COOLDOWN_MAX_MS: openApiGate.cooldownMaxMs,
  createRateGate,
  computeApiCooldownMs: openApiGate.computeCooldownMs,
  getApiCooldownUntil: openApiGate.getCooldownUntil,
  noteApiRateLimit: openApiGate.noteRateLimit,
  noteApiSuccess: openApiGate.noteSuccess,
  waitForApiSlot: openApiGate.waitForSlot,
  getPlaybackCooldownUntil: playbackApiGate.getCooldownUntil,
  notePlaybackRateLimit: playbackApiGate.noteRateLimit,
  notePlaybackSuccess: playbackApiGate.noteSuccess,
  waitForPlaybackSlot: playbackApiGate.waitForSlot,
  resetApiRateGate,
};
