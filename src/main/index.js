'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, Menu } = require('electron');

const { createLogger } = require('./logger');
const { loadConfig } = require('./config');
const { TokenStore } = require('./tidal/tokenStore');
const { AuthService } = require('./tidal/authService');
const authAdapter = require('./auth');
const downloadedQuality = require('./catalog/downloadedQuality');
const { setMainWindow, clearMainWindow, registerIpcHandlers, shutdownServices } = require('./ipc');
const { hardenWindow } = require('./security');
const { attachEditContextMenu } = require('./editContextMenu');

const isDev = process.argv.includes('--dev') || process.env.NODE_ENV === 'development';
const logger = createLogger('main');

let mainWindow = null;
let authService = null;
let bootstrapped = false;

function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.focus();

    return mainWindow;
  }

  const window = new BrowserWindow({
    width: 1024,
    height: 720,
    // 1024px is the design width of the layout: the window cannot get narrower, but it can be widened and made taller.
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: 'NoxGet',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    ...(process.platform === 'linux' ? { frame: false } : { titleBarStyle: 'hidden' }),
    backgroundColor: '#121212',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  setMainWindow(window);

  window.once('ready-to-show', () => {
    window.show();

    if (isDev) {
      window.webContents.openDevTools({ mode: 'detach' });
    }
  });

  hardenWindow(window, { logger });
  attachEditContextMenu(window.webContents, { window });

  if (isDev) {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') {
        return;
      }

      const isF12 = input.key === 'F12';
      const isDevToolsCombo = input.control && input.shift && input.key.toLowerCase() === 'i';

      if (isF12 || isDevToolsCombo) {
        event.preventDefault();
        window.webContents.toggleDevTools();
      }
    });
  }

  const sendWindowState = () => {
    if (!window.isDestroyed()) {
      window.webContents.send('window:state-changed', { isMaximized: window.isMaximized() });
    }
  };

  window.on('maximize', sendWindowState);
  window.on('unmaximize', sendWindowState);

  window.on('closed', () => {
    mainWindow = null;
    clearMainWindow(window);
    authService?.cancelLogin();
  });

  window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html')).catch((error) => {
    logger.error('Failed to load renderer', error);
  });
  mainWindow = window;

  return window;
}

async function bootstrap() {
  const config = loadConfig({ logger });

  if (!config.clientId) {
    logger.warn(`Client ID is not set. Provide it in ${config.projectConfigPath} or in the TIDAL_CLIENT_ID variable.`);
  } else if (config.clientSource === 'builtin') {
    logger.info('Using the built-in TIDAL client: device-code sign-in, the login page opens in a browser.');
  } else {
    logger.info(`Client ID from source "${config.clientSource}", login flow: ${config.loginFlow}.`);
  }

  for (const warning of config.warnings) {
    logger.warn(`Configuration: ${warning}`);
  }

  // Restore measured file quality verdicts before opening the window.
  const qualityDir = path.join(app.getPath('userData'), 'quality');
  downloadedQuality.configureDownloadedQualityStorage({
    filePath: path.join(qualityDir, 'downloaded-quality.json'),
  });

  // Remove the retired manifest-probe store if left behind by an older build.
  try {
    fs.rmSync(path.join(qualityDir, 'release-quality.json'), { force: true });
  } catch (error) {
    logger.warn(`Could not remove the retired quality store: ${error.message}`);
  }

  authService = new AuthService({
    getConfig: () => loadConfig({ logger }),
    tokenStore: new TokenStore(path.join(app.getPath('userData'), 'auth', 'session.json'), logger.child('tokens')),
    certCacheDir: path.join(app.getPath('userData'), 'certificates'),
    logger: logger.child('auth'),
    getParentWindow: () => mainWindow,
  });

  await authService.initialize();

  authAdapter.init({
    authService,
    config,
    logger: logger.child('auth-adapter'),
  });

  registerIpcHandlers();
  bootstrapped = true;

  createMainWindow();
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
let shutdownStarted = false;

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!app.isReady() || !mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    if (process.platform === 'win32') {
      app.setAppUserModelId('com.onenox.noxget');
    }
    Menu.setApplicationMenu(null);

    bootstrap().catch((error) => {
      logger.error('Failed to start the application', error);
      dialog.showErrorBox('NoxGet', `Failed to start the application:\n${error.message}`);
      app.quit();
    });
  });

  app.on('before-quit', () => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    authService?.cancelLogin();
    shutdownServices();
  });

  app.on('window-all-closed', () => {
    authAdapter.stopRefreshTimer();

    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('activate', () => {
    if (bootstrapped && BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
}
