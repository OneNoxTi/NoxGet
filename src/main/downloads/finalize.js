'use strict';

const fs = require('node:fs');
const path = require('node:path');

const AUDIO_EXTENSIONS = ['.flac'];
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function retrySync(fn, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fn();
    } catch (error) {
      lastError = error;
      if (!TRANSIENT_FS_CODES.has(error?.code) || i === attempts - 1) {
        throw error;
      }
      const delayMs = 40 * (i + 1);
      const waitUntil = Date.now() + delayMs;
      while (Date.now() < waitUntil) {
        // Brief sync pause for Windows transient file locks (Defender/Explorer).
      }
    }
  }
  throw lastError;
}

function pathKey(filePath) {
  const resolved = path.resolve(String(filePath ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(a, b) {
  return pathKey(a) === pathKey(b);
}

function isExactSamePath(a, b) {
  return path.resolve(String(a ?? '')) === path.resolve(String(b ?? ''));
}

function namesEqual(a, b) {
  return process.platform === 'win32'
    ? String(a).toLowerCase() === String(b).toLowerCase()
    : a === b;
}

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !relative.startsWith('../') && !path.isAbsolute(relative);
}

function ensureDirectory(directory) {
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(directory, { recursive: true });
  }
}

function renameWithCaseSupport(source, target) {
  if (isSamePath(source, target) && !isExactSamePath(source, target)) {
    const tempPath = `${target}.case-${process.pid}-${Date.now()}.tmp`;
    retrySync(() => fs.renameSync(source, tempPath));
    try {
      retrySync(() => fs.renameSync(tempPath, target));
    } catch (error) {
      try {
        retrySync(() => fs.renameSync(tempPath, source));
      } catch {}
      throw error;
    }
    return;
  }
  retrySync(() => fs.renameSync(source, target));
}

function moveEntry(source, target) {
  if (isSamePath(source, target)) {
    if (!isExactSamePath(source, target)) {
      renameWithCaseSupport(source, target);
    }
    return;
  }
  ensureDirectory(path.dirname(target));
  let backupPath = null;
  if (fs.existsSync(target)) {
    backupPath = `${target}.bak-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    retrySync(() => fs.renameSync(target, backupPath));
  }
  try {
    try {
      retrySync(() => fs.renameSync(source, target));
    } catch (error) {
      if (!error || error.code !== 'EXDEV') throw error;
      fs.cpSync(source, target, { recursive: true });
      retrySync(() => fs.rmSync(source, { recursive: true, force: true }));
    }
    if (backupPath) {
      retrySync(() => fs.rmSync(backupPath, { recursive: true, force: true }));
    }
  } catch (error) {
    if (backupPath && fs.existsSync(backupPath) && !fs.existsSync(target)) {
      try {
        retrySync(() => fs.renameSync(backupPath, target));
      } catch {}
    }
    throw error;
  }
}

function mergeDirectory(source, target, { skipName = null } = {}) {
  ensureDirectory(target);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (skipName && namesEqual(entry.name, skipName)) continue;
    const sourcePath = path.join(source, entry.name);
    const targetPath = path.join(target, entry.name);
    let targetStat = null;
    try {
      targetStat = fs.lstatSync(targetPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (entry.isDirectory() && targetStat && !targetStat.isSymbolicLink() && targetStat.isDirectory()) {
      mergeDirectory(sourcePath, targetPath);
      continue;
    }
    if (targetStat?.isSymbolicLink()) {
      throw new Error('Target path cannot be a symbolic link');
    }
    moveEntry(sourcePath, targetPath);
  }
  if (!skipName) {
    retrySync(() => fs.rmdirSync(source));
  }
}

// Handles plain rename, merging into an existing target, and targets nested inside source.
function moveFolder(fromFolder, toFolder) {
  if (isSamePath(fromFolder, toFolder)) {
    if (!isExactSamePath(fromFolder, toFolder) && fs.existsSync(fromFolder)) {
      renameWithCaseSupport(fromFolder, toFolder);
      return true;
    }
    return false;
  }
  if (!fs.existsSync(fromFolder)) return false;
  if (!fs.statSync(fromFolder).isDirectory()) {
    throw new Error('Download folder is not a directory');
  }

  if (isInside(fromFolder, toFolder)) {
    ensureDirectory(toFolder);
    const relative = path.relative(path.resolve(fromFolder), path.resolve(toFolder));
    const nestedSegment = relative.split(/[\\/]/).filter(Boolean)[0] || '';
    for (const entry of fs.readdirSync(fromFolder, { withFileTypes: true })) {
      if (nestedSegment && namesEqual(entry.name, nestedSegment)) continue;
      const sourcePath = path.join(fromFolder, entry.name);
      const targetPath = path.join(toFolder, entry.name);
      let targetStat = null;
      try {
        targetStat = fs.lstatSync(targetPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (entry.isDirectory() && targetStat && !targetStat.isSymbolicLink() && targetStat.isDirectory()) {
        mergeDirectory(sourcePath, targetPath);
      } else if (targetStat?.isSymbolicLink()) {
        throw new Error('Target path cannot be a symbolic link');
      } else {
        moveEntry(sourcePath, targetPath);
      }
    }
    return true;
  }

  if (fs.existsSync(toFolder)) {
    if (!fs.statSync(toFolder).isDirectory()) {
      throw new Error('Final download folder is not a directory');
    }
    if (isInside(toFolder, fromFolder)) {
      const tempFrom = `${fromFolder}.move-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      retrySync(() => fs.renameSync(fromFolder, tempFrom));
      mergeDirectory(tempFrom, toFolder);
      return true;
    }
    mergeDirectory(fromFolder, toFolder);
    return true;
  }

  moveEntry(fromFolder, toFolder);
  return true;
}

// Gives a release folder its final name: main only moves the folder (and merges it into a folder that already carries that name).
function finalizeDownloadFolder(payload, { assertSafeDirectory } = {}) {
  if (typeof assertSafeDirectory !== 'function') {
    throw new Error('Finalize requires path validators');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid finalize request');
  }
  const folder = payload.folder;
  if (!folder || typeof folder !== 'object') {
    throw new Error('Invalid finalize folder');
  }

  const fromFolder = assertSafeDirectory(String(folder.from ?? ''), 'Download folder');
  const toFolder = assertSafeDirectory(String(folder.to ?? ''), 'Final folder');

  if (!fs.existsSync(fromFolder)) {
    return { success: true, folder: { from: fromFolder, to: toFolder }, renamed: [] };
  }

  moveFolder(fromFolder, toFolder);

  return {
    success: true,
    folder: { from: fromFolder, to: toFolder },
    renamed: [],
  };
}

// Renames one finished track of a release inside its own folder.
function renameDownloadedFile(payload, { assertSafeFile } = {}) {
  if (typeof assertSafeFile !== 'function') {
    throw new Error('Rename requires path validators');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid rename request');
  }

  const from = assertSafeFile(String(payload.from ?? ''), AUDIO_EXTENSIONS, 'Track path');
  const to = assertSafeFile(String(payload.to ?? ''), AUDIO_EXTENSIONS, 'Track target path');
  if (isExactSamePath(from, to)) {
    return { success: true, renamed: [] };
  }
  if (!isSamePath(path.dirname(from), path.dirname(to))) {
    throw new Error('Track target is outside the release folder');
  }

  let stat = null;
  try {
    stat = fs.lstatSync(from);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { success: true, renamed: [] };
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Track path is not a regular file');
  }

  moveEntry(from, to);
  return { success: true, renamed: [{ from, to }] };
}

module.exports = { finalizeDownloadFolder, renameDownloadedFile };

