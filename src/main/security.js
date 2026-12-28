'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { shell } = require('electron');

const RENDERER_ROOT = path.resolve(__dirname, '..', 'renderer');

class PathSafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PathSafetyError';
    this.code = 'UNSAFE_PATH';
  }
}

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

// Mirror of src/renderer/utils/helpers.js sanitizeFileName.
function sanitizeFileName(name) {
  let result = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/:/g, '\uA789')
    .replace(/\//g, '\u2215')
    .replace(/\\/g, '\u2216')
    .replace(/\?/g, '\uFF1F')
    .replace(/\*/g, '\u2217')
    .replace(/</g, '\u2039')
    .replace(/>/g, '\u203A')
    .replace(/\|/g, '\u2223')
    .replace(/"/g, (_match, offset, str) => {
      const prev = offset > 0 ? str[offset - 1] : '';
      return !prev || /[\s([{]/.test(prev) ? '\u201C' : '\u201D';
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (result.endsWith('...')) {
    result = result.replace(/\.{3,}$/, '\u2026');
  }
  result = result.replace(/\.+$/, (dots) => '\u2024'.repeat(dots.length));

  if (WINDOWS_RESERVED_NAME_RE.test(result)) {
    result = result.replace(/^([^.]+)/, '$1_');
  }
  return result;
}

function normalizePathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(root, target) {
  if (!root || !target) {
    return false;
  }

  const rootKey = normalizePathKey(root);
  const targetKey = normalizePathKey(target);
  const relative = path.relative(rootKey, targetKey);

  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !relative.startsWith('../') && !path.isAbsolute(relative))
  );
}

function buildBlockedRoots({
  appPath = path.resolve(__dirname, '..', '..'),
  userDataPath = '',
  platform = process.platform,
  env = process.env,
} = {}) {
  const roots = [appPath, os.tmpdir(), userDataPath];

  if (platform === 'win32') {
    roots.push(
      env.SystemRoot,
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.ProgramData,
      env.LOCALAPPDATA,
      env.APPDATA,
    );
  } else {
    roots.push('/etc', '/usr', '/bin', '/sbin', '/System', '/Library', '/Applications');
  }

  return [...new Set(roots.filter((root) => typeof root === 'string' && root.trim() !== ''))];
}

function assertAbsolute(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PathSafetyError(`${label} is not provided`);
  }

  if (value.includes('\0')) {
    throw new PathSafetyError(`${label} contains an invalid character`);
  }

  if (!path.isAbsolute(value)) {
    throw new PathSafetyError(`${label} must be an absolute path`);
  }

  if (process.platform === 'win32') {
    if (/^[\\/]{2}/.test(value)) {
      throw new PathSafetyError(`${label} cannot be a UNC or extended-length path`);
    }
    if (value.indexOf(':', 2) !== -1) {
      throw new PathSafetyError(`${label} cannot contain an alternate data stream`);
    }
  }
}

function assertNotBlocked(resolved, blockedRoots, label) {
  for (const root of blockedRoots) {
    if (isPathInside(root, resolved)) {
      throw new PathSafetyError(`${label} is inside a protected application directory`);
    }
  }
}

function assertNotRoot(resolved, label) {
  if (resolved === path.parse(resolved).root) {
    throw new PathSafetyError(`${label} cannot be a drive root`);
  }
}

function assertNoSymlink(resolved, label) {
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new PathSafetyError(`${label} cannot be a symbolic link`);
    }
    if (stat.isDirectory()) {
      throw new PathSafetyError(`${label} points to a directory`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function assertNoAncestorSymlink(resolved, blockedRoots, label) {
  let cursor = path.dirname(resolved);
  for (;;) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      assertNotBlocked(realAncestor, blockedRoots, label);
      if (cursor !== path.parse(cursor).root) {
        assertNotRoot(realAncestor, label);
      }
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return;
      }
      cursor = parent;
    }
  }
}

function validateOutputPath(targetPath, { extensions = [], blockedRoots = buildBlockedRoots(), label = 'Path' } = {}) {
  assertAbsolute(targetPath, label);

  const resolved = path.resolve(targetPath);
  assertNotRoot(resolved, label);
  assertNotBlocked(resolved, blockedRoots, label);

  if (extensions.length > 0) {
    const extension = path.extname(resolved).toLowerCase();
    if (!extensions.includes(extension)) {
      throw new PathSafetyError(`${label} must have the extension ${extensions.join(', ')}`);
    }
  }

  assertNoSymlink(resolved, label);
  assertNoAncestorSymlink(resolved, blockedRoots, label);
  return resolved;
}

function assertNoSymlinkDirectory(resolved, label) {
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new PathSafetyError(`${label} cannot be a symbolic link`);
    }
    if (!stat.isDirectory()) {
      throw new PathSafetyError(`${label} is not a directory`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

function validateOutputDirectory(targetDirectory, { blockedRoots = buildBlockedRoots(), label = 'Directory' } = {}) {
  assertAbsolute(targetDirectory, label);

  const resolved = path.resolve(targetDirectory);
  assertNotRoot(resolved, label);
  assertNotBlocked(resolved, blockedRoots, label);
  assertNoSymlinkDirectory(resolved, label);
  assertNoAncestorSymlink(resolved, blockedRoots, label);
  return resolved;
}

// Returns true only for local files that belong to the application renderer.
function isInternalAppUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'file:') {
    return false;
  }

  let filePath;
  try {
    filePath = fileURLToPath(parsed);
  } catch {
    return false;
  }

  const resolved = path.resolve(filePath);
  const root = process.platform === 'win32' ? RENDERER_ROOT.toLowerCase() : RENDERER_ROOT;
  const target = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const relative = path.relative(root, target);

  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !relative.startsWith('../') && !path.isAbsolute(relative))
  );
}

function isExternalHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return false;
  }

  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function openExternalHttpUrl(rawUrl, logger) {
  if (!isExternalHttpUrl(rawUrl)) {
    return false;
  }

  try {
    Promise.resolve(shell.openExternal(rawUrl)).catch((error) => {
      logger?.warn(`Failed to open the external URL: ${error.message}`);
    });
    return true;
  } catch (error) {
    logger?.warn(`Failed to open the external URL: ${error.message}`);
    return false;
  }
}

// Hardens a BrowserWindow against top-level navigation and window.open.
function hardenWindow(win, { logger } = {}) {
  if (!win || win.isDestroyed()) {
    return;
  }

  const { webContents } = win;

  webContents.setWindowOpenHandler(({ url }) => {
    if (!openExternalHttpUrl(url, logger)) {
      logger?.warn(`Blocked window.open: ${url}`);
    }
    return { action: 'deny' };
  });

  const guard = (event, url) => {
    if (isInternalAppUrl(url)) {
      return;
    }

    event.preventDefault();
    logger?.warn(`Blocked navigation to an external URL: ${url}`);
    openExternalHttpUrl(url, logger);
  };

  webContents.on('will-navigate', guard);
  webContents.on('will-redirect', guard);
}

module.exports = {
  sanitizeFileName,
  buildBlockedRoots,
  validateOutputDirectory,
  validateOutputPath,
  isInternalAppUrl,
  isExternalHttpUrl,
  hardenWindow,
};
