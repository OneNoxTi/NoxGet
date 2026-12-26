'use strict';

// Shared constants, headers and built-in client credentials for TIDAL requests, plus the startup reachability check of the catalog.

const TIDAL_AUTH_URL = 'https://auth.tidal.com/v1/oauth2';
const TIDAL_API_URL = 'https://api.tidal.com/v1';
const TIDAL_FALLBACK_API_URL = 'https://listen.tidal.com/v1';
const TIDAL_OPENAPI_URL = 'https://openapi.tidal.com/v2';

// TIDAL/DataDome answers 403 to requests without a browser User-Agent.
const TIDAL_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const CLIENT_ID_B64 = 'ZlgySnhkbW50WldLMGl4VA==';
const CLIENT_SECRET_B64 = 'MU5tNUFmREFqeHJnSkZKYktOV0xlQXlLR1ZHbUlOdVhQUExIVlhBdnhBZz0=';

function decodeBase64(value) {
  return Buffer.from(value, 'base64').toString('utf8').trim();
}

const BUILT_IN_CLIENT_ID = decodeBase64(CLIENT_ID_B64);
const BUILT_IN_CLIENT_SECRET = decodeBase64(CLIENT_SECRET_B64);

// Headers for api.tidal.com and the account service requests.
function buildTidalHeaders(accessToken, { clientId = null, includeClientToken = true } = {}) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': TIDAL_USER_AGENT,
    Origin: 'https://listen.tidal.com',
    Referer: 'https://listen.tidal.com/',
  };

  if (includeClientToken && clientId) {
    headers['X-Tidal-Token'] = clientId;
  }

  return headers;
}

// Appends countryCode to the API path while keeping existing query params.
function buildTidalApiUrl(pathWithQuery, countryCode, baseUrl = TIDAL_API_URL) {
  const separator = pathWithQuery.includes('?') ? '&' : '?';
  return `${baseUrl}${pathWithQuery}${separator}countryCode=${encodeURIComponent(countryCode || 'US')}`;
}

const CONNECTION_TIMEOUT_MS = 5000;
const PROBE_METHOD = 'HEAD';

// Reachability check of the TIDAL catalog.
async function probeService(url, { userAgent, fetchImpl = fetch, timeoutMs = CONNECTION_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') {
    return false;
  }

  try {
    await fetchImpl(url, {
      method: PROBE_METHOD,
      headers: {
        'User-Agent': userAgent,
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return true;
  } catch {
    return false;
  }
}

function checkTidalConnection(options = {}) {
  return probeService(`${TIDAL_API_URL}/`, {
    userAgent: TIDAL_USER_AGENT,
    ...options,
  });
}

module.exports = {
  TIDAL_AUTH_URL,
  TIDAL_API_URL,
  TIDAL_FALLBACK_API_URL,
  TIDAL_OPENAPI_URL,
  TIDAL_USER_AGENT,
  BUILT_IN_CLIENT_ID,
  BUILT_IN_CLIENT_SECRET,
  buildTidalHeaders,
  buildTidalApiUrl,
  probeService,
  checkTidalConnection,
};
