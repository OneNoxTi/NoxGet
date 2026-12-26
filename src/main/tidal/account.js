'use strict';

// TIDAL account data and the public session state.

const { TIDAL_API_URL, buildTidalHeaders } = require('./http');
const { TidalAuthError } = require('./oauthClient');

// GET request to the TIDAL API with the user token.
async function tidalGet(url, accessToken, { log = () => {} } = {}) {
  let res;

  try {
    res = await fetch(url, {
      headers: buildTidalHeaders(accessToken, { includeClientToken: false }),
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new TidalAuthError(
      'NETWORK_ERROR',
      'Network error connecting to TIDAL. Please check your connection.',
    );
  }

  if (res.status === 401) {
    throw new TidalAuthError('UNAUTHORIZED', 'Unauthorized', { status: 401 });
  }

  if (!res.ok) {
    let detail = '';
    let parsed = null;

    try {
      detail = await res.text();
      parsed = JSON.parse(detail);
    } catch {}

    log(`TIDAL ${new URL(url).pathname} -> HTTP ${res.status} ${detail.slice(0, 240)}`);

    if (res.status === 403 && parsed?.subStatus === 11004) {
      throw new TidalAuthError(
        'MISSING_SCOPE',
        parsed.userMessage || 'Token is missing required scope.',
        { status: 403 },
      );
    }

    return null;
  }

  return res.json().catch(() => null);
}

// TIDAL account and subscription data.
async function fetchAccountInfo(accessToken, known = {}, options = {}) {
  const { log = () => {} } = options;
  const userId = known.userId || null;
  let countryCode = known.countryCode || 'US';

  const account = {
    userId,
    countryCode,
    email: known.email || null,
    username: known.username || null,
    firstName: known.firstName || null,
    lastName: known.lastName || null,
    subscription: known.subscription || 'unknown',
    subType: known.subType || 'UNKNOWN',
    validUntil: known.validUntil || null,
    highestSoundQuality: known.highestSoundQuality || null,
  };

  if (!userId) {
    return account;
  }

  const encodedUserId = encodeURIComponent(userId);
  // /sessions requires a playback scope; /users/{id} only needs r_usr.
  const userData = await tidalGet(
    `${TIDAL_API_URL}/users/${encodedUserId}?countryCode=${encodeURIComponent(countryCode)}`,
    accessToken,
    { log },
  );

  if (userData) {
    account.email = userData.email || account.email;
    account.username = userData.username || account.username;
    account.firstName = userData.firstName || account.firstName;
    account.lastName = userData.lastName || account.lastName;
    account.countryCode = userData.countryCode || account.countryCode;
    countryCode = account.countryCode;
  }

  let subData = null;

  try {
    subData = await tidalGet(
      `${TIDAL_API_URL}/users/${encodedUserId}/subscription?countryCode=${encodeURIComponent(countryCode)}`,
      accessToken,
      { log },
    );
  } catch (error) {
    if (error.code !== 'MISSING_SCOPE') {
      throw error;
    }
  }

  if (subData) {
    account.subType = subData.subscription?.type || 'UNKNOWN';
    account.validUntil = subData.validUntil || null;
    account.highestSoundQuality = subData.highestSoundQuality || null;
    log(
      `subscription: status=${subData.status} type=${account.subType} quality=${account.highestSoundQuality}`,
    );

    const validUntilTs = subData.validUntil ? new Date(subData.validUntil).getTime() : null;
    const validUntilOk = validUntilTs === null || !Number.isFinite(validUntilTs) || validUntilTs > Date.now();
    const isActive =
      (subData.status === 'ACTIVE' || subData.premiumAccess === true) &&
      validUntilOk &&
      account.subType !== 'FREE';

    account.subscription = isActive ? 'premium' : 'expired';
  }

  return account;
}

function getAccountName(s) {
  return s.email || s.username || (s.userId ? String(s.userId) : '');
}

// Public session state for the renderer: without tokens.
function toPublicState(s, extra = {}) {
  if (!s) {
    return { loggedIn: false, ...extra };
  }

  const fullName = [s.firstName, s.lastName].filter(Boolean).join(' ') || null;

  return {
    loggedIn: true,
    login: getAccountName(s),
    email: s.email || null,
    username: s.username || null,
    fullName,
    userId: s.userId || null,
    countryCode: s.countryCode || null,
    subscription: s.subscription || 'expired',
    subType: s.subType || 'UNKNOWN',
    validUntil: s.validUntil || null,
    highestSoundQuality: s.highestSoundQuality || null,
    lastRefreshedAt: s.lastRefreshedAt || null,
    offline: false,
    ...extra,
  };
}

module.exports = {
  TidalAuthError,
  fetchAccountInfo,
  toPublicState,
};
