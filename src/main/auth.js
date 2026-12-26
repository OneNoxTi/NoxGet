'use strict';

// Adapter between AuthService and main-process TIDAL modules (api/downloader/ipc).

const {
  BUILT_IN_CLIENT_ID,
  BUILT_IN_CLIENT_SECRET,
} = require('./tidal/http');
const { clearAllCaches } = require('./catalog/cache');
const {
  TidalAuthError,
  fetchAccountInfo,
  toPublicState,
} = require('./tidal/account');

const SESSION_REFRESH_INTERVAL_MS = 30 * 60 * 1000;
const REFRESH_MARGIN_MS = 60 * 1000;

let authService = null;
let appConfig = null;
let logger = null;

let refreshTimer = null;
let refreshInFlight = null;
let refreshInFlightForced = false;
let stateListener = null;
let stateCallback = null;
let logoutCallback = null;
let isSigningIn = false;
let catalogCacheScope = null;

function setStateCallback(cb) {
  stateCallback = typeof cb === 'function' ? cb : null;
}

function setLogoutCallback(cb) {
  logoutCallback = typeof cb === 'function' ? cb : null;
}

function init({ authService: service, config, logger: log }) {
  if (authService && stateListener && typeof authService.off === 'function') {
    authService.off('state-changed', stateListener);
    stateListener = null;
  }
  authService = service;
  appConfig = config;
  logger = log;

  clearAllCaches();
  catalogCacheScope = getCatalogCacheScope();
  bindStateListener();
}

function logAuth(message) {
  logger?.debug?.(`[auth] ${message}`);
}

function getLiveConfig() {
  return authService?.getConfig?.() || appConfig;
}

function getClientId() {
  const cfg = getLiveConfig();
  return cfg?.clientId || BUILT_IN_CLIENT_ID;
}

function getClientSecret() {
  const cfg = getLiveConfig();
  if (cfg?.clientSecret) {
    return cfg.clientSecret;
  }
  if (!cfg || cfg.clientSource === 'builtin' || !cfg.clientId) {
    return BUILT_IN_CLIENT_SECRET;
  }
  return '';
}

function getBasicAuth() {
  return Buffer.from(`${getClientId()}:${getClientSecret()}`).toString('base64');
}

function ensureAuthService() {
  if (!authService) {
    throw new Error('AuthService is not initialized');
  }

  return authService;
}

// Catalog cache key: user + Client ID.
function getCatalogCacheScope() {
  const session = authService?.session;

  if (!session || !session.accessToken) {
    return null;
  }

  return `${session.userId ?? 'unknown'}:${session.clientId ?? getClientId()}:${session.sessionId ?? ''}`;
}

function resetCatalogCaches() {
  clearAllCaches();
  catalogCacheScope = null;
}

function syncCatalogCacheScope() {
  const nextScope = getCatalogCacheScope();

  if (catalogCacheScope !== nextScope) {
    clearAllCaches();
    catalogCacheScope = nextScope;
  }
}

// Session snapshot for internal modules.
function getSessionSnapshot() {
  const session = authService?.session;

  if (!session || !session.accessToken) {
    return null;
  }

  return {
    accessToken: session.accessToken,
    refreshToken: session.refreshToken || null,
    expiresAt: session.expiresAt || null,
    clientId: session.clientId || getClientId(),
    sessionId: session.sessionId || null,
    userId: session.userId ?? null,
    clientName: session.clientName || null,
    countryCode: session.countryCode || 'US',
    email: session.email || null,
    username: session.username || null,
    firstName: session.firstName || null,
    lastName: session.lastName || null,
    subscription: session.subscription || 'unknown',
    subType: session.subType || 'UNKNOWN',
    validUntil: session.validUntil || null,
    highestSoundQuality: session.highestSoundQuality || null,
    lastRefreshedAt: session.lastRefreshedAt || session.obtainedAt || null,
  };
}

async function loadSavedSession() {
  const state = authService?.getState();

  if (!state || state.status !== 'loggedIn') {
    return null;
  }

  return getSessionSnapshot();
}

// Appends the account data to the active session and stores it.
async function enrichSession({ silent = false } = {}) {
  const service = ensureAuthService();
  const session = service.session;

  if (!session || !session.accessToken) {
    return null;
  }

  const sessionId = session.sessionId;
  try {
    const account = await fetchAccountInfo(session.accessToken, session, { log: logAuth });
    if (!service.session || service.session.sessionId !== sessionId) {
      return null;
    }

    Object.assign(service.session, account, { lastRefreshedAt: Date.now() });
    await service.tokenStore.save(service.session);
  } catch (error) {
    if (error instanceof TidalAuthError && (error.status === 401 || error.code === 'MISSING_SCOPE')) {
      throw error;
    }

    if (!silent) {
      logAuth(`Could not fetch the account data: ${error.message}`);
    }
  }

  return getSessionSnapshot();
}

function emitPublicState(state) {
  if (typeof stateCallback === 'function') {
    stateCallback(state);
  }
}

function bindStateListener() {
  if (!authService || stateListener) {
    return;
  }

  stateListener = (state) => {
    // Intermediate sign-in states must not switch the account card.
    if (state?.status === 'loggedIn') {
      syncCatalogCacheScope();
      if (!isSigningIn) {
        emitPublicState(toPublicState(getSessionSnapshot()));
      }
    } else if (state?.status === 'loggedOut') {
      stopRefreshTimer();
      resetCatalogCaches();
      try {
        logoutCallback?.();
      } catch {}
      emitPublicState({ loggedIn: false });
    }
  };

  authService.on('state-changed', stateListener);
}

// Session refresh: refreshes the token when needed and always tries to load the current account data.
function refreshSession(force = false) {
  if (refreshInFlight) {
    if (force && !refreshInFlightForced) {
      return refreshInFlight.then(() => refreshSession(true));
    }
    return refreshInFlight;
  }

  refreshInFlightForced = Boolean(force);
  const refreshPromise = (async () => {
    const service = authService;
    const session = service?.session;

    if (!session || !session.accessToken) {
      return { loggedIn: false };
    }

    try {
      const isExpiringSoon =
        !session.expiresAt || Date.now() >= session.expiresAt - REFRESH_MARGIN_MS;

      if (force || isExpiringSoon) {
        await service.refresh();
      }

      try {
        await enrichSession({ silent: true });
      } catch (error) {
        if (error.code === 'MISSING_SCOPE') {
          throw error;
        }

        if (error instanceof TidalAuthError && error.status === 401) {
          await service.refresh();
          await enrichSession({ silent: true });
        } else {
          logAuth(`Account data is unavailable: ${error.message}`);
        }
      }

      return toPublicState(getSessionSnapshot());
    } catch (error) {
      if (error.code === 'MISSING_SCOPE') {
        try {
          await service.refresh();
          await enrichSession({ silent: true });
          return toPublicState(getSessionSnapshot());
        } catch {
          await service.logout();
          return {
            loggedIn: false,
            reason: 'TIDAL token is missing required permissions. Please sign in again.',
          };
        }
      }

      if (error instanceof TidalAuthError && error.status === 401) {
        await service.logout();
        return { loggedIn: false, reason: 'TIDAL session expired. Please sign in again.' };
      }

      if (!service.session) {
        return { loggedIn: false, reason: 'TIDAL session was revoked. Please sign in again.' };
      }

      const isBlocked = error.status === 403 || error.status === 451;

      return toPublicState(getSessionSnapshot(), {
        offline: true,
        connectionBlocked: isBlocked,
        statusMessage: isBlocked
          ? `TIDAL access blocked (HTTP ${error.status}). Please check your connection.`
          : 'Offline mode',
      });
    }
  })();

  const trackedPromise = refreshPromise.finally(() => {
    if (refreshInFlight === trackedPromise) {
      refreshInFlight = null;
      refreshInFlightForced = false;
    }
  });

  refreshInFlight = trackedPromise;
  return trackedPromise;
}

function startRefreshTimer(onStateChanged) {
  if (typeof onStateChanged === 'function') {
    stateCallback = onStateChanged;
  }

  if (refreshTimer) {
    clearInterval(refreshTimer);
  }

  refreshTimer = setInterval(async () => {
    const state = await refreshSession(false);

    emitPublicState(state);

    if (!state.loggedIn) {
      stopRefreshTimer();
    }
  }, SESSION_REFRESH_INTERVAL_MS);
}

function stopRefreshTimer() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

// Sign-in through AuthService: the TIDAL page opens in the system browser and the renderer only receives the resulting public state.
async function startDeviceAuth(onStateChanged) {
  if (isSigningIn) {
    throw new Error('Sign-in is already in progress');
  }
  const service = ensureAuthService();

  if (typeof onStateChanged === 'function') {
    stateCallback = onStateChanged;
  }

  isSigningIn = true;
  try {
    await service.login();

    try {
      await enrichSession({ silent: true });
    } catch (error) {
      logAuth(`Account data is unavailable after sign-in: ${error.message}`);
    }
  } finally {
    isSigningIn = false;
  }

  const state = toPublicState(getSessionSnapshot());
  emitPublicState(state);

  if (state.loggedIn) {
    startRefreshTimer(stateCallback);
  }

  return state;
}

async function logout() {
  stopRefreshTimer();

  try {
    if (authService) {
      await authService.logout();
    }
  } finally {
    resetCatalogCaches();
  }

  return { loggedIn: false };
}

module.exports = {
  init,
  loadSavedSession,
  toPublicState,
  setStateCallback,
  setLogoutCallback,
  refreshSession,
  startRefreshTimer,
  stopRefreshTimer,
  startDeviceAuth,
  logout,
  get CLIENT_ID() {
    return getClientId();
  },
  get BASIC_AUTH() {
    return getBasicAuth();
  },
};

