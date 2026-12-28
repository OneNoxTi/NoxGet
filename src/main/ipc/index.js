'use strict';

const path = require('node:path');
const { app, ipcMain, shell } = require('electron');
const auth = require('../auth');
const api = require('../api');
const downloadedQuality = require('../catalog/downloadedQuality');
const downloader = require('../downloads/downloader');
const { resetApiRateGate } = require('../tidal/rateGate');
const { createLogger } = require('../logger');
const {
  isInternalAppUrl,
  isExternalHttpUrl,
  buildBlockedRoots,
  sanitizeFileName,
  validateOutputDirectory,
  validateOutputPath,
} = require('../security');
const {
  registerDownloadHandlers,
  shutdownDownloadQueue,
  resetDownloadQueueForLogout,
} = require('./downloads');
const { checkTidalConnection } = require('../tidal/http');

const logger = createLogger('ipc');

let mainWindowRef = null;

function setMainWindow(win) {
  mainWindowRef = win;
}

function getMainWindow() {
  if (!mainWindowRef || mainWindowRef.isDestroyed()) {
    return null;
  }
  return mainWindowRef;
}

function clearMainWindow(win) {
  if (mainWindowRef && win && mainWindowRef !== win) {
    return;
  }
  mainWindowRef = null;
}

function getTrustedWindow(event) {
  const webContents = event?.sender;
  if (!webContents || webContents.isDestroyed?.()) {
    return null;
  }

  const mainWindow = getMainWindow();
  if (mainWindow && mainWindow.webContents === webContents) {
    return mainWindow;
  }

  return null;
}

function assertTrustedSender(event) {
  const trustedWindow = getTrustedWindow(event);
  const senderFrame = event?.senderFrame;
  const frameUrl = senderFrame?.url || event?.sender?.getURL?.() || '';

  // IPC must come from the top-level document, not from an embedded frame.
  if (!trustedWindow || !isInternalAppUrl(frameUrl) || senderFrame?.parent) {
    throw new Error('Unauthorized IPC request');
  }

  return trustedWindow;
}

function handle(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event);
    return handler(event, ...args);
  });
}

function sendToMain(channel, payload) {
  const mainWindow = getMainWindow();
  if (mainWindow && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function broadcastState(state) {
  sendToMain('tidal:state-changed', state);
}

function blockedRoots() {
  return buildBlockedRoots({ userDataPath: app.getPath('userData') });
}

function assertSafeFile(filePath, extensions, label) {
  return validateOutputPath(filePath, {
    extensions,
    blockedRoots: blockedRoots(),
    label,
  });
}

function assertSafeDirectory(directory, label) {
  return validateOutputDirectory(directory, {
    blockedRoots: blockedRoots(),
    label,
  });
}

function requireNumericId(value, label) {
  const id = String(value ?? '');
  if (!/^\d+$/.test(id)) {
    throw new Error(`Invalid ${label}`);
  }
  return id;
}

function toSafeFileName(value, fallback) {
  const base = path.basename(String(value ?? ''));
  if (!base || base === '.' || base === '..') {
    return fallback;
  }
  const cleaned = sanitizeFileName(base);
  return cleaned || fallback;
}

const ipcContext = {
  handle,
  getMainWindow,
  sendToMain,
  assertSafeFile,
  assertSafeDirectory,
  requireNumericId,
  toSafeFileName,
};

function registerAuthAndCatalogHandlers() {
  auth.setStateCallback((state) => broadcastState(state));
  auth.setLogoutCallback(() => {
    // Active/queued jobs and learned pacing belong to the old session.
    resetDownloadQueueForLogout();
    downloader.resetDashSegmentLimiter();
    downloader.clearManifestCache();
    resetApiRateGate();
  });

  handle('tidal:get-cached', async () => {
    const saved = await auth.loadSavedSession();
    return saved ? auth.toPublicState(saved) : { loggedIn: false };
  });

  handle('tidal:get-status', async () => {
    const state = await auth.refreshSession();
    if (state.loggedIn) {
      auth.startRefreshTimer((newState) => broadcastState(newState));
    }
    return state;
  });

  handle('tidal:check-connection', async () => checkTidalConnection());

  handle('tidal:login', async () => {
    return auth.startDeviceAuth((newState) => broadcastState(newState));
  });

  handle('tidal:logout', async () => {
    return auth.logout();
  });

  handle('tidal:get-album', async (_event, rawInput) => {
    const albumId = requireNumericId(rawInput, 'album ID');
    return downloadedQuality.decorateRelease(await api.getAlbumDetails(albumId));
  });

  handle('tidal:get-artist', async (_event, artistId) => {
    const id = requireNumericId(artistId, 'artist ID');
    return downloadedQuality.decorateArtist(await api.getArtistDetails(id));
  });

  handle('tidal:search', async (_event, query) => {
    return api.search(query);
  });

  // The dimensions the downloaded files measured are kept on disk.
  handle('tidal:get-downloaded-quality', async () => ({
    records: downloadedQuality.getDownloadedQualityRecords(),
  }));

  handle('tidal:remember-downloaded-quality', async (_event, record) => {
    return downloadedQuality.rememberDownloadedQuality(record);
  });
}

function registerSystemAndWindowHandlers() {
  handle('app:get-version', () => app.getVersion());

  handle('tidal:open-external', async (_event, url) => {
    if (!isExternalHttpUrl(url)) {
      return false;
    }

    await shell.openExternal(new URL(url).toString());
    return true;
  });

  handle('window:minimize', () => {
    const mainWindow = getMainWindow();
    if (mainWindow) {
      mainWindow.minimize();
    }
  });

  handle('window:maximize', () => {
    const mainWindow = getMainWindow();
    if (!mainWindow) {
      return false;
    }

    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
    return mainWindow.isMaximized();
  });

  handle('window:close', () => {
    const mainWindow = getMainWindow();
    if (mainWindow) {
      mainWindow.close();
    }
  });

  handle('window:is-maximized', () => {
    const mainWindow = getMainWindow();
    return mainWindow ? mainWindow.isMaximized() : false;
  });
}
// Best-effort cleanup for app shutdown: abort active downloads and close the auth refresh interval so no work continues after quit.
function shutdownServices() {
  try {
    shutdownDownloadQueue();
  } catch (error) {
    logger.warn(`Failed to stop the download queue: ${error.message}`);
  }

  try {
    downloader.cancelAllDownloads();
  } catch (error) {
    logger.warn(`Failed to stop active downloads: ${error.message}`);
  }

  try {
    auth.stopRefreshTimer();
  } catch (error) {
    logger.warn(`Failed to stop the token refresh timer: ${error.message}`);
  }
}

function registerIpcHandlers() {
  registerAuthAndCatalogHandlers();
  registerSystemAndWindowHandlers();
  registerDownloadHandlers(ipcContext);
}

module.exports = {
  setMainWindow,
  clearMainWindow,
  shutdownServices,
  registerIpcHandlers,
};
