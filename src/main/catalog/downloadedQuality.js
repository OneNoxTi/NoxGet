'use strict';

// Persists measured audio quality verdicts to <userData>/quality/downloaded-quality.json.
// Intentionally retained across sign-out because verdicts describe local files on disk.

const fs = require('node:fs');
const path = require('node:path');

const { createLogger } = require('../logger');

const logger = createLogger('downloaded-quality');

const STORE_VERSION = 1;
const MAX_CACHED_RELEASES = 1000;
const MAX_TRACKS_PER_RELEASE = 1000;

const records = new Map();
let storageFilePath = null;

function toPositiveInt(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
}

function normalizeAlbumId(value) {
  const albumId = String(value === null || value === undefined ? '' : value).trim();
  return /^\d+$/.test(albumId) ? albumId : '';
}

function normalizeTrackQuality(value) {
  const upper = String(value || '').trim().toUpperCase();
  return upper === 'HIGH' || upper === 'LOW' ? upper : null;
}

function normalizeRecord(albumIdInput, value) {
  const albumId = normalizeAlbumId(albumIdInput);
  if (!albumId || !value || typeof value !== 'object') return null;

  const checkedAt = Number(value.checkedAt);
  if (!Number.isFinite(checkedAt) || checkedAt <= 0) return null;

  const seenTracks = new Set();
  const tracks = [];
  for (const track of Array.isArray(value.tracks) ? value.tracks : []) {
    if (tracks.length >= MAX_TRACKS_PER_RELEASE) break;
    const id = String(track?.id === null || track?.id === undefined ? '' : track.id).trim();
    if (!/^\d+$/.test(id) || seenTracks.has(id)) continue;
    const bitDepth = toPositiveInt(track?.bitDepth);
    const sampleRate = toPositiveInt(track?.sampleRate);
    const audioQuality = normalizeTrackQuality(track?.audioQuality);
    if (!bitDepth && !sampleRate && !audioQuality) continue;
    seenTracks.add(id);
    tracks.push({ id, bitDepth, sampleRate, audioQuality });
  }

  const bitDepth = toPositiveInt(value.bitDepth);
  const sampleRate = toPositiveInt(value.sampleRate);
  const measuredTracks = toPositiveInt(value.measuredTracks) || tracks.length;
  const totalTracks = Math.max(toPositiveInt(value.totalTracks) || tracks.length, tracks.length);
  const complete =
    value.complete === true &&
    Boolean(bitDepth && sampleRate) &&
    (tracks.length === 0 || tracks.length >= totalTracks);

  if (!complete && tracks.length === 0) return null;

  return {
    albumId,
    checkedAt: Math.round(checkedAt),
    complete,
    bitDepth: complete ? bitDepth : null,
    sampleRate: complete ? sampleRate : null,
    audioQuality: typeof value.audioQuality === 'string' ? value.audioQuality : null,
    measuredTracks,
    totalTracks,
    tracks,
    // Per-run fields, never persisted as true.
    changed: false,
    claimedHiRes: Boolean(value.claimedHiRes),
    previous: null,
    mixed: value.mixed === true,
    // An interrupted download states no verdict.
    withdrawn: value.withdrawn === true,
  };
}

// Reads the stored verdicts from the file, keeping the newest `maxRecords`.
function readStore(filePath, { logger: log = null, maxRecords = Number.POSITIVE_INFINITY } = {}) {
  const restored = new Map();
  if (typeof filePath !== 'string' || !filePath.trim()) return restored;

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log?.warn?.(`Failed to read the downloaded quality store: ${error.message}`);
    }
    return restored;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.warn?.('The downloaded quality store is corrupted and will be ignored.');
    return restored;
  }

  const stored = parsed && typeof parsed === 'object' ? parsed.records : null;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return restored;

  const kept = [];
  for (const [albumId, value] of Object.entries(stored)) {
    const record = normalizeRecord(albumId, value);
    if (record) kept.push(record);
  }

  // Map order is the eviction order: the oldest verdicts go first.
  kept.sort((a, b) => a.checkedAt - b.checkedAt);
  const bounded = Number.isFinite(maxRecords) && maxRecords > 0
    ? kept.slice(-maxRecords)
    : kept;
  for (const record of bounded) {
    restored.set(record.albumId, record);
  }

  return restored;
}

// Writes the verdicts to disk atomically.
function writeStore(filePath, entries, { logger: log = null } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;

  const payload = { version: STORE_VERSION, records: {} };
  const pairs = entries instanceof Map
    ? [...entries.entries()]
    : (Array.isArray(entries) ? entries.map((record) => [record?.albumId, record]) : []);

  for (const [albumId, record] of pairs) {
    const normalized = normalizeRecord(albumId, record);
    if (normalized) payload.records[normalized.albumId] = normalized;
  }

  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tempPath, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tempPath, filePath);
    return true;
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // The temp file is best-effort cleanup only.
    }
    log?.warn?.(`Failed to store the downloaded file quality: ${error.message}`);
    return false;
  }
}

// Mirrors the in-memory verdicts to the store file.
function persistVerdicts() {
  if (!storageFilePath) return;
  writeStore(storageFilePath, records, { logger });
}

// Points the module at the store file and restores the verdicts a previous run wrote.
function configureDownloadedQualityStorage({ filePath } = {}) {
  const normalized = typeof filePath === 'string' && filePath.trim() ? filePath.trim() : null;
  storageFilePath = normalized;
  records.clear();
  if (!storageFilePath) return;

  const restored = readStore(storageFilePath, { logger, maxRecords: MAX_CACHED_RELEASES });
  for (const [albumId, record] of restored) {
    records.set(albumId, record);
  }
  if (restored.size > 0) {
    logger.debug(`Restored ${restored.size} downloaded release verdict(s) from the local store.`);
  }
}

// The verdicts on disk, for the renderer to restore on start.
function getDownloadedQualityRecords() {
  return [...records.values()].map((record) => ({ ...record }));
}

// Remembers the verdict of one release and mirrors it to the store file.
function rememberDownloadedQuality(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;

  const tracks = (Array.isArray(input.tracks) ? input.tracks : []).slice(0, MAX_TRACKS_PER_RELEASE);
  const record = normalizeRecord(input.albumId, { ...input, tracks });
  if (!record) return false;

  // Map order is the eviction order: the oldest verdict goes first.
  records.delete(record.albumId);
  records.set(record.albumId, record);

  while (records.size > MAX_CACHED_RELEASES) {
    const oldestKey = records.keys().next().value;
    records.delete(oldestKey);
  }

  persistVerdicts();
  return true;
}

// Whether the measured tracks of a release state more than one stream quality.
function isMixedReleaseQuality(measurements) {
  let signature = '';
  for (const quality of measurements || []) {
    const bitDepth = toPositiveInt(quality?.bitDepth);
    const sampleRate = toPositiveInt(quality?.sampleRate);
    const audioQuality = String(quality?.audioQuality || '').trim().toUpperCase();
    let current = '';
    if (bitDepth && sampleRate) {
      current = `${bitDepth}/${sampleRate}`;
    } else if (audioQuality === 'HIGH' || audioQuality === 'LOW') {
      current = `lossy/${audioQuality}`;
    }
    if (!current) continue;
    if (!signature) {
      signature = current;
      continue;
    }
    if (current !== signature) return true;
  }
  return false;
}

function applyRecordToRelease(release, record) {
  if (!release || typeof release !== 'object' || !record) return release;

  const measuredById = new Map(
    (Array.isArray(record.tracks) ? record.tracks : []).map((track) => [String(track?.id), track]),
  );

  const copy = { ...release };
  if (Array.isArray(release.tracks)) {
    copy.tracks = release.tracks.map((track) => {
      const measured = measuredById.get(String(track?.id ?? ''));
      if (!measured) return track;
      const nextTrack = { ...track, qualityMeasured: true };
      const lossy = normalizeTrackQuality(measured.audioQuality);
      if (lossy) {
        nextTrack.bitDepth = null;
        nextTrack.sampleRate = null;
        nextTrack.audioQuality = lossy;
        nextTrack.mediaTags = [];
      } else {
        if (Number(measured.bitDepth) > 0) nextTrack.bitDepth = Number(measured.bitDepth);
        if (Number(measured.sampleRate) > 0) nextTrack.sampleRate = Number(measured.sampleRate);
        if (Number(nextTrack.bitDepth) > 16 || Number(nextTrack.sampleRate) > 48000) {
          nextTrack.audioQuality = 'HI_RES_LOSSLESS';
        } else if (Number(nextTrack.bitDepth) > 0 && Number(nextTrack.sampleRate) > 0) {
          nextTrack.audioQuality = 'LOSSLESS';
        }
      }
      return nextTrack;
    });
  }

  copy.qualityCheckedAt = Number(record.checkedAt) || null;

  const hasVerdict =
    record.complete === true &&
    Number(record.bitDepth) > 0 &&
    Number(record.sampleRate) > 0;

  if (hasVerdict) {
    copy.bitDepth = Number(record.bitDepth);
    copy.sampleRate = Number(record.sampleRate);
    copy.audioQuality =
      copy.bitDepth > 16 || copy.sampleRate > 48000 ? 'HI_RES_LOSSLESS' : 'LOSSLESS';
    copy.qualityMeasured = true;
    // Fallback for older store entries without an explicit `mixed` flag.
    copy.qualityMixed =
      record.mixed === true ||
      isMixedReleaseQuality(Array.isArray(record.tracks) ? record.tracks : []);
  }

  return copy;
}

function decorateRelease(release) {
  if (!release || typeof release !== 'object') return release;

  const albumId = normalizeAlbumId(release.id ?? release.albumId);
  const record = albumId ? records.get(albumId) : null;
  return record ? applyRecordToRelease(release, record) : release;
}

function decorateArtist(artist) {
  if (!artist || typeof artist !== 'object') return artist;

  let next = null;
  for (const key of ['albums', 'eps', 'singles']) {
    const list = artist[key];
    if (!Array.isArray(list)) continue;
    let changed = false;
    const mapped = list.map((release) => {
      const albumId = normalizeAlbumId(release?.id ?? release?.albumId);
      const record = albumId ? records.get(albumId) : null;
      if (!record) return release;
      changed = true;
      return applyRecordToRelease(release, record);
    });
    if (changed) {
      if (!next) next = { ...artist };
      next[key] = mapped;
    }
  }

  return next || artist;
}

module.exports = {
  MAX_CACHED_RELEASES,
  MAX_TRACKS_PER_RELEASE,
  STORE_VERSION,
  configureDownloadedQualityStorage,
  decorateArtist,
  decorateRelease,
  getDownloadedQualityRecords,
  isMixedReleaseQuality,
  rememberDownloadedQuality,
};

