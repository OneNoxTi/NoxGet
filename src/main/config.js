'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');

const { BUILT_IN_CLIENT_ID, BUILT_IN_CLIENT_SECRET } = require('./tidal/http');

const PROJECT_CONFIG_FILE = 'tidalConfig.json';

const DEFAULT_REDIRECT = Object.freeze({ scheme: 'http', host: '127.0.0.1', port: 53682, path: '/callback' });
const DEFAULT_SCOPES = Object.freeze(['r_usr', 'w_usr', 'w_sub']);
const LOGIN_WINDOW_MODES = Object.freeze(['auto', 'system', 'window']);
const LOGIN_FLOWS = Object.freeze(['auto', 'redirect', 'device']);

function firstNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }
  return '';
}

function readJsonFile(filePath, logger) {
  try {
    if (!fs.existsSync(filePath)) {
      return {};
    }

    const raw = fs.readFileSync(filePath, 'utf8');

    if (!raw.trim()) {
      return {};
    }

    const parsed = JSON.parse(raw);

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    logger?.warn(`Failed to read the configuration ${filePath}: ${error.message}`);
    return {};
  }
}

function normalizeScopes(value) {
  if (Array.isArray(value)) {
    const list = value.map((scope) => String(scope).trim()).filter(Boolean);
    return list.length > 0 ? list : null;
  }

  if (typeof value === 'string') {
    const list = value
      .split(/[\s,]+/)
      .map((scope) => scope.trim())
      .filter(Boolean);
    return list.length > 0 ? list : null;
  }

  return null;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function normalizeRedirect(value, warnings) {
  const redirect = { ...DEFAULT_REDIRECT };

  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const url = new URL(value.trim());
      const scheme = url.protocol.replace(':', '').toLowerCase();

      redirect.scheme = scheme;
      redirect.host = url.hostname || redirect.host;
      redirect.port = url.port ? Number(url.port) : scheme === 'https' ? 443 : 80;
      redirect.path = url.pathname && url.pathname !== '/' ? url.pathname : DEFAULT_REDIRECT.path;
    } catch (error) {
      warnings.push(
        `Could not parse the redirect URI "${value}" (${error.message}). Using ${DEFAULT_REDIRECT.scheme}://${DEFAULT_REDIRECT.host}:${DEFAULT_REDIRECT.port}${DEFAULT_REDIRECT.path}`,
      );
      return redirect;
    }
  } else if (value && typeof value === 'object') {
    if (typeof value.scheme === 'string') {
      redirect.scheme = value.scheme.toLowerCase();
    }
    if (typeof value.host === 'string' && value.host.trim()) {
      redirect.host = value.host.trim();
    }
    if (value.port !== undefined && value.port !== null && value.port !== '') {
      redirect.port = Number(value.port);
    }
    if (typeof value.path === 'string' && value.path.trim()) {
      redirect.path = value.path.trim();
    }
  }

  if (!LOOPBACK_HOSTS.has(redirect.host.toLowerCase())) {
    warnings.push(`The redirect URI host "${redirect.host}" is not loopback, using ${DEFAULT_REDIRECT.host}.`);
    redirect.host = DEFAULT_REDIRECT.host;
  }

  if (!['http', 'https'].includes(redirect.scheme)) {
    warnings.push(`The redirect URI scheme "${redirect.scheme}" is not supported, using http.`);
    redirect.scheme = 'http';
  }

  if (!Number.isInteger(redirect.port) || redirect.port < 1 || redirect.port > 65535) {
    warnings.push(`The redirect URI port "${redirect.port}" is invalid, using ${DEFAULT_REDIRECT.port}.`);
    redirect.port = DEFAULT_REDIRECT.port;
  }

  if (!redirect.path.startsWith('/')) {
    redirect.path = `/${redirect.path}`;
  }

  return redirect;
}

function buildRedirectUri(redirect) {
  const isDefaultPort =
    (redirect.scheme === 'http' && redirect.port === 80) || (redirect.scheme === 'https' && redirect.port === 443);

  return `${redirect.scheme}://${redirect.host}${isDefaultPort ? '' : `:${redirect.port}`}${redirect.path}`;
}

// Final application configuration.
function loadConfig({ logger } = {}) {
  const projectConfigPath = path.join(app.getAppPath(), PROJECT_CONFIG_FILE);
  const projectConfig = readJsonFile(projectConfigPath, logger);

  const warnings = [];

  const envClientId = firstNonEmptyString(process.env.TIDAL_CLIENT_ID);
  const projectClientId = firstNonEmptyString(projectConfig.clientId);
  const explicitClientId = envClientId || projectClientId;

  const envBuiltInRaw = process.env.TIDAL_USE_BUILT_IN_CREDENTIALS;
  const hasEnvBuiltIn = envBuiltInRaw !== undefined && String(envBuiltInRaw).trim() !== '';
  const builtInEnabled = hasEnvBuiltIn
    ? !['0', 'false', 'no', 'off'].includes(String(envBuiltInRaw).trim().toLowerCase())
    : projectConfig.useBuiltInClient !== false;
  const useBuiltIn = explicitClientId === '' && builtInEnabled;

  const clientId = explicitClientId || (useBuiltIn ? BUILT_IN_CLIENT_ID : '');
  const clientSource = envClientId ? 'env' : projectClientId ? 'project' : clientId ? 'builtin' : 'none';

  const clientSecret =
    firstNonEmptyString(process.env.TIDAL_CLIENT_SECRET, projectConfig.clientSecret) ||
    (clientSource === 'builtin' ? BUILT_IN_CLIENT_SECRET : '');

  const redirectSource = firstNonEmptyString(process.env.TIDAL_REDIRECT_URI) || projectConfig.redirect;
  const redirect = normalizeRedirect(redirectSource, warnings);

  const scopes =
    normalizeScopes(process.env.TIDAL_SCOPES) || normalizeScopes(projectConfig.scopes) || [...DEFAULT_SCOPES];

  let loginWindow = String(process.env.TIDAL_LOGIN_WINDOW || projectConfig.loginWindow || 'auto').toLowerCase();

  if (!LOGIN_WINDOW_MODES.includes(loginWindow)) {
    warnings.push(`Unknown login window mode "${loginWindow}", using auto.`);
    loginWindow = 'auto';
  }

  const loginFlowSetting = String(
    process.env.TIDAL_LOGIN_FLOW || projectConfig.loginFlow || 'auto',
  ).toLowerCase();

  let loginFlow = LOGIN_FLOWS.includes(loginFlowSetting) ? loginFlowSetting : 'auto';

  if (loginFlow !== loginFlowSetting) {
    warnings.push(`Unknown login flow "${loginFlowSetting}", using auto.`);
  }

  if (loginFlow === 'auto') {
    loginFlow = clientSource === 'builtin' ? 'device' : 'redirect';
  }

  if (loginFlow === 'redirect' && clientSource === 'builtin') {
    warnings.push(
      'The built-in TIDAL client does not accept browser sign-in (authorize answers 400). Provide your own Client ID or use the device-code sign-in.',
    );
  }

  if (loginFlow === 'device' && loginWindow === 'window') {
    warnings.push(
      'The embedded TIDAL window is blocked by bot protection, so the login page opens in a separate system browser window.',
    );
  }

  const autoOpenSetting = String(
    process.env.TIDAL_AUTO_OPEN_LOGIN ?? projectConfig.autoOpenLogin ?? 'true',
  ).toLowerCase();
  const autoOpenLoginPage = !['0', 'false', 'no', 'off'].includes(autoOpenSetting);

  if (scopes.length === 0) {
    warnings.push('The scopes list is empty - TIDAL may reject the authorization request.');
  }

  return {
    clientId,
    clientSecret,
    clientSource,
    useBuiltIn,
    redirect,
    redirectUri: buildRedirectUri(redirect),
    scopes,
    loginWindow,
    loginFlow,
    loginFlowSetting,
    autoOpenLoginPage,
    configured: Boolean(clientId),
    warnings,
    projectConfigPath,
  };
}

module.exports = { loadConfig };
