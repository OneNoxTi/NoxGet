'use strict';

// Checks whether a release already exists on disk.

const fs = require('node:fs');
const path = require('node:path');

const MAX_SCAN_DEPTH = 3;
const MAX_SCAN_ENTRIES = 2000;
const MAX_CANDIDATE_FOLDERS = 8;
const MAX_PATTERN_CANDIDATES = 4;
const MAX_PATTERN_MATCHES = 24;
const MAX_FINISHED_TRACK_FILES = 1000;
// Values accepted in a folder name's `%quality%` slot.
const QUALITY_VALUE_RE = /^(?:\d+-\d+#?|max|hifi)$/i;
const AUDIO_EXTENSION = '.flac';
const TRACK_ID_RE = /^\d+$/;

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function countAudioFiles(folder, depth, budget) {
  if (depth > MAX_SCAN_DEPTH || budget.count >= MAX_SCAN_ENTRIES) return 0;
  let entries;
  try {
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch {
    return 0;
  }

  let audioFiles = 0;
  for (const entry of entries) {
    if (budget.count >= MAX_SCAN_ENTRIES) break;
    budget.count += 1;
    if (entry.isDirectory()) {
      audioFiles += countAudioFiles(path.join(folder, entry.name), depth + 1, budget);
      continue;
    }
    if (!entry.isFile()) continue;
    const lowerName = entry.name.toLowerCase();
    if (lowerName.endsWith(AUDIO_EXTENSION) && !lowerName.endsWith('.tmp.flac')) {
      try {
        const stat = fs.lstatSync(path.join(folder, entry.name));
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
          audioFiles += 1;
        }
      } catch {}
    }
  }
  return audioFiles;
}

function findFolderByQualityPattern(pattern, { assertSafeDirectory }) {
  if (!pattern || typeof pattern !== 'object') return null;
  const rawParent = typeof pattern.parent === 'string' ? pattern.parent.trim() : '';
  if (!rawParent) return null;
  const parent = assertSafeDirectory(rawParent, 'Download folder');
  if (!isDirectory(parent)) return null;

  const prefix = typeof pattern.prefix === 'string' ? pattern.prefix.toLowerCase() : '';
  const suffix = typeof pattern.suffix === 'string' ? pattern.suffix.toLowerCase() : '';
  if (prefix.length > 200 || suffix.length > 200) return null;

  let entries;
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return null;
  }

  let best = null;
  let matched = 0;
  for (const entry of entries) {
    if (matched >= MAX_PATTERN_MATCHES) break;
    if (!entry.isDirectory()) continue;
    const name = entry.name.toLowerCase();
    if (name.length <= prefix.length + suffix.length) continue;
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const value = name.slice(prefix.length, name.length - suffix.length);
    if (!QUALITY_VALUE_RE.test(value)) continue;
    matched += 1;
    const folder = path.join(parent, entry.name);
    const audioFiles = countAudioFiles(folder, 0, { count: 0 });
    if (audioFiles > 0 && (!best || audioFiles > best.audioFiles)) {
      best = { folder, audioFiles };
    }
  }
  return best;
}

function findDownloadedRelease(payload, { assertSafeDirectory, assertSafeFile } = {}) {
  if (typeof assertSafeDirectory !== 'function' || typeof assertSafeFile !== 'function') {
    throw new Error('Download check requires path validators');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('Invalid download check request');
  }

  const result = { folder: null, audioFiles: 0, finished: [] };

  const folders = Array.isArray(payload.folders) ? payload.folders : [];
  if (folders.length > MAX_CANDIDATE_FOLDERS) {
    throw new Error('Too many download folders to check');
  }
  const patterns = Array.isArray(payload.patterns) ? payload.patterns : [];
  if (patterns.length > MAX_PATTERN_CANDIDATES) {
    throw new Error('Too many download folder patterns to check');
  }
  for (const rawFolder of folders) {
    const folder = assertSafeDirectory(String(rawFolder ?? ''), 'Download folder');
    if (!isDirectory(folder)) continue;
    const audioFiles = countAudioFiles(folder, 0, { count: 0 });
    if (audioFiles > 0) {
      result.folder = folder;
      result.audioFiles = audioFiles;
      break;
    }
  }

  if (!result.folder) {
    for (const pattern of patterns) {
      const found = findFolderByQualityPattern(pattern, { assertSafeDirectory });
      if (!found) continue;
      result.folder = found.folder;
      result.audioFiles = found.audioFiles;
      break;
    }
  }

  // The renderer knows the template names of the tracks that already sit in the release folder.
  const finishedFiles = Array.isArray(payload.finishedFiles) ? payload.finishedFiles : [];
  if (finishedFiles.length > MAX_FINISHED_TRACK_FILES) {
    throw new Error('Too many downloaded track files to check');
  }
  const seenFinished = new Set();
  for (const raw of finishedFiles) {
    if (!raw || typeof raw !== 'object') continue;
    const trackId = String(raw.trackId ?? '').trim();
    if (!TRACK_ID_RE.test(trackId) || seenFinished.has(trackId)) continue;
    seenFinished.add(trackId);
    let filePath;
    try {
      filePath = assertSafeFile(String(raw.path ?? ''), [AUDIO_EXTENSION], 'Downloaded track path');
    } catch {
      continue;
    }
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0) {
        result.finished.push(trackId);
      }
    } catch {}
  }

  return result;
}

module.exports = { findDownloadedRelease };
