'use strict';

const crypto = require('node:crypto');

const TOKEN_ENDPOINT = 'https://auth.tidal.com/v1/oauth2/token';
const AUTHORIZE_ENDPOINT = 'https://login.tidal.com/authorize';
const DEVICE_AUTHORIZATION_ENDPOINT = 'https://auth.tidal.com/v1/oauth2/device_authorization';
const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const REQUEST_TIMEOUT_MS = 20_000;

function tokenEndpoint() {
  return process.env.TIDAL_TOKEN_ENDPOINT || TOKEN_ENDPOINT;
}

function deviceAuthorizationEndpoint() {
  return process.env.TIDAL_DEVICE_AUTHORIZATION_ENDPOINT || DEVICE_AUTHORIZATION_ENDPOINT;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') {
      return value;
    }
  }

  return null;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) {
      return value;
    }
  }

  return null;
}

class TidalAuthError extends Error {
  constructor(code, message, { status = null, oauthError = null, cause } = {}) {
    super(message);
    this.name = 'TidalAuthError';
    this.code = code;
    this.status = status;
    this.oauthError = oauthError;

    if (cause) {
      this.cause = cause;
    }
  }
}

function buildAuthorizeUrl({ clientId, redirectUri, scopes, codeChallenge, state }) {
  const url = new URL(AUTHORIZE_ENDPOINT);

  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('state', state);

  return url.toString();
}

function normalizeTokenResponse(json) {
  const expiresIn = Number(firstDefined(json.expires_in, json.expiresIn));
  const scope = firstString(json.scope, json.scopes) || '';
  const user = json.user && typeof json.user === 'object' ? json.user : {};
  const userId = firstDefined(json.user_id, json.userId, user.userId, user.id);
  const countryCode = firstString(json.country_code, json.countryCode, user.countryCode);

  return {
    accessToken: json.access_token ?? json.accessToken,
    refreshToken: firstString(json.refresh_token, json.refreshToken),
    tokenType: firstString(json.token_type, json.tokenType) || 'Bearer',
    scopes: scope ? scope.split(' ').filter(Boolean) : [],
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Date.now() + 3600 * 1000,
    userId: userId !== null && userId !== undefined ? String(userId) : null,
    clientName: firstString(json.clientName, json.client_name),
    email: firstString(json.email, user.email),
    username: firstString(json.username, user.username),
    countryCode: countryCode || null,
  };
}

async function postForm(endpoint, body, { signal } = {}) {
  let response;

  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      },
      body: new URLSearchParams(body).toString(),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw error;
    }

    if (error.name === 'TimeoutError') {
      throw new TidalAuthError(
        'TIMEOUT',
        'The TIDAL authorization request timed out.',
        { cause: error },
      );
    }

    throw new TidalAuthError(
      'NETWORK_ERROR',
      `Could not reach the TIDAL authorization server: ${error.message}`,
      { cause: error },
    );
  }

  let json = null;

  try {
    json = await response.json();
  } catch {
    json = null;
  }

  return { response, json };
}

async function requestToken(body) {
  const { response, json } = await postForm(tokenEndpoint(), body);

  if (!response.ok) {
    const description = json?.error_description || json?.error || `HTTP ${response.status}`;

    throw new TidalAuthError(
      'TOKEN_REQUEST_FAILED',
      `The TIDAL authorization server rejected the request (${response.status}): ${description}`,
      { status: response.status, oauthError: typeof json?.error === 'string' ? json.error : null },
    );
  }

  if (!json || typeof (json.access_token ?? json.accessToken) !== 'string' || (json.access_token ?? json.accessToken) === '') {
    throw new TidalAuthError('TOKEN_REQUEST_FAILED', 'The TIDAL authorization server returned a response without access_token.', {
      status: response.status,
    });
  }

  return normalizeTokenResponse(json);
}

function exchangeCode({ clientId, clientSecret, code, codeVerifier, redirectUri, scopes }) {
  const body = {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    code,
    code_verifier: codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: redirectUri,
    scope: scopes.join(' '),
  };

  return requestToken(body);
}

function refreshAccessToken({ clientId, clientSecret, refreshToken, scopes }) {
  const body = {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: scopes.join(' '),
  };

  return requestToken(body);
}

async function requestDeviceCode({ clientId, clientSecret, scopes }) {
  const { response, json } = await postForm(deviceAuthorizationEndpoint(), {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    scope: scopes.join(' '),
  });

  const oauthError = typeof json?.error === 'string' ? json.error : null;

  if (!response.ok) {
    const description = json?.error_description || json?.error || `HTTP ${response.status}`;

    throw new TidalAuthError(
      'DEVICE_CODE_FAILED',
      `TIDAL did not issue a device code (${response.status}): ${description}`,
      { status: response.status, oauthError },
    );
  }

  const deviceCode = firstString(json?.deviceCode, json?.device_code);
  const userCode = firstString(json?.userCode, json?.user_code);

  if (!deviceCode || !userCode) {
    throw new TidalAuthError('DEVICE_CODE_FAILED', 'TIDAL returned an invalid response while issuing the device code.', {
      status: response.status,
    });
  }

  const expiresIn = Number(firstDefined(json.expiresIn, json.expires_in));
  const interval = Number(json.interval);

  return {
    deviceCode,
    userCode,
    verificationUri: normalizeVerificationUri(firstDefined(json.verificationUri, json.verification_uri)),
    verificationUriComplete: normalizeVerificationUri(
      firstDefined(json.verificationUriComplete, json.verification_uri_complete),
    ),
    interval: Number.isFinite(interval) && interval > 0 ? interval : 5,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : Date.now() + 5 * 60 * 1000,
  };
}

async function pollDeviceToken({ clientId, clientSecret, deviceCode, scopes, signal }) {
  const { response, json } = await postForm(
    tokenEndpoint(),
    {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret } : {}),
      device_code: deviceCode,
      grant_type: DEVICE_GRANT_TYPE,
      ...(Array.isArray(scopes) && scopes.length ? { scope: scopes.join(' ') } : {}),
    },
    { signal },
  );

  const oauthError = typeof json?.error === 'string' ? json.error : '';

  if (oauthError === 'authorization_pending') {
    return { status: 'pending' };
  }

  if (oauthError === 'slow_down') {
    return { status: 'slow_down' };
  }

  const accessToken = json?.access_token ?? json?.accessToken;

  if (!response.ok) {
    const description = json?.error_description || json?.error || `HTTP ${response.status}`;

    throw new TidalAuthError(
      'TOKEN_REQUEST_FAILED',
      `The TIDAL authorization server rejected the request (${response.status}): ${description}`,
      { status: response.status, oauthError: oauthError || null },
    );
  }

  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new TidalAuthError('TOKEN_REQUEST_FAILED', 'The TIDAL authorization server returned a response without access_token.', {
      status: response.status,
    });
  }

  return { status: 'ok', token: normalizeTokenResponse(json) };
}

function normalizeVerificationUri(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }

  const raw = value.trim();

  if (/^https?:\/\//i.test(raw)) {
    return raw;
  }

  return `https://${raw.replace(/^\/+/, '')}`;
}

function readTokenClaims(accessToken) {
  try {
    const [, payload] = String(accessToken).split('.');

    if (!payload) {
      return null;
    }

    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function createCodeVerifier() {
  return crypto.randomBytes(48).toString('base64url');
}

function createCodeChallenge(codeVerifier) {
  return crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

function createPkcePair() {
  const verifier = createCodeVerifier();
  return { verifier, challenge: createCodeChallenge(verifier) };
}

function createState() {
  return crypto.randomBytes(24).toString('base64url');
}

module.exports = {
  TidalAuthError,
  buildAuthorizeUrl,
  exchangeCode,
  refreshAccessToken,
  requestDeviceCode,
  pollDeviceToken,
  readTokenClaims,
  createPkcePair,
  createState,
};
