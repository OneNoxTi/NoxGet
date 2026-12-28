'use strict';

// TIDAL API transport for the catalog and the player.

const auth = require('../auth');
const { createLogger } = require('../logger');

const logger = createLogger('api');
const {
  TIDAL_AUTH_URL,
  TIDAL_FALLBACK_API_URL,
  TIDAL_OPENAPI_URL,
  TIDAL_USER_AGENT,
  buildTidalHeaders,
  buildTidalApiUrl,
} = require('./http');

const { loadSavedSession, refreshSession } = auth;
const {
  API_COOLDOWN_MAX_MS,
  waitForApiSlot,
  noteApiRateLimit,
  noteApiSuccess,
} = require('./rateGate');

// Formats are requested in the order TIDAL should prefer them; the response
// tells which ones the account can actually stream.
const TRACK_MANIFEST_FORMATS = 'FLAC_HIRES,FLAC,AACLC,HEAACV1';

// Retry through the shared cooldown gate on transient failures or 429.
const MANIFEST_MAX_ATTEMPTS = 3;
const MANIFEST_REQUEST_TIMEOUT_MS = 30000;
const MANIFEST_TRANSIENT_BASE_DELAY_MS = 1000;

let cachedClientToken = null;
let clientTokenInFlight = null;

function parseRetryAfterMs(res) {
  const raw = res?.headers?.get?.('retry-after');
  if (!raw) return null;

  const trimmed = String(raw).trim();
  const seconds = Number(trimmed);
  let delayMs = null;

  if (Number.isFinite(seconds)) {
    delayMs = Math.ceil(seconds * 1000);
  } else {
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      delayMs = parsedDate - Date.now();
    }
  }

  if (delayMs === null || !Number.isFinite(delayMs) || delayMs <= 0) {
    return null;
  }
  return Math.min(API_COOLDOWN_MAX_MS, Math.max(0, delayMs));
}

async function getClientCredentialsToken(forceRefresh = false) {
  const clientId = auth.CLIENT_ID;
  if (forceRefresh) {
    cachedClientToken = null;
  } else if (
    cachedClientToken &&
    cachedClientToken.clientId === clientId &&
    Date.now() < cachedClientToken.expiresAt - 60_000
  ) {
    return cachedClientToken.accessToken;
  }

  if (clientTokenInFlight && clientTokenInFlight.clientId === clientId) {
    return clientTokenInFlight.promise;
  }

  const promise = (async () => {
    let res;
    try {
      res = await fetch(`${TIDAL_AUTH_URL}/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${auth.BASIC_AUTH}`,
        },
        body: new URLSearchParams({
          client_id: clientId,
          grant_type: 'client_credentials',
        }).toString(),
        signal: AbortSignal.timeout(30000),
      });
    } catch (err) {
      throw new Error('Network error: unable to connect to TIDAL. Please check your connection.');
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      if (res.status === 403 || res.status === 451) {
        throw new Error(`TIDAL connection blocked (HTTP ${res.status}). Please check your connection.`);
      }
      throw new Error('Please sign in to your TIDAL account to search the catalog.');
    }

    cachedClientToken = {
      clientId,
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    };
    return cachedClientToken.accessToken;
  })();

  const entry = { clientId, promise };
  clientTokenInFlight = entry;
  try {
    return await promise;
  } finally {
    if (clientTokenInFlight === entry) {
      clientTokenInFlight = null;
    }
  }
}

async function getApiContext(forceRefresh = false) {
  let saved = await loadSavedSession();
  if (saved && (saved.accessToken || saved.refreshToken)) {
    if (
      forceRefresh ||
      !saved.accessToken ||
      (saved.expiresAt && Date.now() > saved.expiresAt - 60_000)
    ) {
      const state = await refreshSession(forceRefresh);
      if (!state || !state.loggedIn) {
        saved = null;
      } else {
        saved = await loadSavedSession();
      }
    }
    if (saved && saved.accessToken) {
      return {
        accessToken: saved.accessToken,
        countryCode: saved.countryCode || 'US',
        isUserToken: true,
      };
    }
  }

  const clientToken = await getClientCredentialsToken();
  return {
    accessToken: clientToken,
    countryCode: 'US',
    isUserToken: false,
  };
}

async function tidalApiRequest(pathWithQuery) {
  let ctx = await getApiContext(false);
  let url = buildTidalApiUrl(pathWithQuery, ctx.countryCode);

  const makeHeaders = (token) =>
    buildTidalHeaders(token, { clientId: auth.CLIENT_ID });

  let res;
  try {
    res = await fetch(url, {
      headers: makeHeaders(ctx.accessToken),
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new Error('Network error: unable to connect to TIDAL. Please check your connection.');
  }

  if (res.status === 401 || res.status === 403) {
    const wasUserToken = ctx.isUserToken;
    let retriedWithClientToken = false;

    if (wasUserToken) {
      ctx = await getApiContext(true);
      url = buildTidalApiUrl(pathWithQuery, ctx.countryCode);
      retriedWithClientToken = !ctx.isUserToken;
      try {
        const retryRes = await fetch(url, {
          headers: makeHeaders(ctx.accessToken),
          signal: AbortSignal.timeout(30000),
        });
        discardResponseBody(res);
        res = retryRes;
      } catch {
        discardResponseBody(res);
        res = null;
      }
    }

    if (res && (res.status === 401 || res.status === 403) && !retriedWithClientToken) {
      try {
        const clientToken = await getClientCredentialsToken(!wasUserToken && res.status === 401);
        const fallbackUrl = buildTidalApiUrl(pathWithQuery, 'US');
        const clientRes = await fetch(fallbackUrl, {
          headers: makeHeaders(clientToken),
          signal: AbortSignal.timeout(30000),
        });
        if (clientRes.ok) {
          discardResponseBody(res);
          res = clientRes;
        } else {
          discardResponseBody(clientRes);
        }
      } catch {}
    }
  }

  if (!res) {
    throw new Error('Network error: unable to connect to TIDAL. Please check your connection.');
  }

  if (res.status === 429) {
    const fallbackUrl = buildTidalApiUrl(pathWithQuery, ctx.countryCode, TIDAL_FALLBACK_API_URL);
    try {
      const retryRes = await fetch(fallbackUrl, {
        headers: makeHeaders(ctx.accessToken),
        signal: AbortSignal.timeout(30000),
      });
      discardResponseBody(res);
      res = retryRes;
    } catch {
      discardResponseBody(res);
      throw new Error('Network error: unable to connect to TIDAL. Please check your connection.');
    }
  }

  if (res.status === 404) {
    discardResponseBody(res);
    const error = new Error('Requested resource not found on TIDAL');
    error.status = 404;
    throw error;
  }

  if (res.status === 403 || res.status === 451) {
    const detail = await res.text().catch(() => '');
    logger.warn(`TIDAL API ${res.status}: ${detail.slice(0, 240)}`);
    const error = new Error(`TIDAL request blocked (HTTP ${res.status}). Please check your connection.`);
    error.status = res.status;
    throw error;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(
      data.userMessage || data.error || `TIDAL API error (${res.status})`,
    );
    error.status = res.status;
    error.retryAfterMs = parseRetryAfterMs(res);
    throw error;
  }

  return data;
}

function buildManifestHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/vnd.api+json',
    'User-Agent': TIDAL_USER_AGENT,
  };
}

function createAbortedManifestError() {
  const error = new Error('Manifest request cancelled');
  error.code = 'ABORTED';
  return error;
}

function discardResponseBody(res) {
  try {
    Promise.resolve(res?.body?.cancel?.()).catch(() => {});
  } catch {}
}

function sleepUnlessAborted(ms, signal = null) {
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

// Resolves a track's DASH manifest via OpenAPI v2; returns null for anonymous sessions or 404.
async function requestTrackManifest(trackId, { formats = TRACK_MANIFEST_FORMATS, signal = null, maxAttempts = MANIFEST_MAX_ATTEMPTS } = {}) {
  const id = String(trackId ?? '').trim();
  if (!id) return null;

  const attemptsLimit = Math.max(1, Math.min(MANIFEST_MAX_ATTEMPTS, Number(maxAttempts) || MANIFEST_MAX_ATTEMPTS));

  let ctx = await getApiContext(false);
  if (!ctx.isUserToken) return null;

  const requestedFormats = String(formats || '').trim() || TRACK_MANIFEST_FORMATS;
  const buildUrl = (countryCode) => {
    const params = new URLSearchParams({
      formats: requestedFormats,
      manifestType: 'MPEG_DASH',
      usage: 'PLAYBACK',
      adaptive: 'false',
      uriScheme: 'HTTPS',
      countryCode: countryCode || 'US',
    });
    return `${TIDAL_OPENAPI_URL}/trackManifests/${encodeURIComponent(id)}?${params.toString()}`;
  };
  let url = buildUrl(ctx.countryCode);

  const requestSignal = () => (
    signal
      ? AbortSignal.any([AbortSignal.timeout(MANIFEST_REQUEST_TIMEOUT_MS), signal])
      : AbortSignal.timeout(MANIFEST_REQUEST_TIMEOUT_MS)
  );

  let lastError = null;

  for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
    const slotGranted = await waitForApiSlot(signal);
    if (!slotGranted) throw createAbortedManifestError();

    let res = null;
    try {
      res = await fetch(url, {
        headers: buildManifestHeaders(ctx.accessToken),
        signal: requestSignal(),
      });
    } catch {
      if (signal?.aborted) throw createAbortedManifestError();
      lastError = new Error('Network error: unable to reach the TIDAL manifest service.');
    }

    if (res && (res.status === 401 || res.status === 403) && ctx.isUserToken) {
      ctx = await getApiContext(true);
      if (ctx.isUserToken) {
        url = buildUrl(ctx.countryCode);
        try {
          const retryRes = await fetch(url, {
            headers: buildManifestHeaders(ctx.accessToken),
            signal: requestSignal(),
          });
          discardResponseBody(res);
          res = retryRes;
        } catch {
          discardResponseBody(res);
          if (signal?.aborted) throw createAbortedManifestError();
          lastError = new Error('Network error: unable to reach the TIDAL manifest service.');
          res = null;
        }
      }
    }

    if (!res) {
      if (attempt < attemptsLimit) {
        await sleepUnlessAborted(MANIFEST_TRANSIENT_BASE_DELAY_MS * attempt, signal);
        continue;
      }
      throw lastError || new Error('Network error: unable to reach the TIDAL manifest service.');
    }

    if (res.status === 404) {
      discardResponseBody(res);
      return null;
    }

    if (res.status === 429) {
      const retryAfterMs = parseRetryAfterMs(res);
      discardResponseBody(res);
      const cooldownMs = noteApiRateLimit({ retryAfterMs });
      lastError = new Error(
        `TIDAL manifest request failed (HTTP 429): TIDAL rate-limited the stream lookup, ` +
          `cooling down ${Math.round(cooldownMs / 1000)}s.`,
      );
      lastError.status = 429;
      lastError.retryAfterMs = cooldownMs;
      logger.debug(
        `Manifest request for track ${id} was rate-limited (attempt ${attempt}/${attemptsLimit}).`,
      );
      // The next iteration waits out the shared cooldown in `waitForApiSlot`.
      continue;
    }

    if (!res.ok) {
      discardResponseBody(res);
      lastError = new Error(`TIDAL manifest request failed (HTTP ${res.status})`);
      lastError.status = res.status;
      // A server-side failure is worth another attempt; any other 4xx answer
      // (403/451, bad request) is final.
      if (res.status >= 500 && attempt < attemptsLimit) {
        await sleepUnlessAborted(MANIFEST_TRANSIENT_BASE_DELAY_MS * attempt, signal);
        continue;
      }
      throw lastError;
    }

    noteApiSuccess();

    const data = await res.json().catch(() => null);
    const attributes = data?.data?.attributes;
    if (!attributes || !Array.isArray(attributes.formats)) {
      return null;
    }

    return {
      formats: attributes.formats.filter((format) => typeof format === 'string'),
      trackPresentation: typeof attributes.trackPresentation === 'string' ? attributes.trackPresentation : null,
      uri: typeof attributes.uri === 'string' ? attributes.uri : null,
    };
  }

  throw lastError || new Error('TIDAL manifest request failed');
}

module.exports = {
  getApiContext,
  parseRetryAfterMs,
  requestTrackManifest,
  tidalApiRequest,
};
