'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { shell, BrowserWindow, session: electronSession } = require('electron');

const {
  TidalAuthError,
  createPkcePair,
  createState,
  buildAuthorizeUrl,
  exchangeCode,
  readTokenClaims,
  refreshAccessToken,
  requestDeviceCode,
  pollDeviceToken,
} = require('./oauthClient');
const { LoopbackServer } = require('./loopbackServer');

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const SESSION_VERSION = 1;
const WINDOW_WIDTH = 520;
const WINDOW_HEIGHT = 760;
const APP_WINDOW_SIZE = '520,760';
const LOGIN_PARTITION = 'persist:tidal-login';
const INVALID_REFRESH_ERRORS = ['invalid_grant', 'invalid_request', 'unauthorized_client', 'invalid_client'];

// TIDAL device-code polling responses that have to be shown to the user.
const DEVICE_LOGIN_ERRORS = {
  access_denied: { code: 'DEVICE_ACCESS_DENIED', message: 'Access was denied on the TIDAL page.' },
  expired_token: { code: 'DEVICE_CODE_EXPIRED', message: 'The device code has expired. Start the sign-in again.' },
  invalid_grant: { code: 'DEVICE_CODE_EXPIRED', message: 'The device code is no longer valid. Start the sign-in again.' },
  invalid_client: { code: 'INVALID_CLIENT', message: 'TIDAL rejected the application client.' },
};

function createError(code, message) {
  const error = new Error(message);
  error.code = code;

  return error;
}

function abortError() {
  const error = new Error('Aborted');
  error.name = 'AbortError';

  return error;
}

// Only trusted TIDAL confirmation pages may be opened (link.tidal.com and tidal.com subdomains) and only over https.
function assertTrustedVerificationUrl(target) {
  let url;

  try {
    url = new URL(target);
  } catch (error) {
    throw createError('UNTRUSTED_VERIFICATION_URI', 'Invalid device code confirmation address.');
  }

  const host = url.hostname.toLowerCase();

  if (url.protocol !== 'https:' || !(host === 'link.tidal.com' || host.endsWith('.tidal.com'))) {
    throw createError('UNTRUSTED_VERIFICATION_URI', 'Untrusted device code confirmation address.');
  }

  return url;
}

// setTimeout that can be aborted through an AbortSignal.
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(ms, 0));

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Dedicated window for the TIDAL login page.
class LoginWindow {
  constructor(logger) {
    this.logger = logger;
    this.window = null;
    this.session = null;
    this.closingProgrammatically = false;
  }

  open(url, { allowCertHost, parent, onClose } = {}) {
    this.close();

    const window = new BrowserWindow({
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT,
      minWidth: 420,
      minHeight: 600,
      title: 'Sign in to TIDAL',
      autoHideMenuBar: true,
      backgroundColor: '#12151c',
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      show: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: LOGIN_PARTITION,
      },
    });

    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    const session = window.webContents.session;
    this.session = session;

    if (allowCertHost) {
      const allowedHost = allowCertHost.toLowerCase();

      session.setCertificateVerifyProc((request, callback) => {
        if (String(request.hostname).toLowerCase() === allowedHost) {
          callback(0);
          return;
        }

        // -3 = use the default Chromium verification.
        callback(-3);
      });
    }

    window.on('closed', () => {
      if (this.window === window) {
        this.window = null;
      }
      if (this.session === session) {
        this.session.setCertificateVerifyProc(null);
        this.session = null;
      }
      if (!this.closingProgrammatically) {
        onClose?.();
      }
    });

    this.window = window;
    this.logger?.info('TIDAL login window opened');

    window.loadURL(url).catch((error) => {
      this.logger?.warn(`Failed to load the login page: ${error.message}`);
    });

    return window;
  }

  close() {
    const window = this.window;
    this.window = null;
    this.closingProgrammatically = true;

    try {
      if (window && !window.isDestroyed()) {
        window.destroy();
      }

      if (this.session) {
        this.session.setCertificateVerifyProc(null);
        this.session = null;
      }
    } finally {
      this.closingProgrammatically = false;
    }
  }

  async clearPersistedSession() {
    this.close();

    const loginSession = electronSession.fromPartition(LOGIN_PARTITION);
    await loginSession.clearStorageData();
    await loginSession.clearCache();

    this.logger?.info('TIDAL login window data cleared');
  }
}

function candidatePaths(platform = process.platform) {
  if (platform === 'win32') {
    const roots = [
      process.env['PROGRAMFILES'],
      process.env['PROGRAMFILES(X86)'],
      process.env['LOCALAPPDATA'],
    ].filter(Boolean);

    return roots.flatMap((root) => [
      path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
  }

  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  }

  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
  ];
}

function findChromiumBrowser({ exists = fs.existsSync, platform = process.platform } = {}) {
  return candidatePaths(platform).find((candidate) => exists(candidate)) || null;
}

// Opens a URL in a separate Chromium window (app mode).
function launchAppWindow(url, { logger, exists, platform, spawnProcess } = {}) {
  const executable = findChromiumBrowser({ exists, platform });

  if (!executable) {
    return false;
  }

  try {
    const child = (spawnProcess || spawn)(
      executable,
      [`--app=${url}`, `--window-size=${APP_WINDOW_SIZE}`, '--no-first-run', '--no-default-browser-check'],
      { detached: true, stdio: 'ignore' },
    );

    child.on('error', (error) => {
      logger?.warn(`Failed to open the browser window: ${error.message}`);
    });
    child.unref();

    logger?.info(`Login page opened in a browser window (${path.basename(executable)})`);

    return true;
  } catch (error) {
    logger?.warn(`Failed to start the browser ${executable}: ${error.message}`);

    return false;
  }
}

// Manages the TIDAL session: sign-in through Authorization Code + PKCE, token refresh, sign-out and the public state for the UI.
class AuthService extends EventEmitter {
  constructor({ getConfig, tokenStore, certCacheDir, logger, getParentWindow, openExternal, openAppWindow }) {
    super();

    this.getConfig = getConfig;
    this.tokenStore = tokenStore;
    this.certCacheDir = certCacheDir;
    this.logger = logger;
    this.getParentWindow = getParentWindow || (() => null);
    this.openExternal = openExternal || ((url) => shell.openExternal(url));
    this.openAppWindow =
      openAppWindow || ((url) => launchAppWindow(url, { logger: this.logger?.child('browser') }));

    this.session = null;
    this.activeServer = null;
    this.deviceLogin = null;
    this.loginAbort = null;
    this.loginPromise = null;
    this.refreshPromise = null;
    this.loginWindow = new LoginWindow(logger?.child('window'));
  }

  async initialize() {
    const config = this.getConfig();
    const stored = await this.tokenStore.load();

    if (!stored) {
      return;
    }

    if (stored.clientId !== config.clientId) {
      this.logger.info('The stored session belongs to another client_id - removing it.');
      await this.tokenStore.clear();
      return;
    }

    if (!stored.refreshToken && stored.expiresAt <= Date.now()) {
      this.logger.info('The session expired and cannot be refreshed - removing it.');
      await this.tokenStore.clear();
      return;
    }

    this.session = stored;
    this.logger.info(`Session restored (user ${stored.userId ?? 'unknown'})`);
  }

  getState() {
    const config = this.getConfig();
    const base = {
      configured: Boolean(config.clientId),
      clientId: config.clientId,
      clientSource: config.clientSource,
      loginFlow: config.loginFlow,
      scopes: config.scopes,
      redirectUri: config.redirectUri,
      loginWindow: config.loginWindow,
      warnings: config.warnings,
    };

    const device = this.deviceLogin?.device
      ? {
          userCode: this.deviceLogin.device.userCode,
          verificationUri: this.deviceLogin.device.verificationUri,
          verificationUriComplete: this.deviceLogin.device.verificationUriComplete,
          expiresAt: this.deviceLogin.device.expiresAt,
          pageOpened: Boolean(this.deviceLogin.pageOpened),
        }
      : null;

    if (this.loginPromise) {
      return { ...base, status: 'pending', user: null, expiresAt: null, device };
    }

    if (!this.session) {
      return { ...base, status: 'loggedOut', user: null, expiresAt: null, device: null };
    }

    return {
      ...base,
      status: 'loggedIn',
      user: { id: this.session.userId, clientName: this.session.clientName },
      scopes: this.session.scopes,
      expiresAt: this.session.expiresAt,
      obtainedAt: this.session.obtainedAt || null,
      device: null,
    };
  }

  async login() {
    if (this.loginPromise) {
      throw createError('LOGIN_IN_PROGRESS', 'A sign-in is already in progress.');
    }

    const config = this.getConfig();
    const controller = new AbortController();
    this.loginAbort = controller;
    const promise =
      config.loginFlow === 'device'
        ? this.runDeviceLogin(config, controller.signal)
        : this.runLogin(config, controller.signal);

    this.loginPromise = promise;
    this.emitState();

    try {
      await promise;
    } finally {
      if (this.loginAbort === controller) {
        this.loginAbort = null;
      }
      this.loginPromise = null;
      this.emitState();
    }

    return this.getState();
  }

  async runLogin(config = this.getConfig(), signal = null) {
    if (!config.clientId) {
      throw createError('NOT_CONFIGURED', 'The TIDAL application Client ID is not configured.');
    }

    const pkce = createPkcePair();
    const state = createState();
    const server = new LoopbackServer({
      scheme: config.redirect.scheme,
      host: config.redirect.host,
      port: config.redirect.port,
      path: config.redirect.path,
      certCacheDir: this.certCacheDir,
      logger: this.logger.child('loopback'),
      expectedState: state,
    });

    await server.start();
    if (signal?.aborted) {
      server.close();
      throw createError('USER_CANCELLED', 'Sign-in cancelled.');
    }
    this.activeServer = server;

    try {
      const authorizeUrl = buildAuthorizeUrl({
        clientId: config.clientId,
        redirectUri: config.redirectUri,
        scopes: config.scopes,
        codeChallenge: pkce.challenge,
        state,
      });

      await this.openLoginPage(authorizeUrl, config);
      if (signal?.aborted) {
        throw createError('USER_CANCELLED', 'Sign-in cancelled.');
      }

      const params = await server.waitForCode({ timeoutMs: LOGIN_TIMEOUT_MS, expectedState: state });
      if (signal?.aborted) {
        throw createError('USER_CANCELLED', 'Sign-in cancelled.');
      }

      const token = await exchangeCode({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        code: params.code,
        codeVerifier: pkce.verifier,
        redirectUri: config.redirectUri,
        scopes: config.scopes,
      });
      if (signal?.aborted) {
        throw createError('USER_CANCELLED', 'Sign-in cancelled.');
      }

      await this.completeLogin(config, token);
    } finally {
      this.activeServer = null;
      server.close();
      this.loginWindow.close();
    }
  }

  async runDeviceLogin(config, signal = null) {
    if (!config.clientId) {
      throw createError('NOT_CONFIGURED', 'The TIDAL application Client ID is not configured.');
    }

    const device = await requestDeviceCode({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      scopes: config.scopes,
    });
    if (signal?.aborted) {
      throw createError('USER_CANCELLED', 'Sign-in cancelled.');
    }

    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (signal) {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const context = { device, controller, cancelled: false };

    this.deviceLogin = context;
    this.emitState();
    try {
      const rawUri = device.verificationUriComplete || device.verificationUri;
      const origin = rawUri ? new URL(rawUri).origin : 'TIDAL';
      this.logger.info(`Device authorization started. Confirm sign-in on ${origin}.`);
    } catch {
      this.logger.info('Device authorization started.');
    }

    try {
      if (config.autoOpenLoginPage && !controller.signal.aborted) {
        try {
          await this.openVerificationPage(config);
        } catch (error) {
          this.logger.warn(`Failed to open the TIDAL login page: ${error.message}`);
        }
      }

      if (controller.signal.aborted) {
        throw abortError();
      }

      const token = await this.pollForToken(config, device, controller.signal);
      if (context.cancelled || controller.signal.aborted) {
        throw abortError();
      }

      await this.completeLogin(config, token);
    } catch (error) {
      if (context.cancelled || controller.signal.aborted || error.name === 'AbortError') {
        throw createError('USER_CANCELLED', 'Sign-in cancelled.');
      }

      if (error instanceof TidalAuthError) {
        const mapped = DEVICE_LOGIN_ERRORS[error.oauthError];

        if (mapped) {
          throw createError(mapped.code, mapped.message);
        }
      }

      throw error;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onParentAbort);
      }
      if (this.deviceLogin === context) {
        this.deviceLogin = null;
      }

      this.emitState();
    }
  }

  async pollForToken(config, device, signal) {
    let intervalMs = Math.max(device.interval, 1) * 1000;
    const deadline = Math.min(device.expiresAt, Date.now() + LOGIN_TIMEOUT_MS);

    while (Date.now() < deadline) {
      await delay(Math.min(intervalMs, deadline - Date.now()), signal);

      if (Date.now() >= deadline) {
        break;
      }

      let result;
      try {
        result = await pollDeviceToken({
          clientId: config.clientId,
          clientSecret: config.clientSecret,
          deviceCode: device.deviceCode,
          scopes: config.scopes,
          signal,
        });
      } catch (error) {
        if (
          !signal?.aborted &&
          error instanceof TidalAuthError &&
          (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT')
        ) {
          this.logger.warn(`Transient device poll error (${error.code}); retrying.`);
          continue;
        }
        throw error;
      }

      if (result.status === 'ok') {
        return result.token;
      }

      if (result.status === 'slow_down') {
        intervalMs += 5000;
      }
    }

    throw createError('LOGIN_TIMEOUT', 'Timed out waiting for the device code confirmation. Try signing in again.');
  }

  // Device code confirmation page address to open in the browser.
  getVerificationTarget() {
    const device = this.deviceLogin?.device;

    if (!device) {
      throw createError('NO_DEVICE_LOGIN', 'There is no active device-code sign-in.');
    }

    const target = device.verificationUriComplete || device.verificationUri;

    if (!target) {
      throw createError('NO_VERIFICATION_URI', 'TIDAL did not return a confirmation address for the code.');
    }

    return target;
  }

  // Opens the TIDAL confirmation page with the code already filled in.
  async openVerificationPage(config = this.getConfig()) {
    const url = assertTrustedVerificationUrl(this.getVerificationTarget());
    let mode = 'browser';
    let appWindowOpened = false;

    if (config.loginWindow !== 'system') {
      try {
        appWindowOpened = this.openAppWindow(url.toString());
      } catch (error) {
        this.logger.warn(`Failed to open the browser window: ${error.message}`);
      }
    }

    if (appWindowOpened) {
      mode = 'app-window';
    } else {
      try {
        await this.openExternal(url.toString());
      } catch (error) {
        throw createError('OPEN_BROWSER_FAILED', `Failed to open the browser: ${error.message}`);
      }
    }

    if (this.deviceLogin) {
      this.deviceLogin.pageOpened = true;
      this.emitState();
    }

    this.logger.info(`TIDAL login page opened (${mode}): ${url.origin}`);

    return { opened: true, url: url.toString(), mode };
  }

  // Saves the session after a successful code-for-token exchange.
  async completeLogin(config, token) {
    const claims = readTokenClaims(token.accessToken);

    this.session = {
      version: SESSION_VERSION,
      sessionId: crypto.randomUUID(),
      clientId: config.clientId,
      flow: config.loginFlow,
      redirectUri: config.redirectUri,
      scopes: token.scopes.length ? token.scopes : config.scopes,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      tokenType: token.tokenType,
      expiresAt: token.expiresAt,
      userId: token.userId || (claims?.uid !== undefined && claims?.uid !== null ? String(claims.uid) : null),
      clientName: token.clientName,
      email: token.email || null,
      username: token.username || null,
      countryCode: token.countryCode || null,
      obtainedAt: Date.now(),
    };

    await this.tokenStore.save(this.session);
    this.logger.info(`Signed in (user ${this.session.userId ?? 'unknown'})`);
  }

  async openLoginPage(authorizeUrl, config) {
    const useWindow =
      config.loginWindow === 'window' || (config.loginWindow === 'auto' && config.redirect.scheme === 'https');

    if (useWindow) {
      this.logger.info('Opening the TIDAL login page in a separate window');
      this.loginWindow.open(authorizeUrl, {
        allowCertHost: config.redirect.host,
        parent: this.getParentWindow(),
        onClose: () => {
          if (this.activeServer) {
            this.activeServer.cancel();
          }
        },
      });
      return;
    }

    this.logger.info('Opening the TIDAL login page in the system browser');

    try {
      await this.openExternal(authorizeUrl);
    } catch (error) {
      throw createError('OPEN_BROWSER_FAILED', `Failed to open the browser: ${error.message}`);
    }
  }

  cancelLogin() {
    let cancelled = false;

    if (this.loginAbort && !this.loginAbort.signal.aborted) {
      this.loginAbort.abort();
      cancelled = true;
    }

    if (this.deviceLogin) {
      this.deviceLogin.cancelled = true;
      this.deviceLogin.controller.abort();
      this.loginWindow.close();
      this.logger.info('Device-code sign-in cancelled by the user');

      return true;
    }

    if (!this.activeServer) {
      if (cancelled) {
        this.loginWindow.close();
      }
      return cancelled;
    }

    this.logger.info('Sign-in cancelled by the user');
    this.activeServer.cancel();
    this.loginWindow.close();

    return true;
  }

  async logout() {
    this.cancelLogin();
    this.session = null;
    await this.tokenStore.clear();

    try {
      await this.loginWindow.clearPersistedSession();
    } catch (error) {
      this.logger.warn(`Failed to clear the login window data: ${error.message}`);
    }

    this.logger.info('The user signed out');
    this.emitState();

    return this.getState();
  }

  async refresh() {
    if (!this.refreshPromise) {
      this.refreshPromise = this.runRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }

    return this.refreshPromise;
  }

  async runRefresh() {
    const session = this.session;

    if (!session) {
      throw createError('NOT_AUTHENTICATED', 'There is no active TIDAL session.');
    }

    if (!session.refreshToken) {
      await this.logout();
      throw createError('SESSION_EXPIRED', 'The session has expired. Sign in again.');
    }

    const sessionId = session.sessionId;
    const config = this.getConfig();

    try {
      const token = await refreshAccessToken({
        clientId: session.clientId,
        clientSecret: config.clientSecret,
        refreshToken: session.refreshToken,
        scopes: session.scopes,
      });

      if (!this.session || this.session.sessionId !== sessionId) {
        throw createError('NOT_AUTHENTICATED', 'The session ended during token refresh.');
      }

      this.session = {
        ...this.session,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken || this.session.refreshToken,
        tokenType: token.tokenType,
        scopes: token.scopes.length ? token.scopes : this.session.scopes,
        expiresAt: token.expiresAt,
        obtainedAt: Date.now(),
      };

      await this.tokenStore.save(this.session);
      this.emitState();
      this.logger.info('Access token refreshed');

      return this.session.accessToken;
    } catch (error) {
      if (error instanceof TidalAuthError && INVALID_REFRESH_ERRORS.includes(error.oauthError)) {
        this.logger.warn(`TIDAL rejected the token refresh (${error.oauthError}) - ending the session`);
        await this.logout();
        throw createError('SESSION_EXPIRED', 'The session has expired. Sign in again.');
      }

      throw error;
    }
  }

  emitState() {
    this.emit('state-changed', this.getState());
  }
}

module.exports = { AuthService };
