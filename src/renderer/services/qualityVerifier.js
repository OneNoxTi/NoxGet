// Tracks measured audio quality per track and release; persisted to quality/downloaded-quality.json.
// Majority pair wins the release verdict (higher stream breaks ties); mixed releases append `#`.

export const QUALITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const listeners = new Set();

const downloadedByAlbum = new Map();
const downloadedByTrack = new Map();
// Tracks every release has, and the releases whose verdict is stated right now.
const totalTracksByAlbum = new Map();
const verdictsStated = new Set();

// Returns `true` when the release carries a measured quality checked within the 7-day retention window.
export function isReleaseQualityFresh(release, now = Date.now()) {
  if (!release || release.qualityMeasured !== true) return false;
  const checkedAt = Number(release.qualityCheckedAt);
  if (!Number.isFinite(checkedAt) || checkedAt <= 0) {
    return true;
  }
  return now - checkedAt < QUALITY_TTL_MS;
}

// Subscribes to new quality verdicts.
export function subscribeToQuality(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function publish(record) {
  const albumId = String(record?.albumId ?? '').trim();
  if (albumId) {
    if (record?.withdrawn === true) verdictsStated.delete(albumId);
    else if (record?.complete === true) verdictsStated.add(albumId);
  }
  for (const listener of listeners) {
    try {
      listener(record);
    } catch {
      // A surface that fails to repaint must not cancel the others.
    }
  }
}

// Writes measured track/release data into `album`.
export function applyReleaseQuality(album, quality) {
  if (!album || typeof album !== 'object' || !quality) return false;

  const bitDepth = Number(quality.bitDepth) || null;
  const sampleRate = Number(quality.sampleRate) || null;
  const tracksList = Array.isArray(quality.tracks) ? quality.tracks : [];
  if (!bitDepth && !sampleRate && tracksList.length === 0 && quality.withdrawn !== true) return false;

  const measuredById = new Map();
  for (const track of tracksList) {
    const rawId = track?.id;
    if (rawId === null || rawId === undefined) continue;
    const key = String(rawId).trim();
    if (key) measuredById.set(key, track);
  }

  const albumTracks = Array.isArray(album.tracks) ? album.tracks : [];
  let appliedAnyTrack = false;
  for (const track of albumTracks) {
    const rawId = track?.id;
    if (rawId === null || rawId === undefined) continue;
    const key = String(rawId).trim();
    if (!key) continue;
    const measured = measuredById.get(key);
    if (!measured) continue;
    const rawQuality = String(measured.audioQuality ?? '').trim().toUpperCase();
    if (rawQuality === 'HIGH' || rawQuality === 'LOW') {
      track.bitDepth = null;
      track.sampleRate = null;
      track.audioQuality = rawQuality;
      track.mediaTags = [];
    } else {
      if (Number(measured.bitDepth) > 0) track.bitDepth = Number(measured.bitDepth);
      if (Number(measured.sampleRate) > 0) track.sampleRate = Number(measured.sampleRate);
      if (Number(track.bitDepth) > 16 || Number(track.sampleRate) > 48000) {
        track.audioQuality = 'HI_RES_LOSSLESS';
      } else if (Number(track.bitDepth) > 0 && Number(track.sampleRate) > 0) {
        track.audioQuality = 'LOSSLESS';
      }
    }
    track.qualityMeasured = true;
    appliedAnyTrack = true;
  }

  const hasReleaseVerdict = quality.complete === true && Boolean(bitDepth && sampleRate);

  if (hasReleaseVerdict) {
    if (Number(quality.checkedAt) > 0) {
      album.qualityCheckedAt = Number(quality.checkedAt);
    }
    album.bitDepth = bitDepth;
    album.sampleRate = sampleRate;
    album.qualityMeasured = true;
    album.qualityMeasuredTracks = Number(quality.measuredTracks) || tracksList.length;
    album.qualityTotalTracks = Number(quality.totalTracks) || tracksList.length;
    album.qualityMixed = quality.mixed === true || isMixedQualityTracks(tracksList);
    return true;
  }

  const measuredTracks = Number(quality.measuredTracks) || tracksList.length;
  const totalTracks = Number(quality.totalTracks) || tracksList.length;

  // A withdrawn verdict: the download that measured the release was interrupted,
  // so the release stops stating a stream it never finished downloading.
  if (quality.withdrawn === true) {
    if (Number(quality.checkedAt) > 0) {
      album.qualityCheckedAt = Number(quality.checkedAt);
    }
    album.bitDepth = null;
    album.sampleRate = null;
    album.qualityMeasured = false;
    album.qualityMeasuredTracks = measuredTracks;
    album.qualityTotalTracks = totalTracks;
    album.qualityMixed = false;
    return true;
  }

  if (appliedAnyTrack) {
    if (Number(quality.checkedAt) > 0) {
      album.qualityCheckedAt = Number(quality.checkedAt);
    }
    // A record without a verdict (a run still going) still tells how many of the
    // release's files were measured; the release keeps its claim.
    album.qualityMeasuredTracks = measuredTracks;
    album.qualityTotalTracks = totalTracks;
  }
  return appliedAnyTrack;
}

function toPositiveInt(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
}

// Normalizes a measured stream reported for one downloaded track.
function normalizeTrackQuality(quality) {
  if (!quality || typeof quality !== 'object') return null;
  const bitDepth = toPositiveInt(quality.bitDepth);
  const sampleRate = toPositiveInt(quality.sampleRate);
  const rawQuality = String(quality.audioQuality ?? '').trim().toUpperCase();
  const audioQuality = rawQuality === 'HIGH' || rawQuality === 'LOW' ? rawQuality : null;
  if (!bitDepth && !sampleRate && !audioQuality) return null;
  if (audioQuality) {
    return { bitDepth: null, sampleRate: null, audioQuality };
  }
  return { bitDepth, sampleRate, audioQuality: null };
}

// Signature of one measured stream.
function qualitySignatureOf(item) {
  const bitDepth = toPositiveInt(item?.bitDepth);
  const sampleRate = toPositiveInt(item?.sampleRate);
  if (bitDepth && sampleRate) return `${bitDepth}/${sampleRate}`;
  const rawQuality = String(item?.audioQuality ?? '').trim().toUpperCase();
  if (rawQuality === 'HIGH' || rawQuality === 'LOW') return `lossy/${rawQuality}`;
  return '';
}

// Whether the measured tracks state more than one stream quality.
export function isMixedQualityTracks(tracks = []) {
  let signature = '';
  const list = Array.isArray(tracks)
    ? tracks
    : (tracks && typeof tracks[Symbol.iterator] === 'function' ? [...tracks] : []);
  for (const track of list) {
    const current = qualitySignatureOf(track);
    if (!current) continue;
    if (!signature) {
      signature = current;
      continue;
    }
    if (current !== signature) return true;
  }
  return false;
}

function tallyQuality(items) {
  const tally = new Map();
  for (const item of items) {
    const bitDepth = toPositiveInt(item?.bitDepth);
    const sampleRate = toPositiveInt(item?.sampleRate);
    if (!bitDepth || !sampleRate) continue;

    const key = `${bitDepth}/${sampleRate}`;
    const entry = tally.get(key) || { bitDepth, sampleRate, count: 0 };
    entry.count += 1;
    tally.set(key, entry);
  }

  let winner = null;
  for (const entry of tally.values()) {
    if (!winner || entry.count > winner.count) {
      winner = entry;
      continue;
    }
    if (entry.count < winner.count) continue;
    if (entry.bitDepth !== winner.bitDepth) {
      winner = entry.bitDepth > winner.bitDepth ? entry : winner;
      continue;
    }
    if (entry.sampleRate > winner.sampleRate) {
      winner = entry;
    }
  }
  return winner;
}

// The (bitDepth, sampleRate) pair the most tracks share; on a tie the higher bitDepth wins, then the higher sampleRate.
export function pickMajorityQuality(tracks = []) {
  const winner = tallyQuality(Array.isArray(tracks) ? tracks : [...tracks]);
  return winner ? { bitDepth: winner.bitDepth, sampleRate: winner.sampleRate } : null;
}

// Publishes a measurement taken outside this module: a release verification answer from main.
export function publishReleaseQuality(record) {
  if (!record || typeof record !== 'object') return false;
  const albumId = String(record.albumId ?? '').trim();
  if (!albumId) return false;

  const bitDepth = toPositiveInt(record.bitDepth);
  const sampleRate = toPositiveInt(record.sampleRate);
  const tracks = Array.isArray(record.tracks)
    ? record.tracks
        .map((track) => {
          const id = String(track?.id ?? '').trim();
          const normalized = normalizeTrackQuality(track);
          return id && normalized ? { id, ...normalized } : null;
        })
        .filter(Boolean)
    : [];
  if (!bitDepth && !sampleRate && tracks.length === 0) return false;

  const published = {
    albumId,
    checkedAt: Number(record.checkedAt) || Date.now(),
    complete: Boolean(bitDepth && sampleRate) && record.complete === true,
    bitDepth,
    sampleRate,
    audioQuality: typeof record.audioQuality === 'string' ? record.audioQuality : null,
    measuredTracks: tracks.length,
    totalTracks: Number(record.totalTracks) > 0 ? Math.round(Number(record.totalTracks)) : tracks.length,
    // The verification reports whether the release is mixed; a record from an
    // older store or a test answer without the flag is read from its tracks.
    mixed: record.mixed === true || isMixedQualityTracks(tracks),
    changed: Boolean(record.changed),
    claimedHiRes: Boolean(record.claimedHiRes),
    previous: record.previous ?? null,
    tracks,
  };
  publish(published);
  persistDownloadedQualityToDisk(published);
  return true;
}

// Hands a verdict to the main process, which keeps it on disk in the local cache (`quality/downloaded-quality.json`).
function persistDownloadedQualityToDisk(record) {
  if (typeof window === 'undefined') return;
  const remember = window.tidal?.rememberDownloadedQuality;
  if (typeof remember !== 'function') return;
  try {
    Promise.resolve(remember(record)).catch(() => {});
  } catch {
    // A cache that cannot be written must not break the verdict itself.
  }
}

// Revives a verdict restored from the disk cache in the shape this module publishes.
function reviveStoredDownloadedQuality(stored) {
  if (!stored || typeof stored !== 'object') return null;
  const albumId = String(stored.albumId ?? '').trim();
  if (!albumId) return null;

  const tracks = (Array.isArray(stored.tracks) ? stored.tracks : [])
    .map((track) => {
      const id = String(track?.id ?? '').trim();
      const normalized = normalizeTrackQuality(track);
      return id && normalized ? { id, ...normalized } : null;
    })
    .filter(Boolean);

  const bitDepth = toPositiveInt(stored.bitDepth);
  const sampleRate = toPositiveInt(stored.sampleRate);
  const totalTracks = Number(stored.totalTracks) > 0
    ? Math.round(Number(stored.totalTracks))
    : tracks.length;
  const complete =
    stored.complete === true &&
    Boolean(bitDepth && sampleRate) &&
    (tracks.length === 0 || tracks.length >= totalTracks);
  if (!complete && tracks.length === 0) return null;

  const checkedAt = Number(stored.checkedAt);

  return {
    albumId,
    checkedAt: Number.isFinite(checkedAt) && checkedAt > 0 ? Math.round(checkedAt) : Date.now(),
    complete,
    bitDepth: complete ? bitDepth : null,
    sampleRate: complete ? sampleRate : null,
    audioQuality: typeof stored.audioQuality === 'string' ? stored.audioQuality : null,
    measuredTracks: tracks.length,
    totalTracks: Math.max(totalTracks, tracks.length),
    mixed: stored.mixed === true || isMixedQualityTracks(tracks),
    changed: false,
    claimedHiRes: Boolean(stored.claimedHiRes),
    previous: null,
    // A download that was interrupted in an earlier run keeps stating that it
    // states no verdict (the release claims its tier, its files keep their pairs).
    withdrawn: stored.withdrawn === true,
    tracks,
  };
}

export async function restoreDownloadedQuality() {
  if (typeof window === 'undefined') return 0;
  const load = window.tidal?.getDownloadedQuality;
  if (typeof load !== 'function') return 0;

  let payload;
  try {
    payload = await load();
  } catch {
    return 0;
  }
  const list = Array.isArray(payload)
    ? payload
    : (Array.isArray(payload?.records) ? payload.records : []);

  let restored = 0;
  for (const stored of list) {
    const record = reviveStoredDownloadedQuality(stored);
    if (!record) continue;

    if (record.tracks.length === 0) {
      if (record.complete && !downloadedByAlbum.has(record.albumId)) {
        publish(record);
        restored += 1;
      }
      continue;
    }

    const isNewRelease = !downloadedByAlbum.has(record.albumId);
    let albumTracks = downloadedByAlbum.get(record.albumId);
    if (!albumTracks) {
      albumTracks = new Map();
      downloadedByAlbum.set(record.albumId, albumTracks);
    }

    let addedMissingTrack = false;
    for (const track of record.tracks) {
      const entry = {
        bitDepth: track.bitDepth,
        sampleRate: track.sampleRate,
        audioQuality: track.audioQuality,
      };
      if (!albumTracks.has(track.id)) {
        albumTracks.set(track.id, entry);
        addedMissingTrack = true;
      }
      if (!downloadedByTrack.has(track.id)) downloadedByTrack.set(track.id, { ...entry });
    }
    totalTracksByAlbum.set(
      record.albumId,
      Math.max(totalTracksByAlbum.get(record.albumId) || 0, record.totalTracks || 0, albumTracks.size),
    );

    if (isNewRelease) {
      publish(record);
    } else if (addedMissingTrack) {
      const mergedTracks = [...albumTracks.entries()].map(([id, entry]) => ({ id, ...entry }));
      const majority = pickMajorityQuality(mergedTracks);
      if (majority) {
        const mergedTotal = Math.max(
          totalTracksByAlbum.get(record.albumId) || 0,
          record.totalTracks || 0,
          mergedTracks.length,
        );
        // The merged tracks state the release only once every track of it was measured.
        const mergedComplete = mergedTracks.length >= mergedTotal;
        const mergedRecord = {
          ...record,
          complete: mergedComplete,
          bitDepth: mergedComplete ? majority.bitDepth : null,
          sampleRate: mergedComplete ? majority.sampleRate : null,
          audioQuality: mergedComplete
            ? (Number(majority.bitDepth) > 16 || Number(majority.sampleRate) > 48000
              ? 'HI_RES_LOSSLESS'
              : 'LOSSLESS')
            : null,
          mixed: isMixedQualityTracks(mergedTracks),
          measuredTracks: mergedTracks.length,
          totalTracks: mergedTotal,
          withdrawn: mergedComplete ? false : Boolean(record.withdrawn),
          tracks: mergedTracks,
        };
        publish(mergedRecord);
        persistDownloadedQualityToDisk(mergedRecord);
      }
    }
    restored += 1;
  }

  return restored;
}

// Remembers the measured quality of one downloaded track and publishes the release verdict built from every track downloaded so far.
export function recordDownloadedTrackQuality({
  albumId: albumIdInput,
  trackId: trackIdInput,
  quality,
  totalTracks = null,
  wholeRelease = false,
} = {}) {
  const albumId = String(albumIdInput ?? '').trim();
  const trackId = String(trackIdInput ?? '').trim();
  const normalized = normalizeTrackQuality(quality);
  if (!albumId || !trackId || !normalized) return null;

  downloadedByTrack.set(trackId, normalized);

  let albumTracks = downloadedByAlbum.get(albumId);
  if (!albumTracks) {
    albumTracks = new Map();
    downloadedByAlbum.set(albumId, albumTracks);
  }
  albumTracks.set(trackId, normalized);

  const tracks = [...albumTracks.entries()].map(([id, entry]) => ({ id, ...entry }));
  const winner = tallyQuality(tracks);
  const resolvedTotal = Number(totalTracks) > 0
    ? Math.round(Number(totalTracks))
    : tracks.length;
  // A call without the release total (a single track reporting from another
  // surface) must not shrink the release to the files that landed so far.
  const releaseTotal = Math.max(
    resolvedTotal,
    tracks.length,
    totalTracksByAlbum.get(albumId) || 0,
  );
  totalTracksByAlbum.set(albumId, releaseTotal);

  const releaseComplete = wholeRelease === true || tracks.length >= releaseTotal;
  const complete = Boolean(winner) && releaseComplete;

  const record = {
    albumId,
    checkedAt: Date.now(),
    complete,
    bitDepth: complete ? winner.bitDepth : null,
    sampleRate: complete ? winner.sampleRate : null,
    audioQuality: null,
    measuredTracks: tracks.length,
    totalTracks: releaseTotal,
    mixed: isMixedQualityTracks(tracks),
    changed: false,
    claimedHiRes: false,
    previous: null,
    tracks,
  };

  const persistedComplete = Boolean(winner) && tracks.length >= releaseTotal;
  const persistedRecord = persistedComplete === complete
    ? record
    : {
        ...record,
        complete: persistedComplete,
        bitDepth: persistedComplete ? winner.bitDepth : null,
        sampleRate: persistedComplete ? winner.sampleRate : null,
      };

  publish(record);
  persistDownloadedQualityToDisk(persistedRecord);
  return record;
}

// Withdraws the release verdict of a download that was interrupted.
export function withdrawReleaseQuality(albumIdInput) {
  const albumId = String(albumIdInput ?? '').trim();
  if (!albumId || !verdictsStated.has(albumId)) return null;

  const albumTracks = downloadedByAlbum.get(albumId);
  if (!albumTracks || albumTracks.size === 0) return null;

  const tracks = [...albumTracks.entries()].map(([id, entry]) => ({ id, ...entry }));
  const totalTracks = Math.max(totalTracksByAlbum.get(albumId) || 0, tracks.length);
  if (tracks.length >= totalTracks) return null;

  const record = {
    albumId,
    checkedAt: Date.now(),
    complete: false,
    bitDepth: null,
    sampleRate: null,
    audioQuality: null,
    measuredTracks: tracks.length,
    totalTracks,
    mixed: isMixedQualityTracks(tracks),
    changed: false,
    claimedHiRes: false,
    previous: null,
    withdrawn: true,
    tracks,
  };

  publish(record);
  persistDownloadedQualityToDisk(record);
  return record;
}

// The release verdict built from the tracks that already downloaded, or `null` while no track of the release reported usable dimensions.
export function getDownloadedReleaseQuality(albumIdInput) {
  const albumId = String(albumIdInput ?? '').trim();
  const albumTracks = albumId ? downloadedByAlbum.get(albumId) : null;
  if (!albumTracks) return null;
  const tracks = [...albumTracks.entries()].map(([id, entry]) => ({ id, ...entry }));
  const winner = tallyQuality(tracks);
  if (!winner) return null;
  return {
    bitDepth: winner.bitDepth,
    sampleRate: winner.sampleRate,
    mixed: isMixedQualityTracks(tracks),
  };
}

// The measured quality of one downloaded track, or `null` when it never downloaded (or reported no usable dimensions).
export function getDownloadedTrackQuality(trackIdInput) {
  const trackId = String(trackIdInput ?? '').trim();
  const entry = trackId ? downloadedByTrack.get(trackId) : null;
  return entry ? { ...entry } : null;
}

// Clears in-memory quality state.
export function resetDownloadedQuality() {
  downloadedByAlbum.clear();
  downloadedByTrack.clear();
  totalTracksByAlbum.clear();
  verdictsStated.clear();
}