'use strict';

// Process-wide cooldown gate for TIDAL API requests (v2 manifests and legacy playback routes).

const { createLogger } = require('../logger');

const logger = createLogger('api');

const API_COOLDOWN_BASE_MS = 4000;
const API_COOLDOWN_MAX_MS = 20000;
const API_MIN_SPACING_MS = 900;
const API_ADAPTIVE_SPACING_STEP_MS = 1000;
const API_ADAPTIVE_SPACING_MAX_MS = 4000;
const API_ADAPTIVE_DECAY_STREAK = 3;
const API_IDLE_RESET_MS = 45000;

let cooldownUntil = 0;
let throttleStrikes = 0;
let lastRequestAt = 0;
let currentSpacingMs = API_MIN_SPACING_MS;
let cleanStreak = 0;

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

// Progressive backoff (4s -> 8s -> 16s -> 20s); large static Retry-After headers are capped by the current step.
function computeApiCooldownMs(retryAfterMs, strikes = 1) {
  const count = Math.max(1, Number(strikes) || 1);
  const stepCap = Math.min(API_COOLDOWN_MAX_MS, API_COOLDOWN_BASE_MS * Math.pow(2, count - 1));
  const retryAfter = Number(retryAfterMs);
  if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= stepCap) {
    return Math.max(API_COOLDOWN_BASE_MS, Math.round(retryAfter));
  }
  return Math.max(API_COOLDOWN_BASE_MS, Math.round(stepCap));
}

// Waits until the gate allows the next TIDAL API request and claims the slot.
async function waitForApiSlot(signal = null) {
  for (;;) {
    if (signal?.aborted) return false;

    const now = Date.now();
    if (lastRequestAt > 0 && now - lastRequestAt >= API_IDLE_RESET_MS && now >= cooldownUntil) {
      throttleStrikes = 0;
      currentSpacingMs = API_MIN_SPACING_MS;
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

// Records a 429 answer: deduplicates concurrent 429s during an active cooldown and widens adaptive spacing.
function noteApiRateLimit({ retryAfterMs = null } = {}) {
  const now = Date.now();
  if (now < cooldownUntil) {
    return cooldownUntil - now;
  }
  throttleStrikes += 1;
  cleanStreak = 0;
  currentSpacingMs = Math.min(
    API_ADAPTIVE_SPACING_MAX_MS,
    currentSpacingMs + API_ADAPTIVE_SPACING_STEP_MS,
  );
  const cooldownMs = computeApiCooldownMs(retryAfterMs, throttleStrikes);
  cooldownUntil = Math.max(cooldownUntil, now + cooldownMs);
  logger.warn(
    `TIDAL API rate-limited (HTTP 429): cooling down ${Math.round(cooldownMs / 1000)}s ` +
      `(strike ${throttleStrikes}, spacing ${Math.round(currentSpacingMs / 100) / 10}s) before the next TIDAL request.`,
  );
  return cooldownMs;
}

// Records a clean answer: resets strike backoff and gradually decays adaptive spacing.
function noteApiSuccess() {
  if (Date.now() < cooldownUntil) return;
  throttleStrikes = 0;
  cleanStreak += 1;
  if (cleanStreak >= API_ADAPTIVE_DECAY_STREAK) {
    cleanStreak = 0;
    currentSpacingMs = Math.max(API_MIN_SPACING_MS, currentSpacingMs - 500);
  }
}

// Moment (epoch ms) until which TIDAL API requests must wait.
function getApiCooldownUntil() {
  return cooldownUntil;
}

// Forgets the learned cooldown and adaptive spacing.
function resetApiRateGate() {
  cooldownUntil = 0;
  throttleStrikes = 0;
  lastRequestAt = 0;
  currentSpacingMs = API_MIN_SPACING_MS;
  cleanStreak = 0;
}

module.exports = {
  API_COOLDOWN_MAX_MS,
  computeApiCooldownMs,
  getApiCooldownUntil,
  noteApiRateLimit,
  noteApiSuccess,
  resetApiRateGate,
  waitForApiSlot,
};
