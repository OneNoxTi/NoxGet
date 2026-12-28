import { extractIpcErrorMessage, sanitizeFileName, showToast } from '../utils/helpers.js';
import { normalizeArtistEntries, resolveArtistDisplayName } from '../utils/artists.js';
import {
  normalizeDownloadPercent,
} from '../utils/formatters.js';
import {
  applyReleaseQuality,
  getDownloadedReleaseQuality,
  getDownloadedTrackQuality,
  isMixedQualityTracks,
  pickMajorityQuality,
  recordDownloadedTrackQuality,
  subscribeToQuality,
  withdrawReleaseQuality,
} from './qualityVerifier.js';
import {
  DEFAULT_COVER_FILE_NAME,
  getDownloadDirectory,
  getFolderTemplate,
  getTrackTemplate,
  getEmbedCoverSize,
  getEmbedCoverCustomSize,
  getSaveCoverSize,
  getSaveCoverCustomSize,
  getCoverFileName,
  getEmbedTrackTags,
  getArtistSeparator,
  resolveCoverUrlForSize,
  getTrackTitle,
  getAlbumTitle,
  resolveAlbumFolderPath,
  resolveFolderQualityValue,
  resolveFolderTemplate,
  resolveDiscSubfolder,
  resolveTrackTemplate,
  getPathSep,
} from './downloadConfig.js';

export * from './downloadConfig.js';

const STORAGE_KEY = 'tdl_downloads_history_releases';
const MAX_HISTORY_RELEASES = 120;

let activeJob = null;
const queue = [];
// Job id -> cancellation token for preparations that have not reached the main queue yet.
const pendingEnqueues = new Map();
// Job id -> what the job was built.
const jobPlans = new Map();
// Cancelled job instanceId -> detached plan so an immediate re-enqueue cannot collide with it.
const cancelledPlansByInstance = new Map();
let provisionalPlanSeq = 0;
const subscribers = new Set();
const artistHydrationAttempted = new Set();
let artistHydrationPromise = null;

function normalizeReleaseVersion(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text || null;
}

// Queue id of a download job: `album_<id>` for releases, `track_<id>` for tracks.
export function buildDownloadJobId({ type = 'album', albumId = null, trackId = null } = {}) {
  return type === 'track' ? `track_${trackId}` : `album_${albumId}`;
}

// The version TIDAL states for a release, taken as stated.
function getReleaseVersion(album, track) {
  for (const source of [album, track?.album]) {
    if (!source || typeof source !== 'object') continue;
    const version =
      normalizeReleaseVersion(source.version) || normalizeReleaseVersion(source.rawVersion);
    if (version) return version;
  }
  return null;
}

// Fields every history track carries, whether it landed on disk or failed.
function serializeTrackRecord(t) {
  return {
    id: String(t.id),
    trackNumber: Number(t.trackNumber) || 1,
    volumeNumber: Number(t.volumeNumber) || 1,
    title: t.title || 'Untitled',
    artistId: t.artistId ? String(t.artistId) : null,
    artistName: t.artistName || '',
    artists: normalizeArtistEntries(t.artists),
    version: t.version || '',
    explicit: Boolean(t.explicit),
    duration: Number(t.duration) || 0,
    audioQuality: t.audioQuality || '',
    bitDepth: t.bitDepth ? Number(t.bitDepth) : null,
    sampleRate: t.sampleRate ? Number(t.sampleRate) : null,
    qualityMeasured: Boolean(t.qualityMeasured),
    mediaTags: Array.isArray(t.mediaTags) ? t.mediaTags : [],
  };
}

function serializeRelease(rel) {
  const releaseBitDepth = rel.bitDepth ? Number(rel.bitDepth) : null;
  const isMixed = Boolean(rel.qualityMixed);
  const downloadedTracks = Array.isArray(rel.downloadedTracks)
    ? rel.downloadedTracks.map((t) => ({
        ...serializeTrackRecord(t),
        filePath: typeof t.filePath === 'string' ? t.filePath : '',
        downloadedAt: Number(t.downloadedAt) || Date.now(),
      }))
    : [];
  const failedTracks = Array.isArray(rel.failedTracks)
    ? rel.failedTracks.map((t) => ({
        ...serializeTrackRecord(t),
        error: typeof t.error === 'string' ? t.error : '',
        code: t.code ? String(t.code) : null,
        failedAt: Number(t.failedAt) || Date.now(),
      }))
    : [];

  if (releaseBitDepth && releaseBitDepth <= 16 && !isMixed) {
    for (const track of [...downloadedTracks, ...failedTracks]) {
      if (!track.qualityMeasured && Number(track.bitDepth) > releaseBitDepth) {
        track.bitDepth = releaseBitDepth;
      }
    }
  }

  return {
    id: String(rel.id || rel.albumId),
    albumId: String(rel.albumId || rel.id),
    url: typeof rel.url === 'string' && rel.url ? rel.url : null,
    artistId: rel.artistId ? String(rel.artistId) : null,
    title: rel.title || '',
    artist: rel.artist || '',
    artists: normalizeArtistEntries(rel.artists),
    version: normalizeReleaseVersion(rel.version),
    coverUrl: rel.coverUrl || null,
    type: rel.type || 'ALBUM',
    rawType: rel.rawType || '',
    explicit: Boolean(rel.explicit),
    mediaTags: Array.isArray(rel.mediaTags) ? rel.mediaTags : [],
    audioQuality: rel.audioQuality || '',
    bitDepth: releaseBitDepth,
    sampleRate: rel.sampleRate ? Number(rel.sampleRate) : null,
    qualityMeasured: Boolean(rel.qualityMeasured),
    qualityMixed: isMixed,
    qualityCheckedAt: rel.qualityCheckedAt ? Number(rel.qualityCheckedAt) : null,
    totalTracks: Number(rel.totalTracks) || 1,
    numberOfVolumes: Math.max(
      Number(rel.numberOfVolumes) || 1,
      ...downloadedTracks.map((t) => Number(t?.volumeNumber) || 1),
      ...failedTracks.map((t) => Number(t?.volumeNumber) || 1),
    ),
    completedAt: Number(rel.completedAt) || Date.now(),
    downloadedTracks,
    failedTracks,
  };
}

function loadCompletedReleasesFromStorage() {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        return list
          .filter((item) => item && typeof item === 'object')
          .slice(0, MAX_HISTORY_RELEASES)
          .map(serializeRelease);
      }
    }
  } catch {
  }
  return [];
}

const completedReleases = loadCompletedReleasesFromStorage();
let jobEventEpoch = 0;

function persistCompletedReleases() {
  if (completedReleases.length > MAX_HISTORY_RELEASES) {
    completedReleases.length = MAX_HISTORY_RELEASES;
  }
  if (typeof localStorage === 'undefined') return;
  const toSave = completedReleases.slice(0, MAX_HISTORY_RELEASES).map(serializeRelease);
  let limit = toSave.length;
  for (;;) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(limit === toSave.length ? toSave : toSave.slice(0, limit)));
      return;
    } catch (error) {
      if (error?.name !== 'QuotaExceededError' || limit <= 10) {
        return;
      }
      limit = Math.max(10, Math.floor(limit / 2));
    }
  }
}

function notifyChange(eventData = {}) {
  for (const listener of subscribers) {
    try {
      listener({
        activeJob,
        queue: [...queue],
        completedReleases: [...completedReleases],
        ...eventData,
      });
    } catch {
      // One broken subscriber must not block the remaining listeners.
    }
  }
}

// Last measured stream quality per release and per track, remembered in the renderer.
const measuredQualityByAlbum = new Map();
const measuredQualityByTrack = new Map();

// Merges a new measurement into the remembered one.
function mergeRememberedQuality(previous, next) {
  if (!previous) return next;
  if (next?.withdrawn === true) return next;
  if (next?.complete === true || previous.complete !== true) return next;
  const tracksById = new Map();
  for (const track of [...(previous.tracks || []), ...(next.tracks || [])]) {
    tracksById.set(String(track.id), track);
  }
  return {
    ...previous,
    checkedAt: Number(next.checkedAt) || previous.checkedAt,
    tracks: [...tracksById.values()],
  };
}

function rememberQualityTracks(quality) {
  const tracks = Array.isArray(quality?.tracks) ? quality.tracks : [];
  for (const track of tracks) {
    const trackId = String(track?.id ?? '').trim();
    if (!trackId) continue;
    measuredQualityByTrack.set(trackId, {
      id: trackId,
      bitDepth: Number(track.bitDepth) > 0 ? Number(track.bitDepth) : null,
      sampleRate: Number(track.sampleRate) > 0 ? Number(track.sampleRate) : null,
      audioQuality: typeof track.audioQuality === 'string' ? track.audioQuality : null,
    });
  }
}

// Applies the remembered measurement of one track to a track-shaped object.
export function applyKnownTrackQuality(track) {
  if (!track || typeof track !== 'object') return track;
  const trackId = String(track.id ?? track.trackId ?? '').trim();
  const measured = trackId ? measuredQualityByTrack.get(trackId) : null;
  if (!measured) return track;
  applyReleaseQuality(
    { tracks: [track] },
    { checkedAt: null, complete: false, tracks: [measured] },
  );
  return track;
}

// Applies the remembered measurement of one release to a release-shaped object.
export function applyKnownAlbumQuality(album) {
  if (!album || typeof album !== 'object') return album;
  const albumId = String(album.id ?? album.albumId ?? '').trim();
  const quality = albumId ? measuredQualityByAlbum.get(albumId) : null;
  if (!quality) return album;

  const tracks = Array.isArray(album.tracks) ? album.tracks.map((track) => ({ ...track })) : [];
  const view = { ...album, tracks };
  const applied = applyReleaseQuality(view, quality);

  if (Array.isArray(album.tracks) && applied) {
    album.tracks = view.tracks;
  }
  // A withdrawn verdict leaves the release with its claim: the dimensions the
  // album object still carries came from the interrupted download.
  if (quality.withdrawn === true) {
    album.bitDepth = null;
    album.sampleRate = null;
    album.qualityMeasured = false;
    album.qualityMixed = false;
    album.qualityCheckedAt = view.qualityCheckedAt || album.qualityCheckedAt || null;
    if (view.qualityMeasuredTracks) album.qualityMeasuredTracks = view.qualityMeasuredTracks;
    if (view.qualityTotalTracks) album.qualityTotalTracks = view.qualityTotalTracks;
    return album;
  }
  album.bitDepth = view.bitDepth || album.bitDepth || null;
  album.sampleRate = view.sampleRate || album.sampleRate || null;
  album.qualityMeasured = Boolean(view.qualityMeasured || album.qualityMeasured);
  album.qualityMixed = quality.complete === true
    ? Boolean(view.qualityMixed)
    : (view.qualityMixed === true || album.qualityMixed === true);
  album.qualityCheckedAt = view.qualityCheckedAt || album.qualityCheckedAt || null;
  if (view.qualityMeasuredTracks) album.qualityMeasuredTracks = view.qualityMeasuredTracks;
  if (view.qualityTotalTracks) album.qualityTotalTracks = view.qualityTotalTracks;
  return album;
}

function getQualitySignature(quality) {
  if (!quality) return '';
  const tracks = Array.isArray(quality.tracks) ? quality.tracks : [];
  return [
    quality.complete === true ? 'release' : 'tracks',
    Number(quality.bitDepth) || '',
    Number(quality.sampleRate) || '',
    quality.mixed === true ? 'mixed' : '',
    quality.withdrawn === true ? 'withdrawn' : '',
    tracks
      .map((track) => `${track.id}:${Number(track.bitDepth) || ''}:${Number(track.sampleRate) || ''}:${track.audioQuality || ''}`)
      .join(','),
  ].join('|');
}

// Signature of the remembered measurement of a release.
export function getKnownQualityKey(albumIdInput) {
  const albumId = String(albumIdInput ?? '').trim();
  return albumId ? getQualitySignature(measuredQualityByAlbum.get(albumId)) : '';
}

// Repaints the stored badges of a release that is already in history.
function applyRememberedQualityToHistory(albumIdInput) {
  const albumId = String(albumIdInput ?? '').trim();
  if (!albumId) return false;
  const release = completedReleases.find((rel) => String(rel.albumId || rel.id) === albumId);
  if (!release) return false;

  const tracks = [
    ...(Array.isArray(release.downloadedTracks) ? release.downloadedTracks : []),
    ...(Array.isArray(release.failedTracks) ? release.failedTracks : []),
  ];
  const qualityKey = (bitDepth, sampleRate, measured, audioQuality = '') =>
    `${bitDepth || ''}:${sampleRate || ''}:${measured ? 1 : 0}:${audioQuality}`;
  const snapshot = (bitDepth, sampleRate, measured, mixed) => JSON.stringify([
    qualityKey(bitDepth, sampleRate, measured),
    mixed ? 'mixed' : '',
    tracks.map((track) => qualityKey(track.bitDepth, track.sampleRate, track.qualityMeasured, track.audioQuality)),
  ]);

  const before = snapshot(
    release.bitDepth,
    release.sampleRate,
    release.qualityMeasured,
    release.qualityMixed === true,
  );

  const view = {
    tracks,
    bitDepth: release.bitDepth || null,
    sampleRate: release.sampleRate || null,
    qualityMeasured: Boolean(release.qualityMeasured),
  };
  const quality = measuredQualityByAlbum.get(albumId);
  if (quality) {
    applyReleaseQuality(view, quality);
  } else {
    for (const track of tracks) applyKnownTrackQuality(track);
  }

  // A record that states the release (a verdict or its withdrawal) is what the
  // history entry repeats; a measurement of one file only adds to what is known.
  const nextMixed = quality?.complete === true || quality?.withdrawn === true
    ? Boolean(view.qualityMixed)
    : (view.qualityMixed === true || release.qualityMixed === true);
  if (snapshot(view.bitDepth, view.sampleRate, view.qualityMeasured, nextMixed) === before) {
    return false;
  }

  release.bitDepth = view.bitDepth || null;
  release.sampleRate = view.sampleRate || null;
  release.qualityMeasured = Boolean(view.qualityMeasured);
  release.qualityMixed = nextMixed;
  release.qualityCheckedAt = view.qualityCheckedAt || release.qualityCheckedAt || null;
  persistCompletedReleases();
  return true;
}

// Remembers a quality verdict published by the quality service.
function rememberMeasuredQuality(quality) {
  const albumId = String(quality?.albumId ?? '').trim();
  if (!albumId) return;
  const previous = measuredQualityByAlbum.get(albumId);
  const merged = mergeRememberedQuality(previous, quality);
  const learned = getQualitySignature(merged) !== getQualitySignature(previous);
  measuredQualityByAlbum.set(albumId, merged);
  rememberQualityTracks(quality);
  const historyChanged = applyRememberedQualityToHistory(albumId);
  if (historyChanged || learned) {
    notifyChange({ type: 'quality_updated', albumId });
  }
}

// Copies a release/track pair and applies the quality measurements remembered in the renderer.
function applyKnownQualityTo({ album = null, track = null } = {}) {
  const knownAlbum = album && typeof album === 'object' ? applyKnownAlbumQuality({ ...album }) : album;
  const knownTrack = track && typeof track === 'object' ? applyKnownTrackQuality({ ...track }) : track;
  if (knownTrack && knownTrack.album && typeof knownTrack.album === 'object') {
    knownTrack.album = applyKnownAlbumQuality({ ...knownTrack.album });
  }
  return { album: knownAlbum, track: knownTrack };
}

function hydrateJob(job) {
  if (!job || typeof job !== 'object') {
    return null;
  }

  const progress = job.progress || {};
  return {
    ...job,
    progress: {
      ...progress,
      completedTrackIds: new Set(
        Array.isArray(progress.completedTrackIds)
          ? progress.completedTrackIds.map(String)
          : [],
      ),
      // A job may run more than one track at once: every started track keeps its
      // own percentage so the row of a parallel track still shows a live bar.
      activeTrackIds: Array.isArray(progress.activeTrackIds)
        ? progress.activeTrackIds.map(String)
        : [],
      trackPercents: progress.trackPercents && typeof progress.trackPercents === 'object'
        ? { ...progress.trackPercents }
        : {},
    },
    cancel: Boolean(job.cancel),
  };
}

// Registers a renderer-side preparation under the job id it is going to enqueue.
function beginPendingEnqueue(key) {
  const token = { cancelled: false };
  pendingEnqueues.set(key, token);
  notifyChange({ type: 'pending_changed', key });
  return token;
}

function releasePendingEnqueue(key, token) {
  if (pendingEnqueues.get(key) === token) {
    pendingEnqueues.delete(key);
    notifyChange({ type: 'pending_changed', key });
  }
}

// Drops a preparation that has not reached the main queue yet.
function abortPendingEnqueue(key) {
  const token = pendingEnqueues.get(key);
  if (!token) {
    return false;
  }
  token.cancelled = true;
  pendingEnqueues.delete(key);
  notifyChange({ type: 'pending_changed', key });
  return true;
}

function sameJobInstance(a, b) {
  if (!a || !b || String(a.id) !== String(b.id)) return false;
  if (a.instanceId && b.instanceId) {
    return String(a.instanceId) === String(b.instanceId);
  }
  return true;
}

function removeQueuedJob(job) {
  if (!job) return;
  const index = queue.findIndex((queued) => sameJobInstance(queued, job));
  if (index !== -1) {
    queue.splice(index, 1);
  }
}

function findJobItem(job, trackId) {
  if (!job || !Array.isArray(job.items)) return null;
  const idStr = String(trackId);
  return job.items.find((entry) => String(entry.trackId) === idStr) || null;
}

function jobHasTrack(job, trackIdStr) {
  if (!job || !trackIdStr) return false;
  if (Array.isArray(job.items) && job.items.some((item) => String(item?.trackId) === trackIdStr)) {
    return true;
  }
  return job.type === 'track' && String(job.trackId) === trackIdStr;
}

// `true` when the running job lists the track but will not fetch it again.
function isResumedJobTrack(job, trackIdStr) {
  const plan = jobPlans.get(String(job?.id ?? ''));
  if (!plan || !trackIdStr) return false;
  const resumedFinished = Array.isArray(plan.resumedFinished) ? plan.resumedFinished : [];
  return resumedFinished.some((trackId) => String(trackId) === trackIdStr);
}

function findJobTrack(job, trackId) {
  if (!job) return null;
  const idStr = String(trackId);
  const item = findJobItem(job, trackId);
  if (item?.track) {
    return item.track;
  }
  if (Array.isArray(job.album?.tracks)) {
    return job.album.tracks.find((track) => String(track.id) === idStr) || null;
  }
  return job.track && String(job.track.id) === idStr ? job.track : null;
}

function getTrackTitleFromJob(job, trackId, fallback = '') {
  const track = findJobTrack(job, trackId);
  return getTrackTitle(track) || fallback;
}

// Rebuilds the metadata of a failed track from its job item when the job snapshot carries no track object.
function buildFailedJobTrack(job, trackId) {
  const idStr = String(trackId ?? '');
  if (!idStr) return null;
  const item = findJobItem(job, trackId);
  const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {};
  const album = job?.album || job?.track?.album || null;
  return {
    id: idStr,
    title: payload.trackTitle || job?.track?.title || job?.title || 'Unknown Track',
    trackNumber: payload.trackNumber ?? ((Number(item?.trackIndex) || 0) + 1),
    volumeNumber: payload.discNumber ?? 1,
    duration: payload.duration ?? null,
    artistId: payload.artistId || null,
    artistName: payload.artistName || job?.artist || album?.artistName || '',
    artists: Array.isArray(payload.artistNames) ? payload.artistNames : [],
    audioQuality: payload.audioQuality || '',
    bitDepth: payload.bitDepth ?? null,
    sampleRate: payload.sampleRate ?? null,
    mediaTags: Array.isArray(payload.mediaTags) ? payload.mediaTags : [],
  };
}

// Files one failed track of a job under its release in the download history.
function recordJobTrackFailure(job, trackId, error = '', code = null) {
  const idStr = String(trackId ?? '');
  if (!idStr) return;
  const track = findJobTrack(job, idStr) || buildFailedJobTrack(job, idStr);
  if (!track) return;
  recordFailedTrack({
    album: job?.album || job?.track?.album || null,
    track,
    error,
    code,
  });
}

function resolveReleaseArtistId(album, track) {
  const id = album?.artistId || album?.artist?.id || track?.artistId || track?.artist?.id || null;
  return id ? String(id) : null;
}

// Keeps history rows in release order: disc first, then track number.
function sortHistoryTracks(tracks) {
  tracks.sort((a, b) => {
    const volumeDiff = (Number(a.volumeNumber) || 1) - (Number(b.volumeNumber) || 1);
    if (volumeDiff !== 0) return volumeDiff;
    return (Number(a.trackNumber) || 0) - (Number(b.trackNumber) || 0);
  });
  return tracks;
}

function isLossyTrackQuality(track) {
  const audioQuality = String(track?.audioQuality || '').trim().toUpperCase();
  return audioQuality === 'HIGH' || audioQuality === 'LOW';
}

// Builds one history track record shared by downloaded and failed entries.
function buildHistoryTrackRecord(track, { album = null, artistId = null, existing = null, fallbackNumber = 1 } = {}) {
  const lossy = isLossyTrackQuality(track);
  // Preserve prior measured dimensions when a retry record has none.
  const keepExisting = !track.qualityMeasured && !lossy && existing?.qualityMeasured === true;
  const bitDepth = keepExisting
    ? existing.bitDepth
    : (track.bitDepth || (lossy ? null : album?.bitDepth) || null);
  const sampleRate = keepExisting
    ? existing.sampleRate
    : (track.sampleRate || (lossy ? null : album?.sampleRate) || null);
  return {
    id: String(track.id),
    trackNumber: Number(track.trackNumber || (existing?.trackNumber ?? fallbackNumber)),
    volumeNumber: Number(track.volumeNumber || 1),
    title: getTrackTitle(track),
    artistId: track.artistId ? String(track.artistId) : null,
    artistName: track.artistName || album?.artistName || '',
    artists: normalizeArtistEntries(
      track.artists,
      track.artistName || album?.artistName || '',
      track.artistId || artistId,
    ),
    version: track.version || '',
    explicit: Boolean(track.explicit),
    duration: Number(track.duration || 0),
    audioQuality: track.audioQuality || album?.audioQuality || '',
    bitDepth,
    sampleRate,
    qualityMeasured: keepExisting ? true : Boolean(track.qualityMeasured),
    mediaTags: Array.isArray(track.mediaTags) && track.mediaTags.length > 0
      ? track.mediaTags
      : (Array.isArray(album?.mediaTags) ? album.mediaTags : []),
  };
}

// Finds the history entry of the release a track belongs to, creating it (and moving it to the top) on first contact.
function ensureHistoryRelease({ album = null, track = null }) {
  const trackIdStr = String(track?.id ?? '');
  const resolvedAlbumId = album?.id ?? track?.album?.id ?? track?.albumId;
  const albumIdStr = resolvedAlbumId ? String(resolvedAlbumId) : `single_${trackIdStr}`;

  const artistIdStr = resolveReleaseArtistId(album, track);
  const albumTitle = album?.title || track?.album?.title || track?.title || 'Untitled';
  const artistName = album?.artistName || track?.artistName || 'Unknown Artist';
  const releaseArtists = normalizeArtistEntries(album?.artists, artistName, artistIdStr);
  const releaseVersion = getReleaseVersion(album, track);
  const coverUrl = album?.coverUrl || track?.album?.coverUrl || track?.coverUrl || null;
  const releaseType = album?.type || track?.album?.type || 'ALBUM';
  const releaseRawType = album?.rawType || track?.album?.rawType || '';
  const isExplicit = Boolean(album?.explicit || track?.explicit);
  const mediaTags = Array.isArray(album?.mediaTags)
    ? album.mediaTags
    : (Array.isArray(track?.mediaTags) ? track.mediaTags : []);
  const releaseAudioQuality = album?.audioQuality || track?.album?.audioQuality || '';
  const releaseBitDepth = album?.bitDepth || track?.album?.bitDepth || null;
  const releaseSampleRate = album?.sampleRate || track?.album?.sampleRate || null;
  const releaseQualityMeasured = Boolean(album?.qualityMeasured || track?.album?.qualityMeasured);
  const releaseQualityMixed = Boolean(album?.qualityMixed || track?.album?.qualityMixed);

  const totalTracks = Array.isArray(album?.tracks) && album.tracks.length > 0
    ? album.tracks.length
    : (album?.numberOfTracks || track?.album?.numberOfTracks || 1);
  const numberOfVolumes = Math.max(
    Number(album?.numberOfVolumes) || Number(track?.album?.numberOfVolumes) || 1,
    Number(track?.volumeNumber) || 1,
    ...(Array.isArray(album?.tracks) ? album.tracks.map((t) => Number(t?.volumeNumber) || 1) : []),
  );

  const releaseUrl = album?.url || track?.album?.url || null;
  let release = completedReleases.find((r) => String(r.albumId) === albumIdStr);

  if (!release) {
    release = {
      id: albumIdStr,
      albumId: albumIdStr,
      url: releaseUrl,
      artistId: artistIdStr ? String(artistIdStr) : null,
      title: albumTitle,
      artist: artistName,
      artists: releaseArtists,
      version: releaseVersion,
      coverUrl,
      type: releaseType,
      rawType: releaseRawType,
      explicit: isExplicit,
      mediaTags,
      audioQuality: releaseAudioQuality,
      bitDepth: releaseBitDepth,
      sampleRate: releaseSampleRate,
      qualityMeasured: releaseQualityMeasured,
      qualityMixed: releaseQualityMixed,
      totalTracks: Math.max(1, totalTracks),
      numberOfVolumes,
      downloadedTracks: [],
      failedTracks: [],
      completedAt: Date.now(),
    };
    completedReleases.unshift(release);
  } else {
    if (artistIdStr && !release.artistId) release.artistId = String(artistIdStr);
    if (releaseUrl && !release.url) release.url = releaseUrl;
    if (isExplicit && !release.explicit) release.explicit = true;
    if ((!release.title || release.title === 'Untitled') && albumTitle && albumTitle !== 'Untitled') {
      release.title = albumTitle;
    }
    if ((!release.artist || release.artist === 'Unknown Artist') && artistName && artistName !== 'Unknown Artist') {
      release.artist = artistName;
    }
    if (
      (!Array.isArray(release.artists) || release.artists.length === 0) &&
      releaseArtists.length > 0
    ) {
      release.artists = releaseArtists;
    }
    if (coverUrl && !release.coverUrl) release.coverUrl = coverUrl;
    if (!release.version && releaseVersion) release.version = releaseVersion;
    if (!release.rawType && releaseRawType) release.rawType = releaseRawType;
    if ((!Array.isArray(release.mediaTags) || release.mediaTags.length === 0) && mediaTags.length > 0) {
      release.mediaTags = mediaTags;
    }
    if (releaseQualityMeasured) {
      if (releaseAudioQuality) release.audioQuality = releaseAudioQuality;
      if (releaseBitDepth) release.bitDepth = releaseBitDepth;
      if (releaseSampleRate) release.sampleRate = releaseSampleRate;
      release.qualityMeasured = true;
      release.qualityMixed = Boolean(releaseQualityMixed);
    } else {
      if (!release.audioQuality && releaseAudioQuality) release.audioQuality = releaseAudioQuality;
      if (!release.bitDepth && releaseBitDepth) release.bitDepth = releaseBitDepth;
      if (!release.sampleRate && releaseSampleRate) release.sampleRate = releaseSampleRate;
    }
    if (totalTracks > release.totalTracks) release.totalTracks = totalTracks;
    if (numberOfVolumes > (Number(release.numberOfVolumes) || 1)) {
      release.numberOfVolumes = numberOfVolumes;
    }
    release.completedAt = Date.now();

    const idx = completedReleases.indexOf(release);
    if (idx > 0) {
      completedReleases.splice(idx, 1);
      completedReleases.unshift(release);
    }
  }

  return release;
}

function recordDownloadedTrack({ album = null, track = null, filePath = '' }) {
  if (!track || !track.id) return;
  const trackIdStr = String(track.id);
  // The job snapshot main sends back carries TIDAL's claim only: the measured
  // dimensions the user already saw on the release page live in the renderer.
  const known = applyKnownQualityTo({ album, track });
  const release = ensureHistoryRelease(known);
  if (!Array.isArray(release.failedTracks)) release.failedTracks = [];

  const existingIdx = release.downloadedTracks.findIndex((t) => String(t.id) === trackIdStr);
  const existingTrack = existingIdx !== -1 ? release.downloadedTracks[existingIdx] : null;
  const trackRecord = {
    ...buildHistoryTrackRecord(known.track, {
      album: known.album,
      artistId: resolveReleaseArtistId(known.album, known.track),
      existing: existingTrack,
      fallbackNumber: release.downloadedTracks.length + 1,
    }),
    filePath: String(filePath || existingTrack?.filePath || ''),
    downloadedAt: Date.now(),
  };

  if (existingIdx !== -1) {
    release.downloadedTracks[existingIdx] = trackRecord;
  } else {
    release.downloadedTracks.push(trackRecord);
  }
  sortHistoryTracks(release.downloadedTracks);

  // A track that just landed on disk is no longer a failed one.
  if (release.failedTracks.length > 0) {
    release.failedTracks = release.failedTracks.filter((entry) => String(entry.id) !== trackIdStr);
  }

  // The history badge states a mixed release as `24-44#`: the files on disk do
  // not all share one pair.
  release.qualityMixed = resolveHistoryMixedQuality(release, known.album);

  persistCompletedReleases();
}

// Keeps a track that never landed on disk in history next to the downloaded ones.
function recordFailedTrack({ album = null, track = null, error = '', code = null }) {
  if (!track || !track.id) return;
  const trackIdStr = String(track.id);
  const known = applyKnownQualityTo({ album, track });
  const release = ensureHistoryRelease(known);
  if (!Array.isArray(release.failedTracks)) release.failedTracks = [];

  const downloadedIdx = release.downloadedTracks.findIndex((t) => String(t.id) === trackIdStr);
  if (downloadedIdx !== -1) {
    release.downloadedTracks.splice(downloadedIdx, 1);
  }

  const failedIdx = release.failedTracks.findIndex((t) => String(t.id) === trackIdStr);
  const existingTrack = failedIdx !== -1 ? release.failedTracks[failedIdx] : null;
  const failedRecord = {
    ...buildHistoryTrackRecord(known.track, {
      album: known.album,
      artistId: resolveReleaseArtistId(known.album, known.track),
      existing: existingTrack,
      fallbackNumber: release.downloadedTracks.length + release.failedTracks.length + 1,
    }),
    error: String(error || ''),
    code: code ? String(code) : null,
    failedAt: Date.now(),
  };

  if (failedIdx !== -1) {
    release.failedTracks[failedIdx] = failedRecord;
  } else {
    release.failedTracks.push(failedRecord);
  }
  sortHistoryTracks(release.failedTracks);
  release.qualityMixed = resolveHistoryMixedQuality(release, known.album);

  persistCompletedReleases();
}

// Applies the measured quality of a downloaded track.
function applyDownloadedTrackQuality({
  albumId = null,
  album = null,
  track = null,
  quality = null,
  totalTracks = null,
  wholeRelease = false,
} = {}) {
  const resolvedAlbumId = String(
    albumId ?? album?.id ?? album?.albumId ?? track?.albumId ?? track?.album?.id ?? '',
  ).trim();
  if (!resolvedAlbumId || !track?.id) return null;

  const record = recordDownloadedTrackQuality({
    albumId: resolvedAlbumId,
    trackId: track.id,
    quality,
    totalTracks: totalTracks || album?.tracks?.length || album?.numberOfTracks || null,
    wholeRelease,
  });
  if (!record) return null;

  // The job snapshot the renderer holds is not one of the published surfaces.
  if (album) applyReleaseQuality(album, record);
  applyReleaseQuality({ tracks: [track] }, record);
  return record;
}

// Whether a job fetches only the tracks of its release that are not on disk.
function isResumedReleaseJob(jobIdInput) {
  const plan = jobPlans.get(String(jobIdInput ?? ''));
  if (!plan) return false;
  return (plan.resumedFinished?.length || 0) > 0;
}

// A download that was interrupted or failed a track states no release verdict.
function withdrawInterruptedReleaseQuality(job) {
  const albumId = String(
    job?.albumId ?? job?.album?.id ?? job?.track?.albumId ?? job?.track?.album?.id ?? '',
  ).trim();
  if (!albumId) return;
  const release = completedReleases.find((entry) => String(entry.albumId || entry.id) === albumId);
  if (isHistoryReleaseCompleted(release)) return;
  withdrawReleaseQuality(albumId);
}

// How many tracks of a job landed on disk: main sends the ids as an array, the hydrated snapshot holds them as a Set.
function countCompletedTracks(job) {
  const source = job?.progress?.completedTrackIds;
  if (source instanceof Set) return source.size;
  return Array.isArray(source) ? source.length : 0;
}

// A cancelled release download keeps the files it landed.
function settleInterruptedRelease(job) {
  const albumId = String(job?.albumId ?? job?.album?.id ?? '').trim();
  if (albumId && countCompletedTracks(job) > 0) {
    finalizeJobFolder(job, { interrupted: true }).catch(() => {});
    return;
  }
  if (job?.instanceId && cancelledPlansByInstance.has(String(job.instanceId))) {
    cancelledPlansByInstance.delete(String(job.instanceId));
    return;
  }
  forgetJobPlan(job.id, job?.instanceId ?? null);
}

// Whether a measured quality record states both dimensions of a lossless stream.
function hasMeasuredPair(quality) {
  return Number(quality?.bitDepth) > 0 && Number(quality?.sampleRate) > 0;
}

function asMeasuredPair(quality) {
  return { bitDepth: Number(quality.bitDepth), sampleRate: Number(quality.sampleRate) };
}

// Whether a history entry is a mixed release: the files it lists do not all share one pair.
function resolveHistoryMixedQuality(release, album = null) {
  if (album?.qualityMixed === true) return true;
  const measuredTracks = [
    ...(Array.isArray(release?.downloadedTracks) ? release.downloadedTracks : []),
    ...(Array.isArray(release?.failedTracks) ? release.failedTracks : []),
  ].filter((track) => track?.qualityMeasured === true);
  return isMixedQualityTracks(measuredTracks);
}

// Whether a measured stream record (a verification answer or a remembered measurement) states more than one stream quality.
function isRecordMixedQuality(record) {
  if (record?.mixed === true) return true;
  return isMixedQualityTracks(Array.isArray(record?.tracks) ? record.tracks : []);
}

// Whether a release payload is mixed: its verdict says so, or its measured tracks state different pairs.
function isAlbumMixedQuality(album) {
  if (album?.qualityMixed === true) return true;
  const measuredTracks = (Array.isArray(album?.tracks) ? album.tracks : [])
    .filter((track) => track?.qualityMeasured === true);
  return isMixedQualityTracks(measuredTracks);
}

// The pair a release was measured at when it is already known.
function resolveMeasuredReleaseQuality(albumIdInput, album = null) {
  const albumId = String(albumIdInput ?? '').trim();

  if (albumId) {
    const release = completedReleases.find(
      (entry) => String(entry.albumId || entry.id) === albumId,
    );
    // The files an earlier download left sit in the same folder.
    const historyMixed = Boolean(release) && resolveHistoryMixedQuality(release);

    const downloaded = getDownloadedReleaseQuality(albumId);
    if (hasMeasuredPair(downloaded)) {
      return {
        ...asMeasuredPair(downloaded),
        mixed: downloaded.mixed === true || historyMixed,
      };
    }

    if (release?.qualityMeasured && hasMeasuredPair(release)) {
      return { ...asMeasuredPair(release), mixed: historyMixed };
    }

    const remembered = measuredQualityByAlbum.get(albumId);
    if (remembered?.complete === true && hasMeasuredPair(remembered)) {
      return {
        ...asMeasuredPair(remembered),
        mixed: isRecordMixedQuality(remembered) || historyMixed,
      };
    }
  }

  if (album?.qualityMeasured === true && hasMeasuredPair(album)) {
    return { ...asMeasuredPair(album), mixed: isAlbumMixedQuality(album) };
  }

  return null;
}

// The measured stream of a track that is already on disk, in the order the measurements are known.
function resolveKnownTrackQuality(track) {
  const trackId = String(track?.id ?? track?.trackId ?? '').trim();
  if (!trackId) return null;

  const measured = getDownloadedTrackQuality(trackId);
  if (measured) return measured;

  const remembered = measuredQualityByTrack.get(trackId);
  if (remembered) return { ...remembered };

  for (const release of completedReleases) {
    const rows = [
      ...(Array.isArray(release?.downloadedTracks) ? release.downloadedTracks : []),
      ...(Array.isArray(release?.failedTracks) ? release.failedTracks : []),
    ];
    const entry = rows.find(
      (row) => String(row?.id) === trackId && row?.qualityMeasured === true && hasMeasuredPair(row),
    );
    if (entry) {
      return {
        bitDepth: Number(entry.bitDepth),
        sampleRate: Number(entry.sampleRate),
        audioQuality: null,
      };
    }
  }

  if (track?.qualityMeasured === true && hasMeasuredPair(track)) {
    return {
      bitDepth: Number(track.bitDepth),
      sampleRate: Number(track.sampleRate),
      audioQuality: null,
    };
  }

  return null;
}

// The `%quality%` label of a track file.
function resolveTrackQualityLabel(trackIdInput) {
  const trackId = String(trackIdInput ?? '').trim();
  if (!trackId) return '';
  const measured = resolveKnownTrackQuality({ id: trackId });
  return hasMeasuredPair(measured) ? resolveFolderQualityValue(measured) : '';
}

// The `%quality%` label of the folder an interrupted release download leaves.
function resolveLandedFolderQualityLabel(entries = []) {
  const pairs = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const quality = resolveKnownTrackQuality({ id: entry?.trackId });
    if (hasMeasuredPair(quality)) pairs.push(quality);
  }
  const majority = pickMajorityQuality(pairs);
  if (!majority) return '';
  return resolveFolderQualityValue({ ...majority, mixed: isMixedQualityTracks(pairs) });
}

// The `%quality%` label a finished folder states.
function resolveFinishedFolderQualityLabel({
  job = null,
  albumId = '',
  album = null,
  entries = [],
  interrupted = false,
  reusedExistingFolder = false,
} = {}) {
  const measured = resolveMeasuredReleaseQuality(albumId, album);
  const verdictLabel = measured ? resolveFolderQualityValue(measured) : '';
  if (interrupted) return resolveLandedFolderQualityLabel(entries) || verdictLabel;
  if (job?.type !== 'track') return verdictLabel;
  if (reusedExistingFolder) return verdictLabel;
  if (!Array.isArray(entries) || entries.length !== 1) return verdictLabel;
  return resolveTrackQualityLabel(entries[0].trackId) || verdictLabel;
}

function applyDownloadJobEvent(event = {}) {
  jobEventEpoch += 1;
  const type = event.type;
  const job = hydrateJob(event.job);

  if (!job) {
    return;
  }

  if (type === 'queued') {
    if (!queue.some((queued) => queued.id === job.id)) {
      queue.push(job);
    }
    notifyChange({ type: 'queued', job });
    showToast(`Added "${job.title}" to download queue (#${event.position || queue.length})`);
    return;
  }

  if (type === 'job_updated') {
    if (activeJob && sameJobInstance(activeJob, job)) {
      activeJob = job;
    } else {
      const idx = queue.findIndex((queued) => sameJobInstance(queued, job));
      if (idx !== -1) {
        queue[idx] = job;
      }
    }
    if (event.removedTrackId) {
      const plan = jobPlans.get(String(job.id));
      if (plan && Array.isArray(plan.items)) {
        const removedKey = String(event.removedTrackId);
        plan.items = plan.items.filter((entry) => String(entry.trackId) !== removedKey);
      }
    }
    if (event.addedTitle) {
      showToast(`Added "${event.addedTitle}" to download queue`);
    } else if (event.removedTitle) {
      showToast(`Removed from queue: ${event.removedTitle}`);
    }
    notifyChange({
      type: 'job_updated',
      job,
      addedTrackIds: event.addedTrackIds || [],
      removedTrackId: event.removedTrackId || null,
    });
    return;
  }

  if (type === 'started') {
    removeQueuedJob(job);
    activeJob = job;
    // The first track is requested right away: the job spends no probe at its
    // start, the dimensions come back with every finished track.
    notifyChange({ type: 'started', job });
    return;
  }

  if (type === 'track_started') {
    removeQueuedJob(job);
    activeJob = job;
    notifyChange({ type: 'track_started', job, trackIndex: event.trackIndex });
    return;
  }

  if (type === 'track_completed') {
    removeQueuedJob(job);
    activeJob = job;
    const track = findJobTrack(job, event.trackId);
    const item = findJobItem(job, event.trackId);
    const quality = event.quality || item?.quality || null;
    const album = job.album || job.track?.album || null;
    if (track && quality) {
      const fullTrackCount = Array.isArray(album?.tracks) && album.tracks.length > 0
        ? album.tracks.length
        : (Number(album?.numberOfTracks) || job.totalTracks || null);
      applyDownloadedTrackQuality({
        albumId: job.albumId || album?.id || track?.albumId || track?.album?.id || null,
        album,
        track,
        quality,
        totalTracks: fullTrackCount,
        // A download of the whole release covers the release itself: its verdict may be stated as the files land.
        wholeRelease: job.type === 'album' && !isResumedReleaseJob(job.id),
      });
    }
    if (track) {
      recordDownloadedTrack({
        album,
        track,
        filePath: item?.targetFilePath || '',
      });
    }
    const trackTitle = getTrackTitleFromJob(job, event.trackId, job.title);
    if (job.type === 'track' && (job.totalTracks || job.items?.length || 1) === 1) {
      showToast(`Downloaded "${trackTitle}"`);
    }
    notifyChange({ type: 'track_completed', job, trackId: event.trackId });
    return;
  }

  if (type === 'track_failed') {
    removeQueuedJob(job);
    activeJob = job;
    const title = getTrackTitleFromJob(job, event.trackId, job.title);
    // Tracks that TIDAL only serves as lossy or preview are skipped on purpose:
    // nothing was downloaded, so the toast must not claim a failure.
    const isSkip = event.code === 'LOSSY_STREAM_DISABLED' || event.code === 'PREVIEW_ONLY';
    // The track stays in the history of its release: a half-downloaded album
    // must show the gaps instead of looking complete.
    recordJobTrackFailure(job, event.trackId, event.error, event.code);
    showToast(
      `${isSkip ? 'Skipped' : 'Failed to download'} "${title}": ${event.error || 'Download failed'}`,
      4000,
    );
    notifyChange({
      type: 'track_failed',
      job,
      trackId: event.trackId,
      error: event.error,
      code: event.code || null,
    });
    return;
  }

  if (type === 'album_completed') {
    removeQueuedJob(job);
    activeJob = job;
    const completed = job.progress.completedTrackIds.size;
    const releaseTitle = job.album?.title || job.title;
    showToast(`Downloaded "${releaseTitle}" (${completed}/${job.totalTracks})`);
    notifyChange({ type: 'album_completed', job });
    // The release is on disk under the template names its files were written
    // with: only the folder takes the pair its files state.
    finalizeJobFolder(job).catch(() => {});
    return;
  }

  if (type === 'album_failed') {
    removeQueuedJob(job);
    activeJob = job;
    const completed = job.progress.completedTrackIds.size;
    const releaseTitle = job.album?.title || job.title;
    showToast(
      `Downloaded "${releaseTitle}" with errors (${completed}/${job.totalTracks})`,
      5000,
    );
    notifyChange({ type: 'album_failed', job });
    // A release that failed a track keeps the folder it was named with for the retry.
    withdrawInterruptedReleaseQuality(job);
    forgetJobPlan(job.id);
    return;
  }

  if (type === 'job_failed') {
    removeQueuedJob(job);
    activeJob = job;
    forgetJobPlan(job.id);
    withdrawInterruptedReleaseQuality(job);
    showToast(`Download failed: ${event.error || job.error || 'Unknown error'}`, 4000);
    notifyChange({ type: 'job_failed', job, error: event.error || job.error });
    return;
  }

  if (type === 'track_retry') {
    removeQueuedJob(job);
    activeJob = job;
    notifyChange({
      type: 'track_retry',
      job,
      trackId: event.trackId,
      attempt: event.attempt,
      maxRetries: event.maxRetries,
    });
    return;
  }

  if (type === 'track_pause' || type === 'release_pause') {
    if (activeJob && sameJobInstance(activeJob, job)) {
      activeJob = job;
      notifyChange({ type, job, pauseMs: event.pauseMs || 0 });
    }
    return;
  }

  if (type === 'cancelled') {
    activeSyncTerminated?.add(String(job.id));
    removeQueuedJob(job);
    if (activeJob && sameJobInstance(activeJob, job)) {
      activeJob = null;
    }
    if (job.instanceId) {
      const key = String(job.id);
      const plan = jobPlans.get(key);
      if (plan && (!plan.instanceId || String(plan.instanceId) === String(job.instanceId))) {
        cancelledPlansByInstance.set(String(job.instanceId), plan);
        jobPlans.delete(key);
      }
    }
    withdrawInterruptedReleaseQuality(job);
    showToast(`Cancelled download: ${job.title}`);
    notifyChange({ type: 'cancelled', job });
    return;
  }

  if (type === 'finished') {
    activeSyncTerminated?.add(String(job.id));
    removeQueuedJob(job);
    if (activeJob && sameJobInstance(activeJob, job)) {
      activeJob = null;
    }
    // A renderer that missed the per-track failure events (reload, late attach)
    // still learns from the final snapshot that the release is incomplete.
    if (Array.isArray(job.failedTracks)) {
      for (const failure of job.failedTracks) {
        recordJobTrackFailure(job, failure?.trackId, failure?.error, failure?.code);
      }
    }
    if (job.status === 'completed') {
      // A single-track job - and a renderer that attached after the completion - reports its completion only here.
      finalizeJobFolder(job).catch(() => {});
    } else {
      // A broken job and a release that failed a track keep their files and the folder the job wrote them into for the retry.
      withdrawInterruptedReleaseQuality(job);
      if (job.status === 'cancelled') {
        settleInterruptedRelease(job);
      } else {
        forgetJobPlan(job.id, job.instanceId ?? null);
      }
    }
    notifyChange({ type: 'finished', job });
    return;
  }

  if (type === 'job_paths_updated') {
    if (activeJob && sameJobInstance(activeJob, job)) {
      activeJob = job;
    }
    const plan = jobPlans.get(String(job.id));
    if (plan) {
      if (event.albumDir) plan.albumDir = String(event.albumDir);
      if (event.qualityLabel) plan.qualityLabel = String(event.qualityLabel);
      const updatedById = new Map(
        (Array.isArray(event.items) ? event.items : []).map((entry) => [String(entry?.trackId), entry]),
      );
      for (const item of plan.items) {
        const next = updatedById.get(String(item.trackId));
        if (next?.targetFilePath) item.targetFilePath = String(next.targetFilePath);
        if (!item.qualityLabel && event.qualityLabel) item.qualityLabel = String(event.qualityLabel);
      }
    }
    return;
  }

  if (type === 'dequeued') {
    activeSyncTerminated?.add(String(job.id));
    removeQueuedJob(job);
    forgetJobPlan(job.id, job.instanceId ?? null);
    const displayTitle =
      (Array.isArray(job.items) && job.items.length > 1 ? job.album?.title : null) || job.title;
    showToast(`Removed from queue: ${displayTitle}`);
    notifyChange({ type: 'dequeued', job });
  }
}

let activeSyncTerminated = null;

async function syncQueueFromMain() {
  if (typeof window === 'undefined' || !window.tidal?.getDownloadQueue) {
    return;
  }

  const startEpoch = jobEventEpoch;
  const terminated = new Set();
  activeSyncTerminated = terminated;
  try {
    const state = await window.tidal.getDownloadQueue();
    if (jobEventEpoch === startEpoch && !activeJob && queue.length === 0) {
      activeJob = hydrateJob(state?.activeJob);
      queue.length = 0;
      for (const rawJob of Array.isArray(state?.queue) ? state.queue : []) {
        const job = hydrateJob(rawJob);
        if (job) {
          queue.push(job);
        }
      }
      notifyChange({ type: 'queue_synced' });
      return;
    }

    let changed = false;
    const remoteActive = hydrateJob(state?.activeJob);
    if (!activeJob && remoteActive && !terminated.has(String(remoteActive.id))) {
      activeJob = remoteActive;
      changed = true;
    }
    for (const rawJob of Array.isArray(state?.queue) ? state.queue : []) {
      const job = hydrateJob(rawJob);
      if (!job) continue;
      const idStr = String(job.id);
      if (terminated.has(idStr)) continue;
      if (activeJob && String(activeJob.id) === idStr) continue;
      if (queue.some((existing) => String(existing.id) === idStr)) continue;
      queue.push(job);
      changed = true;
    }
    if (changed) {
      notifyChange({ type: 'queue_synced' });
    }
  } catch {
    // Queue hydration is best-effort; the next event retries the sync.
  } finally {
    if (activeSyncTerminated === terminated) {
      activeSyncTerminated = null;
    }
  }
}

function collectArtistNames(source) {
  if (!Array.isArray(source?.artists)) return [];
  return source.artists
    .map((artist) => {
      if (!artist) return '';
      if (typeof artist === 'string') return artist.trim();
      return resolveArtistDisplayName(artist, '');
    })
    .filter(Boolean);
}

function buildTrackDownloadPayload(track, album = null, targetFilePath = null, options = {}) {
  const tags = Array.isArray(track.mediaTags) ? track.mediaTags : [];
  const albumTags = Array.isArray(album?.mediaTags) ? album.mediaTags : [];
  const nestedAlbumTags = Array.isArray(track.album?.mediaTags) ? track.album.mediaTags : [];
  const allMediaTags = [...new Set([...tags, ...albumTags, ...nestedAlbumTags].filter((tag) => typeof tag === 'string'))];
  const mediaTagSet = new Set(allMediaTags.map((tag) => tag.trim().toUpperCase()));

  const releaseBitDepth =
    Number(track.bitDepth) || Number(album?.bitDepth) || Number(track.album?.bitDepth) || 0;
  const releaseSampleRate =
    Number(track.sampleRate) || Number(album?.sampleRate) || Number(track.album?.sampleRate) || 0;
  const qualityFlags = [track.audioQuality, album?.audioQuality, track.album?.audioQuality]
    .filter(Boolean)
    .map((quality) => String(quality).trim().toUpperCase());

  const hasHiResQualityFlag =
    qualityFlags.includes('HI_RES_LOSSLESS') ||
    qualityFlags.includes('HIRES_LOSSLESS') ||
    qualityFlags.includes('HI_RES');
  const hasHiResTag = mediaTagSet.has('HIRES_LOSSLESS') || mediaTagSet.has('MQA');
  const hasNonHiResTag = mediaTagSet.has('LOSSLESS');
  const isHiRes =
    track.qualityMeasured === true && (releaseBitDepth > 0 || releaseSampleRate > 0)
      ? releaseBitDepth > 16 || releaseSampleRate > 48000
      : hasHiResQualityFlag ||
        hasHiResTag ||
        (!hasNonHiResTag && (releaseBitDepth > 16 || releaseSampleRate > 48000));

  const effectiveQuality = isHiRes ? 'HI_RES_LOSSLESS' : 'LOSSLESS';
  const effectiveBitDepth = releaseBitDepth || (isHiRes ? 24 : 16);

  const embedSize = getEmbedCoverSize();
  const embedCoverUrl = embedSize !== 'off' ? resolveCoverUrlForSize(album, track, 'origin') : null;
  const embedMaxDimension = embedSize === 'custom' ? getEmbedCoverCustomSize() : null;

  const saveSize = getSaveCoverSize();
  const saveCoverUrl = saveSize !== 'off' ? resolveCoverUrlForSize(album, track, 'origin') : null;
  const saveMaxDimension = saveSize === 'custom' ? getSaveCoverCustomSize() : null;

  let saveCoverPath = null;
  if (saveCoverUrl && targetFilePath) {
    let folderDir = String(options?.coverDir || '').replace(/[\\/]+$/, '');
    if (!folderDir) {
      const lastSep = Math.max(targetFilePath.lastIndexOf('\\'), targetFilePath.lastIndexOf('/'));
      if (lastSep > 0) {
        folderDir = targetFilePath.slice(0, lastSep);
      }
    }
    if (folderDir) {
      const sep = getPathSep(folderDir);
      const rawCoverName = sanitizeFileName(getCoverFileName()).replace(/\.jpe?g$/i, '') || DEFAULT_COVER_FILE_NAME;
      saveCoverPath = `${folderDir}${sep}${rawCoverName}.jpg`;
    }
  }

  return {
    trackId: track.id,
    trackTitle: getTrackTitle(track),
    version: track.version || '',
    artistName: track.artistName || album?.artistName || 'Unknown Artist',
    albumTitle: getAlbumTitle(album, track, 'Single'),
    albumArtist: album?.artistName || track.artistName || 'Unknown Artist',
    bitDepth: effectiveBitDepth,
    sampleRate: releaseSampleRate || null,
    audioQuality: effectiveQuality,
    mediaTags: allMediaTags,
    trackNumber: track.trackNumber,
    trackTotal: album?.numberOfTracks || null,
    discNumber: track.volumeNumber,
    discTotal: album?.numberOfVolumes || null,
    date: album?.releaseDate,
    isrc: track.isrc,
    copyright: album?.copyright,
    upc: album?.upc || '',
    explicit: track?.explicit !== undefined ? Boolean(track.explicit) : Boolean(album?.explicit),
    albumId: album?.id ?? track.albumId ?? track.album?.id ?? null,
    embedTags: getEmbedTrackTags(),
    artistSeparator: getArtistSeparator(),
    artistNames: collectArtistNames(track),
    albumArtistNames: collectArtistNames(album),
    embedCoverUrl,
    embedCoverMaxDimension: embedCoverUrl ? embedMaxDimension : null,
    saveCoverUrl,
    saveCoverMaxDimension: saveCoverUrl ? saveMaxDimension : null,
    saveCoverPath,
    targetFilePath,
  };
}

// Whether a folder or track template states the measured pair in `%quality%`.
function templateStatesQuality(template) {
  return /%(quality)%|\{(quality)\}/i.test(String(template || ''));
}

// Returns an already-known measured quality pair without making a network request; unknown releases are probed in main when their turn starts.
async function resolveReleaseFolderPair({ album = null, albumId = '', tracks = [] } = {}) {
  if (!templateStatesQuality(getFolderTemplate()) && !templateStatesQuality(getTrackTemplate())) {
    return null;
  }
  const measured = resolveMeasuredReleaseQuality(albumId, album);
  if (hasMeasuredPair(measured)) {
    return { ...asMeasuredPair(measured), mixed: Boolean(measured.mixed) };
  }
  const first = (Array.isArray(tracks) ? tracks : []).find(
    (track) => track && typeof track === 'object',
  );
  if (!first) return null;
  const known = resolveKnownTrackQuality(first);
  if (hasMeasuredPair(known)) return asMeasuredPair(known);
  return null;
}

// The release folder a job writes.
function resolveReleaseFolderPath({
  baseDir = '',
  album = null,
  firstTrack = null,
  folderOptions = {},
  folderTemplate = getFolderTemplate(),
  qualityLabel = '',
} = {}) {
  const relativeFolder = resolveFolderTemplate(
    folderTemplate,
    album || {},
    firstTrack,
    0,
    qualityLabel ? { ...folderOptions, quality: qualityLabel } : { ...folderOptions },
  );
  return resolveAlbumFolderPath(baseDir, relativeFolder);
}

// The folders a download of the release may sit.
function resolveFinishedFolderCandidates({
  album = null,
  albumId = '',
  baseDir = '',
  folderOptions = {},
  qualityLabel = '',
  expectedFolder = '',
} = {}) {
  const tracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const firstTrack = tracks.find((track) => track && typeof track === 'object') || null;
  const measured = resolveMeasuredReleaseQuality(albumId, album);
  const verdictLabel = measured ? resolveFolderQualityValue(measured) : '';

  const candidates = [];
  const addFolder = (folder) => {
    const clean = String(folder || '').trim();
    if (!clean) return;
    if (candidates.some((existing) => existing.toLowerCase() === clean.toLowerCase())) return;
    candidates.push(clean);
  };
  const add = (qualityLabelForFolder) => {
    addFolder(
      resolveReleaseFolderPath({
        baseDir,
        album,
        firstTrack,
        folderOptions,
        qualityLabel: qualityLabelForFolder,
      }),
    );
  };

  addFolder(expectedFolder);
  if (qualityLabel) add(qualityLabel);
  if (verdictLabel) add(verdictLabel);
  add('');
  return candidates;
}

// Stands in for `%quality%` while the folder name is resolved.
const QUALITY_SLOT_MARKER = '@@quality-slot@@';
const PROBE_QUALITY_MARKER = '__NOXGET_QUALITY__';

// The folder name a finished release carries when the app no longer knows the pair its files measured.
function resolveFinishedFolderPattern({ album = null, baseDir = '', folderOptions = {} } = {}) {
  const template = getFolderTemplate();
  if (!/%quality%/i.test(template)) return null;

  const tracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const firstTrack = tracks.find((track) => track && typeof track === 'object') || null;
  const relativeFolder = resolveFolderTemplate(template, album || {}, firstTrack, 0, {
    ...folderOptions,
    quality: QUALITY_SLOT_MARKER,
  });
  const segments = String(relativeFolder || '').split(/[\\/]+/).filter(Boolean);
  const marker = QUALITY_SLOT_MARKER.toLowerCase();
  const index = segments.findIndex((segment) => segment.toLowerCase().includes(marker));
  if (index < 0 || index !== segments.length - 1) return null;

  const segment = segments[index];
  const lower = segment.toLowerCase();
  const prefix = segment.slice(0, lower.indexOf(marker));
  const suffix = segment.slice(lower.lastIndexOf(marker) + QUALITY_SLOT_MARKER.length);
  const sep = getPathSep(baseDir);
  const parentRelative = segments.slice(0, index).join(sep);
  const parent = parentRelative
    ? resolveAlbumFolderPath(baseDir, parentRelative)
    : String(baseDir || '').replace(/[\\/]+$/, '');
  if (!parent) return null;
  return { parent, prefix, suffix };
}

// The files the history lists for the release.
function finishedTrackFilesOf(albumIdInput) {
  const albumId = String(albumIdInput ?? '').trim();
  if (!albumId) return [];
  const release = completedReleases.find((entry) => String(entry.albumId || entry.id) === albumId);
  const rows = Array.isArray(release?.downloadedTracks) ? release.downloadedTracks : [];
  return rows
    .map((row) => ({
      trackId: String(row?.id ?? '').trim(),
      path: String(row?.filePath ?? '').trim(),
    }))
    .filter((row) => row.trackId && row.path);
}

// The paths every track of the release takes in a folder.
function buildExpectedTrackFiles({
  album = null,
  folder = '',
  qualityLabel = '',
  trackTemplate = getTrackTemplate(),
} = {}) {
  if (!folder) return [];
  const tracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const files = [];
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    const trackId = String(track?.id ?? '').trim();
    if (!trackId) continue;
    const trackQualityLabel = resolveTrackQualityLabel(trackId) || qualityLabel;
    const discSubfolder = resolveDiscSubfolder(album || {}, track, tracks);
    files.push({
      trackId,
      path: buildTrackFilePath({
        folder,
        album,
        track,
        trackIndex: index,
        discSubfolder,
        trackTemplate,
        qualityLabel: trackQualityLabel,
      }),
    });
  }
  return files;
}

// The path a track file takes in the release folder.
function buildTrackFilePath({
  folder = '',
  album = null,
  track = null,
  trackIndex = 0,
  discSubfolder = '',
  trackTemplate = getTrackTemplate(),
  qualityLabel = '',
} = {}) {
  const resolvedBase = resolveTrackTemplate(
    trackTemplate,
    album || {},
    track,
    Math.max(0, Number(trackIndex) || 0),
    qualityLabel ? { quality: qualityLabel } : {},
  );
  const sep = getPathSep(folder);
  const fileName = /\.flac$/i.test(resolvedBase) ? resolvedBase : `${resolvedBase}.flac`;
  const trackDir = discSubfolder ? `${folder}${sep}${discSubfolder}` : folder;
  return `${trackDir}${sep}${fileName}`;
}

// Asks main what of the release is already on disk.
async function findExistingReleaseDownload({
  album = null,
  albumId = '',
  baseDir = '',
  folderOptions = {},
  qualityLabel = '',
  expectedFolder = '',
  finishedFiles = null,
  folders = null,
} = {}) {
  const empty = {
    folder: null,
    audioFiles: 0,
    finishedTrackIds: new Set(),
  };
  if (typeof window === 'undefined' || typeof window.tidal?.findDownloadedRelease !== 'function') {
    return empty;
  }
  const tracks = Array.isArray(album?.tracks) ? album.tracks : [];
  try {
    const exactFolders = Array.isArray(folders) ? folders.filter(Boolean) : null;
    const pattern = exactFolders ? null : resolveFinishedFolderPattern({ album, baseDir, folderOptions });
    const result = await window.tidal.findDownloadedRelease({
      folders: exactFolders || resolveFinishedFolderCandidates({
        album,
        albumId,
        baseDir,
        folderOptions,
        qualityLabel,
        expectedFolder,
      }),
      patterns: pattern ? [pattern] : [],
      finishedFiles: Array.isArray(finishedFiles) ? finishedFiles : finishedTrackFilesOf(albumId),
    });
    const albumTrackIds = new Set(tracks.map((track) => String(track?.id ?? '')).filter(Boolean));
    return {
      folder: typeof result?.folder === 'string' && result.folder ? result.folder : null,
      audioFiles: Number(result?.audioFiles) > 0 ? Number(result.audioFiles) : 0,
      finishedTrackIds: new Set(
        (Array.isArray(result?.finished) ? result.finished : [])
          .map((trackId) => String(trackId))
          .filter((trackId) => albumTrackIds.has(trackId)),
      ),
    };
  } catch {
    return empty;
  }
}

// Files the tracks a cancelled release download landed under their template names into the release.
function recordFinishedReleaseTracks({
  album = null,
  albumId = '',
  tracks = [],
  verifiedPaths = null,
} = {}) {
  const albumIdStr = String(albumId ?? album?.id ?? '').trim();
  if (!albumIdStr || !Array.isArray(tracks) || tracks.length === 0) return;

  const totalTracks = Array.isArray(album?.tracks) && album.tracks.length > 0
    ? album.tracks.length
    : (Number(album?.numberOfTracks) || tracks.length);
  const release = completedReleases.find((entry) => String(entry.albumId || entry.id) === albumIdStr);

  for (const track of tracks) {
    const trackId = String(track?.id ?? '').trim();
    if (!trackId) continue;
    const row = (Array.isArray(release?.downloadedTracks) ? release.downloadedTracks : [])
      .find((entry) => String(entry?.id) === trackId);
    const quality = resolveKnownTrackQuality(track);
    if (quality) {
      recordDownloadedTrackQuality({
        albumId: albumIdStr,
        trackId,
        quality,
        totalTracks,
      });
    }
    const verifiedPath = verifiedPaths instanceof Map ? verifiedPaths.get(trackId) : '';
    recordDownloadedTrack({
      album,
      track,
      filePath: String(row?.filePath || verifiedPath || ''),
    });
  }
}

// Builds the files of a job.
function buildJobItems(
  album,
  baseDir,
  tracks = [],
  useTrackNumberIndex = false,
  {
    folder = '',
    qualityLabel = '',
    trackTemplate = getTrackTemplate(),
    folderTemplatePath = '',
    qualityTemplateMarker = '',
  } = {},
) {
  const list = Array.isArray(tracks) ? tracks : [];
  const releaseFolder = folder || resolveReleaseFolderPath({
    baseDir,
    album,
    firstTrack: list.find((track) => track && typeof track === 'object') || null,
    qualityLabel,
  });

  return list.map((track, index) => {
    const trackIndex = useTrackNumberIndex
      ? (Number(track.trackNumber) || index + 1) - 1
      : index;
    const discSubfolder = resolveDiscSubfolder(album || {}, track, list);
    const trackId = String(track.id);
    const knownTrackQuality = resolveTrackQualityLabel(trackId);
    const trackQualityLabel = knownTrackQuality || qualityLabel;
    const targetFilePath = buildTrackFilePath({
      folder: releaseFolder,
      album,
      track,
      trackIndex,
      discSubfolder,
      trackTemplate,
      qualityLabel: trackQualityLabel,
    });
    const payload = buildTrackDownloadPayload(track, album, targetFilePath, { coverDir: releaseFolder });

    let targetFilePathTemplate = null;
    let saveCoverPathTemplate = null;
    if (qualityTemplateMarker) {
      targetFilePathTemplate = buildTrackFilePath({
        folder: folderTemplatePath || releaseFolder,
        album,
        track,
        trackIndex,
        discSubfolder,
        trackTemplate,
        qualityLabel: knownTrackQuality || qualityTemplateMarker,
      });
      if (payload.saveCoverPath && folderTemplatePath) {
        const sep = getPathSep(folderTemplatePath);
        const fileName = payload.saveCoverPath.slice(
          Math.max(payload.saveCoverPath.lastIndexOf('\\'), payload.saveCoverPath.lastIndexOf('/')) + 1,
        );
        saveCoverPathTemplate = `${folderTemplatePath}${sep}${fileName}`;
      }
    }

    return {
      trackId,
      track,
      trackIndex,
      albumDir: releaseFolder,
      discSubfolder,
      targetFilePath,
      targetFilePathTemplate,
      saveCoverPathTemplate,
      qualityLabel: trackQualityLabel,
      payload,
    };
  });
}

// Remembers what a queued job was built from until it ends.
function registerJobPlan(
  job,
  {
    baseDir = '',
    folderOptions = {},
    items = [],
    resumedFinished = [],
    landedFolder = '',
    qualityLabel = '',
    reusedExistingFolder = false,
  } = {},
) {
  if (!job?.id) return;
  const toPlanItem = (item) => ({
    trackId: String(item.trackId),
    trackIndex: Math.max(0, Number(item.trackIndex) || 0),
    discSubfolder: item.discSubfolder || '',
    targetFilePath: String(item.targetFilePath || ''),
    qualityLabel: String(item.qualityLabel || ''),
  });
  jobPlans.set(String(job.id), {
    instanceId: job.instanceId ? String(job.instanceId) : null,
    albumId: job.albumId ? String(job.albumId) : null,
    baseDir: String(baseDir || ''),
    folderTemplate: getFolderTemplate(),
    trackTemplate: getTrackTemplate(),
    folderOptions: { ...(folderOptions || {}) },
    albumDir: items[0]?.albumDir || '',
    qualityLabel: String(qualityLabel || ''),
    items: items.map(toPlanItem),
    resumedFinished: (Array.isArray(resumedFinished) ? resumedFinished : []).map(String),
    landedFolder: String(landedFolder || ''),
    reusedExistingFolder: Boolean(reusedExistingFolder),
    finalizing: null,
  });
}

// A single-track job can merge into a release job that is already running in main.
function mergeJobPlan(sourceId, targetId, mergeResult = null) {
  const sourceKey = String(sourceId ?? '');
  const targetKey = String(targetId ?? '');
  if (!sourceKey || !targetKey || sourceKey === targetKey) return;
  const source = jobPlans.get(sourceKey);
  if (!source) return;
  jobPlans.delete(sourceKey);
  const target = jobPlans.get(targetKey);
  if (!target) {
    jobPlans.set(targetKey, source);
    return;
  }
  const mergedItemsById = new Map(
    (Array.isArray(mergeResult?.mergedItems) ? mergeResult.mergedItems : []).map((entry) => [
      String(entry?.trackId),
      entry,
    ]),
  );
  const resolvedQualityLabel = String(mergeResult?.resolvedQualityLabel || '').trim();
  const normalizePrefix = (value) => String(value || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase();
  const normalizedAlbumDir = normalizePrefix(target.albumDir);
  const folderPrefix = normalizedAlbumDir ? `${normalizedAlbumDir}/` : '';
  const inReleaseFolder = (filePath) =>
    Boolean(folderPrefix) && String(filePath || '').replace(/[\\/]+/g, '/').toLowerCase().startsWith(folderPrefix);

  const existingIds = new Set(target.items.map((item) => String(item.trackId)));
  for (const item of source.items) {
    const id = String(item.trackId);
    const mergedEntry = mergedItemsById.get(id);
    if (mergedEntry?.targetFilePath) {
      item.targetFilePath = String(mergedEntry.targetFilePath);
    }
    if (!item.qualityLabel && resolvedQualityLabel) {
      item.qualityLabel = resolvedQualityLabel;
    }
    if (!inReleaseFolder(item.targetFilePath) || existingIds.has(id)) continue;
    existingIds.add(id);
    target.items.push(item);
  }
  if (Array.isArray(source.resumedFinished) && source.resumedFinished.length > 0) {
    const mergedResumed = new Set([
      ...(Array.isArray(target.resumedFinished) ? target.resumedFinished : []).map(String),
      ...source.resumedFinished.map(String),
    ]);
    target.resumedFinished = [...mergedResumed];
  }
}

function allocatePlanKey(jobId) {
  const key = String(jobId ?? '');
  return jobPlans.has(key) ? `${key}::pending_${++provisionalPlanSeq}` : key;
}

function forgetJobPlan(jobId, instanceId = null) {
  const key = String(jobId ?? '');
  if (!key) return;
  if (instanceId !== null && instanceId !== undefined) {
    const plan = jobPlans.get(key);
    if (plan && plan.instanceId && String(plan.instanceId) !== String(instanceId)) {
      return;
    }
  }
  jobPlans.delete(key);
}


// What a job that ran to its end still has to do.
function buildFinalizeRequest(job, plan) {
  if (!plan?.albumDir) return null;
  const album = job.album || job.track?.album || null;
  const albumId = String(job.albumId || album?.id || plan.albumId || '').trim();
  const snapshotItems = Array.isArray(job.items) ? job.items : [];
  const itemsById = new Map(snapshotItems.map((item) => [String(item?.trackId), item]));

  // Only the files of the tracks that completed in this job took a name: a track that failed left nothing behind.
  const completedSource = job.progress?.completedTrackIds;
  const completedIds = completedSource instanceof Set
    ? completedSource
    : new Set((Array.isArray(completedSource) ? completedSource : []).map(String));
  const landedEntries = [
    ...plan.items.filter((entry) => completedIds.has(String(entry.trackId))),
    ...(Array.isArray(plan.resumedFinished) ? plan.resumedFinished : []).map((trackId) => ({ trackId })),
  ];
  const reusedExistingFolder = plan.reusedExistingFolder === true;
  const verdictLabel = resolveFinishedFolderQualityLabel({
    job,
    albumId,
    album,
    entries: landedEntries,
    interrupted: plan.interrupted === true,
    reusedExistingFolder,
  });
  const albumTracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const firstEntry = plan.items[0] || null;
  const firstItem = firstEntry ? itemsById.get(String(firstEntry.trackId)) : null;
  const firstTrack = firstItem?.track
    || albumTracks.find((track) => track && typeof track === 'object')
    || job.track
    || null;
  const toFolder =
    job?.type === 'track' && reusedExistingFolder && !verdictLabel
      ? plan.albumDir
      : resolveReleaseFolderPath({
          baseDir: plan.baseDir,
          album,
          firstTrack,
          folderOptions: plan.folderOptions,
          folderTemplate: plan.folderTemplate,
          qualityLabel: verdictLabel,
        });
  if (!toFolder) return null;

  const files = [];
  for (const entry of plan.items) {
    if (!completedIds.has(String(entry.trackId))) continue;
    const from = String(entry.targetFilePath || '');
    if (!from) continue;
    const measuredLabel = resolveTrackQualityLabel(entry.trackId);
    if (!measuredLabel || measuredLabel === String(entry.qualityLabel || '')) continue;
    const item = itemsById.get(String(entry.trackId));
    const track = item?.track
      || albumTracks.find((candidate) => String(candidate?.id) === String(entry.trackId))
      || null;
    const to = buildTrackFilePath({
      folder: plan.albumDir,
      album,
      track,
      trackIndex: entry.trackIndex,
      discSubfolder: entry.discSubfolder,
      trackTemplate: plan.trackTemplate,
      qualityLabel: measuredLabel,
    });
    if (to.toLowerCase() === from.toLowerCase()) continue;
    files.push({ from, to });
  }

  return { folder: { from: plan.albumDir, to: toFolder }, files };
}

// Where a recorded track path points after the finalize.
function remapFinalizedPath(filePath, result) {
  const current = String(filePath || '');
  if (!current) return current;
  const normalize = (value) => String(value || '').replace(/\//g, '\\').toLowerCase();
  const currentKey = normalize(current);

  const renamed = Array.isArray(result?.renamed) ? result.renamed : [];
  const direct = renamed.find((entry) => normalize(entry?.from) === currentKey);
  if (direct?.to) return String(direct.to);

  const fromFolder = String(result?.folder?.from || '').replace(/[\\/]+$/, '');
  const toFolder = String(result?.folder?.to || '').replace(/[\\/]+$/, '');
  if (fromFolder && toFolder && normalize(fromFolder) !== normalize(toFolder)) {
    const prefix = `${normalize(fromFolder)}\\`;
    if (currentKey.startsWith(prefix)) {
      return `${toFolder}${current.slice(fromFolder.length)}`;
    }
  }
  return current;
}

// Points the history entry of the release at the files and folder the finished download moved.
function applyFinalizeToHistory(albumIdInput, results) {
  const albumId = String(albumIdInput ?? '').trim();
  const list = (Array.isArray(results) ? results : [results]).filter(Boolean);
  if (list.length === 0) return false;
  // A single track downloaded without any release metadata is filed under its
  // own `single_<id>` entry: the moved paths find it in the whole history.
  const releases = albumId
    ? completedReleases.filter((rel) => String(rel.albumId || rel.id) === albumId)
    : completedReleases;
  if (releases.length === 0) return false;

  let changed = false;
  for (const release of releases) {
    for (const track of Array.isArray(release.downloadedTracks) ? release.downloadedTracks : []) {
      const current = String(track?.filePath || '');
      let next = current;
      for (const result of list) {
        next = remapFinalizedPath(next, result);
      }
      if (next && next !== current) {
        track.filePath = next;
        changed = true;
      }
    }
  }
  if (!changed) return false;
  persistCompletedReleases();
  notifyChange({ type: 'download_finalized', albumId: albumId || null });
  return true;
}

// Gives the folder of a job that ran to its end its final name.
async function finalizeJobFolder(job, { interrupted = false } = {}) {
  const key = String(job?.id ?? '');
  const instanceKey = job?.instanceId ? String(job.instanceId) : '';
  let fromCancelledStore = false;
  let plan = instanceKey ? cancelledPlansByInstance.get(instanceKey) : null;
  if (plan) {
    fromCancelledStore = true;
  } else {
    plan = jobPlans.get(key);
    if (plan && plan.instanceId && instanceKey && String(plan.instanceId) !== instanceKey) {
      return null;
    }
  }
  if (!plan) return null;
  if (interrupted) plan.interrupted = true;
  if (plan.finalizing) return plan.finalizing;

  plan.finalizing = (async () => {
    try {
      const request = buildFinalizeRequest(job, plan);
      if (!request || typeof window === 'undefined') return false;
      const results = [];

      // A track whose own stream reported another pair than the one its name was
      // built with takes the pair it reported: the file moves inside its folder.
      for (const file of request.files) {
        if (typeof window.tidal?.renameDownloadedFile !== 'function') break;
        try {
          const renamed = await window.tidal.renameDownloadedFile(file);
          if (renamed?.success === false) continue;
          results.push({ folder: null, renamed: Array.isArray(renamed?.renamed) ? renamed.renamed : [] });
        } catch {
          // A file that could not follow its stream stays under the name it has.
        }
      }

      const finalize = typeof window.tidal?.finalizeDownloadFolder === 'function'
        ? window.tidal.finalizeDownloadFolder.bind(window.tidal)
        : null;
      const toFolder = request.folder.to;
      const sameFolder = (a, b) => String(a || '').replace(/[\\/]+$/, '').toLowerCase()
        === String(b || '').replace(/[\\/]+$/, '').toLowerCase();

      if (finalize) {
        // The folder an earlier download of the release landed joins the release
        // folder first: the files this job fetched are newer and win a collision.
        const landedFolder = String(plan.landedFolder || '').trim();
        if (landedFolder && !sameFolder(landedFolder, toFolder)) {
          try {
            const landed = await finalize({ folder: { from: landedFolder, to: toFolder } });
            if (landed && landed.success !== false) {
              plan.landedFolder = toFolder;
              results.push({ folder: { from: landedFolder, to: toFolder }, renamed: [] });
            }
          } catch {
            // The files this job fetched still take the release folder.
          }
        }
        // The release folder takes the name the files stated.
        if (!sameFolder(request.folder.from, toFolder)) {
          const moved = await finalize({ folder: request.folder });
          if (moved && moved.success !== false) {
            results.push({ folder: request.folder, renamed: [] });
          }
        }
      }

      if (results.length === 0) return false;
      applyFinalizeToHistory(plan.albumId, results);
      return {
        success: true,
        folder: { from: request.folder.from, to: toFolder },
        renamed: results.flatMap((result) => result.renamed || []),
      };
    } catch (err) {
      showToast(
        `Could not rename the downloaded files: ${extractIpcErrorMessage(err, 'rename failed')}`,
        4500,
        { isError: true },
      );
      return false;
    } finally {
      if (fromCancelledStore) {
        cancelledPlansByInstance.delete(instanceKey);
      } else {
        const current = jobPlans.get(key);
        if (current === plan) jobPlans.delete(key);
      }
    }
  })();

  return plan.finalizing;
}

export function subscribe(listener) {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

function isAlbumActiveOrQueued(albumId) {
  const idStr = String(albumId);
  if (
    activeJob &&
    activeJob.type === 'album' &&
    String(activeJob.albumId) === idStr
  ) {
    return true;
  }
  return queue.some((j) => j.type === 'album' && String(j.albumId) === idStr);
}

function isTrackActiveOrQueued(trackId) {
  const idStr = String(trackId);
  if (activeJob && jobHasTrack(activeJob, idStr)) {
    return true;
  }
  return queue.some((j) => jobHasTrack(j, idStr));
}

export function isAlbumCompleted(albumId) {
  const idStr = String(albumId);
  const rel = completedReleases.find((r) => String(r.albumId) === idStr);
  if (!rel) return false;
  if (Array.isArray(rel.failedTracks) && rel.failedTracks.length > 0) return false;
  return rel.totalTracks > 0 && rel.downloadedTracks.length >= rel.totalTracks;
}

export function isAlbumPartiallyDownloaded(albumId) {
  const idStr = String(albumId);
  if (isAlbumActiveOrQueued(idStr)) return false;
  const rel = completedReleases.find((r) => String(r.albumId) === idStr);
  if (!rel) return false;
  const downloadedCount = Array.isArray(rel.downloadedTracks) ? rel.downloadedTracks.length : 0;
  const failedCount = Array.isArray(rel.failedTracks) ? rel.failedTracks.length : 0;
  const expectedTotal = Math.max(Number(rel.totalTracks) || 0, downloadedCount + failedCount);
  return downloadedCount > 0 && downloadedCount < expectedTotal;
}

// A history entry counts as successfully completed only when every track landed on disk.
export function isHistoryReleaseCompleted(release) {
  if (!release || typeof release !== 'object') return false;
  const downloadedTracks = Array.isArray(release.downloadedTracks) ? release.downloadedTracks : [];
  const failedTracks = Array.isArray(release.failedTracks) ? release.failedTracks : [];
  if (failedTracks.length > 0) return false;
  const totalTracks = Math.max(
    Number(release.totalTracks) || 0,
    downloadedTracks.length + failedTracks.length,
  );
  return totalTracks > 0 && downloadedTracks.length >= totalTracks;
}

// Clear history removes every entry that finished without failed tracks, including partial downloads left by a cancelled job.
export function isHistoryReleaseClearable(release) {
  if (!release || typeof release !== 'object') return false;
  const failedTracks = Array.isArray(release.failedTracks) ? release.failedTracks : [];
  return failedTracks.length === 0;
}

// Splits history entries into releases without errors and releases with failed tracks.
export function partitionHistoryReleases(releases) {
  const list = Array.isArray(releases) ? releases : completedReleases;
  const completed = [];
  const incomplete = [];
  for (const release of list) {
    if (!release) continue;
    if (isHistoryReleaseClearable(release)) {
      completed.push(release);
    } else {
      incomplete.push(release);
    }
  }
  return { completed, incomplete };
}

export function isTrackCompleted(trackId, albumId = null) {
  const tIdStr = String(trackId);
  const aIdStr = albumId ? String(albumId) : null;

  for (const rel of completedReleases) {
    if (aIdStr && String(rel.albumId) !== aIdStr) {
      continue;
    }
    if (rel.downloadedTracks.some((t) => String(t.id) === tIdStr)) {
      return true;
    }
  }
  return false;
}

// Returns `true` while a release is still being prepared for the queue.
export function isAlbumDownloadPending(albumId) {
  const idStr = String(albumId ?? '').trim();
  if (!idStr) return false;
  return pendingEnqueues.has(buildDownloadJobId({ type: 'album', albumId: idStr }));
}

export function getAlbumStatus(albumId) {
  const idStr = String(albumId);
  if (
    activeJob &&
    activeJob.type === 'album' &&
    String(activeJob.albumId) === idStr
  ) {
    return {
      jobId: activeJob.id,
      status: activeJob.status || 'downloading',
      percent: normalizeDownloadPercent(activeJob.progress.percent),
      currentTrackIndex: activeJob.progress.currentTrackIndex || 0,
      totalTracks: activeJob.totalTracks || 1,
      currentTrackPercent: normalizeDownloadPercent(activeJob.progress.currentTrackPercent),
      currentTrackState: activeJob.progress.currentTrackState || '',
      completedTrackIds: activeJob.progress.completedTrackIds,
    };
  }

  const queueIdx = queue.findIndex(
    (j) => j.type === 'album' && String(j.albumId) === idStr,
  );
  if (queueIdx !== -1) {
    return {
      jobId: queue[queueIdx].id,
      status: 'queued',
      position: queueIdx + 1,
      totalTracks: queue[queueIdx].totalTracks || 1,
    };
  }

  if (isAlbumCompleted(idStr)) {
    return { status: 'completed' };
  }

  if (isAlbumPartiallyDownloaded(idStr)) {
    const rel = completedReleases.find((r) => String(r.albumId) === idStr);
    return {
      status: 'partial',
      downloadedCount: rel ? rel.downloadedTracks.length : 0,
      totalTracks: rel ? rel.totalTracks : 1,
    };
  }

  return { status: 'idle' };
}

export function getTrackStatus(trackId, albumId = null) {
  const tIdStr = String(trackId);
  const aIdStr = albumId ? String(albumId) : null;

  if (activeJob) {
    const inActiveItems = jobHasTrack(activeJob, tIdStr);
    const hasExplicitItems = Array.isArray(activeJob.items) && activeJob.items.length > 0;
    const inActiveAlbumFallback =
      !hasExplicitItems &&
      activeJob.type === 'album' &&
      (!aIdStr || String(activeJob.albumId) === aIdStr) &&
      Array.isArray(activeJob.album?.tracks) &&
      activeJob.album.tracks.some((t) => String(t.id) === tIdStr);
    const isResumedInActive =
      activeJob.type === 'album' &&
      (!aIdStr || String(activeJob.albumId) === aIdStr) &&
      isResumedJobTrack(activeJob, tIdStr);

    if (isResumedInActive) {
      return { status: 'completed' };
    }

    if (inActiveItems || inActiveAlbumFallback) {
      const onDiskAlready =
        !inActiveItems && (isResumedJobTrack(activeJob, tIdStr) || isTrackCompleted(tIdStr, aIdStr));
      if (activeJob.progress.completedTrackIds.has(tIdStr) || onDiskAlready) {
        return { status: 'completed' };
      }
      const currentTrackId = String(activeJob.progress.currentTrackId ?? '');
      const isOnlyItem =
        Array.isArray(activeJob.items) &&
        activeJob.items.length === 1 &&
        String(activeJob.items[0]?.trackId ?? '') === tIdStr;
      if (currentTrackId === tIdStr || (!currentTrackId && isOnlyItem)) {
        return {
          jobId: activeJob.id,
          status: activeJob.status || 'downloading',
          percent: normalizeDownloadPercent(activeJob.progress.currentTrackPercent),
          currentTrackPercent: normalizeDownloadPercent(activeJob.progress.currentTrackPercent),
          currentTrackState: activeJob.progress.currentTrackState || '',
        };
      }
      const isFailed =
        Array.isArray(activeJob.failedTracks) &&
        activeJob.failedTracks.some((f) => String(f?.trackId) === tIdStr);
      // A track running next to the focused one reports its own percentage.
      const parallelActive = Array.isArray(activeJob.progress.activeTrackIds) &&
        activeJob.progress.activeTrackIds.some((id) => String(id) === tIdStr);
      if (!isFailed && parallelActive) {
        const trackPercent = normalizeDownloadPercent(
          activeJob.progress.trackPercents?.[tIdStr],
        );
        return {
          jobId: activeJob.id,
          trackId: tIdStr,
          status: activeJob.status || 'downloading',
          percent: trackPercent,
          currentTrackPercent: trackPercent,
          currentTrackState: trackPercent > 0 ? 'downloading' : 'preparing',
        };
      }
      if (!isFailed) {
        return {
          jobId: activeJob.id,
          trackId: tIdStr,
          status: 'queued',
        };
      }
    }
  }

  const queueIdx = queue.findIndex((j) => jobHasTrack(j, tIdStr));
  if (queueIdx !== -1) {
    return {
      jobId: queue[queueIdx].id,
      trackId: tIdStr,
      status: 'queued',
      position: queueIdx + 1,
    };
  }

  if (aIdStr) {
    const albumQueueIdx = queue.findIndex((j) => {
      if (j.type !== 'album' || String(j.albumId) !== aIdStr) return false;
      if (Array.isArray(j.items) && j.items.length > 0) {
        return jobHasTrack(j, tIdStr);
      }
      return true;
    });
    if (albumQueueIdx !== -1) {
      const queuedJob = queue[albumQueueIdx];
      if (isResumedJobTrack(queuedJob, tIdStr) || isTrackCompleted(tIdStr, aIdStr)) {
        return { status: 'completed' };
      }
      return {
        jobId: queuedJob.id,
        status: 'queued',
        position: albumQueueIdx + 1,
      };
    }
  }

  if (isTrackCompleted(tIdStr, aIdStr)) {
    return { status: 'completed' };
  }

  return { status: 'idle' };
}

export async function enqueueAlbum(album, folderPath = null, options = {}) {
  if (!album || !album.id) {
    showToast('Invalid album');
    return false;
  }

  const albumIdStr = String(album.id);
  const jobId = buildDownloadJobId({ type: 'album', albumId: albumIdStr });
  const pendingKey = jobId;
  if (isAlbumActiveOrQueued(albumIdStr) || pendingEnqueues.has(pendingKey)) {
    showToast('Release is already downloading or in queue');
    return false;
  }

  const token = beginPendingEnqueue(pendingKey);
  try {
    let fullAlbum = album;
    if (!Array.isArray(fullAlbum.tracks) || fullAlbum.tracks.length === 0) {
      // A release opened from a search result carries only its header, so the
      // track list is resolved through the catalog before the job is built.
      if (window.tidal?.getAlbum) {
        try {
          const fetched = await window.tidal.getAlbum(album.id);
          if (token.cancelled) return false;
          if (fetched && Array.isArray(fetched.tracks) && fetched.tracks.length > 0) {
            fullAlbum = fetched;
          }
        } catch {
          showToast('Failed to load release tracks');
          return false;
        }
      }
    }

    if (token.cancelled) return false;

    if (!Array.isArray(fullAlbum.tracks) || fullAlbum.tracks.length === 0) {
      showToast('No tracks found for this release');
      return false;
    }

    const forcePrompt = Boolean(options.forcePrompt);
    const defaultDir = getDownloadDirectory();

    const existingPlanForAlbum = !forcePrompt && albumIdStr
      ? [...jobPlans.values()].find((plan) => plan?.albumId === albumIdStr && plan?.baseDir)
      : null;

    let albumDir = folderPath;
    if (!albumDir) {
      if (existingPlanForAlbum) {
        albumDir = existingPlanForAlbum.baseDir;
      } else if (defaultDir && !forcePrompt) {
        albumDir = defaultDir;
      } else if (window.tidal?.chooseFolder) {
        let selectedFolder = null;
        try {
          selectedFolder = await window.tidal.chooseFolder({
            title: 'Select Destination Folder for Album',
            defaultPath: defaultDir || undefined,
          });
        } catch (err) {
          // Main refuses folders it cannot write.
          showToast(extractIpcErrorMessage(err, 'Failed to select folder'), 3500, { isError: true });
          return false;
        }
        if (!selectedFolder || token.cancelled) return false;
        albumDir = selectedFolder;
      }
    }

    if (!albumDir || token.cancelled) {
      return false;
    }

    const effectiveAlbum = fullAlbum;
    const artistIdStr = effectiveAlbum.artistId || effectiveAlbum.artist?.id || null;

    const folderOptions = existingPlanForAlbum
      ? { ...(existingPlanForAlbum.folderOptions || {}) }
      : { skipArtistFolder: forcePrompt };
    const albumTracks = effectiveAlbum.tracks;
    const firstTrack = albumTracks.find((track) => track && typeof track === 'object') || null;

    // The pair the release folder is named with is measured before the job is queued.
    const folderPair = await resolveReleaseFolderPair({
      album: effectiveAlbum,
      albumId: albumIdStr,
      tracks: albumTracks,
    });
    if (token.cancelled) return false;
    const qualityLabel =
      existingPlanForAlbum?.qualityLabel ||
      (hasMeasuredPair(folderPair) ? resolveFolderQualityValue(folderPair) : '');
    const expectedFolder = resolveReleaseFolderPath({
      baseDir: albumDir,
      album: effectiveAlbum,
      firstTrack,
      folderOptions,
      qualityLabel,
    });

    let expectedTrackFiles = buildExpectedTrackFiles({
      album: effectiveAlbum,
      folder: expectedFolder,
      qualityLabel,
    });
    let existing = await findExistingReleaseDownload({
      album: effectiveAlbum,
      albumId: albumIdStr,
      baseDir: albumDir,
      folderOptions,
      qualityLabel,
      expectedFolder,
      finishedFiles: expectedTrackFiles,
    });
    if (token.cancelled) return false;

    if (
      existing.folder &&
      existing.folder.toLowerCase() !== expectedFolder.toLowerCase() &&
      existing.audioFiles < albumTracks.length &&
      existing.finishedTrackIds.size === 0
    ) {
      expectedTrackFiles = buildExpectedTrackFiles({
        album: effectiveAlbum,
        folder: existing.folder,
        qualityLabel,
      });
      const rechecked = await findExistingReleaseDownload({
        album: effectiveAlbum,
        albumId: albumIdStr,
        baseDir: albumDir,
        folderOptions,
        qualityLabel,
        expectedFolder: existing.folder,
        finishedFiles: expectedTrackFiles,
      });
      if (token.cancelled) return false;
      existing = {
        ...existing,
        finishedTrackIds: rechecked.finishedTrackIds,
      };
    }
    const verifiedPaths = new Map(
      expectedTrackFiles.map((entry) => [String(entry.trackId), String(entry.path || '')]),
    );

    const allTracksMatchedByName = existing.finishedTrackIds.size >= albumTracks.length;
    const folderIsReleaseScoped = /%(?:album|albumid|upc)%/i.test(getFolderTemplate());
    // Avoid flagging unrelated releases as already downloaded when the folder template is flat (e.g. `%albumartist%`).
    if (
      allTracksMatchedByName ||
      (folderIsReleaseScoped &&
        existing.folder &&
        existing.audioFiles >= albumTracks.length &&
        (existing.finishedTrackIds.size > 0 || existing.audioFiles === albumTracks.length))
    ) {
      showToast('Release is already downloaded');
      return false;
    }

    // The tracks that already sit in the release folder under their template names are not fetched again.
    const finishedTrackIds = new Set(existing.finishedTrackIds);
    const finishedTracks = albumTracks.filter((track) =>
      finishedTrackIds.has(String(track?.id ?? '')),
    );
    const resumedTrackIds = new Set(finishedTracks.map((track) => String(track?.id ?? '')));
    const tracksToDownload = albumTracks.filter((track) => !resumedTrackIds.has(String(track?.id ?? '')));
    const jobFolder =
      existingPlanForAlbum?.qualityLabel && existingPlanForAlbum?.albumDir
        ? existingPlanForAlbum.albumDir
        : (existing.folder || expectedFolder);

    if (resumedTrackIds.size > 0 && tracksToDownload.length === 0) {
      // Every track of the release sits under its template name already: the
      // files are verified, so the release states its verdict again.
      recordFinishedReleaseTracks({
        album: effectiveAlbum,
        albumId: albumIdStr,
        tracks: finishedTracks,
        verifiedPaths,
      });
      showToast('Release is already downloaded');
      return false;
    }

    const needsQualityProbe =
      !qualityLabel &&
      !existing.folder &&
      (templateStatesQuality(getFolderTemplate()) || templateStatesQuality(getTrackTemplate()));
    const albumDirTemplate = needsQualityProbe
      ? resolveReleaseFolderPath({
          baseDir: albumDir,
          album: effectiveAlbum,
          firstTrack,
          folderOptions,
          qualityLabel: PROBE_QUALITY_MARKER,
        })
      : '';

    let items;
    try {
      items = buildJobItems(effectiveAlbum, albumDir, tracksToDownload, resumedTrackIds.size > 0, {
        folder: jobFolder,
        qualityLabel,
        trackTemplate: getTrackTemplate(),
        folderTemplatePath: albumDirTemplate,
        qualityTemplateMarker: needsQualityProbe ? PROBE_QUALITY_MARKER : '',
      });
    } catch (err) {
      showToast(`Failed to prepare download: ${extractIpcErrorMessage(err, 'Unknown error')}`, 4000, { isError: true });
      return false;
    }

    if (items.length === 0) {
      showToast('No tracks found for this release');
      return false;
    }

    const job = {
      id: jobId,
      albumId: albumIdStr,
      artistId: artistIdStr ? String(artistIdStr) : null,
      type: 'album',
      title: effectiveAlbum.title || 'Untitled Album',
      artist: effectiveAlbum.artistName || 'Unknown Artist',
      coverUrl: effectiveAlbum.coverUrl || null,
      totalTracks: items.length,
      album: effectiveAlbum,
      items,
      needsQualityProbe,
      albumDirTemplate: albumDirTemplate || null,
      status: 'queued',
      progress: {
        percent: 0,
        currentTrackIndex: 0,
        currentTrackId: null,
        currentTrackTitle: '',
        currentTrackPercent: 0,
        completedTrackIds: [],
      },
      cancel: false,
    };

    const planKey = allocatePlanKey(job.id);
    registerJobPlan({ ...job, id: planKey }, {
      baseDir: albumDir,
      folderOptions,
      items,
      qualityLabel,
      resumedFinished: finishedTracks.map((track) => String(track?.id ?? '')),
    });
    const result = await enqueuePreparedJob(job, 'Album', token);
    if (result) {
      if (finishedTracks.length > 0) {
        // The tracks the retry skips are on disk already: they name the folder
        // the job ends in and their rows read as downloaded from the click.
        recordFinishedReleaseTracks({
          album: effectiveAlbum,
          albumId: albumIdStr,
          tracks: finishedTracks,
          verifiedPaths,
        });
        notifyChange({ type: 'tracks_recorded', albumId: albumIdStr });
      }
      const targetId = String(result.id || job.id);
      if (targetId !== planKey) {
        mergeJobPlan(planKey, targetId, result);
      }
      const plan = jobPlans.get(targetId);
      if (plan && !plan.instanceId && result.instanceId) {
        plan.instanceId = String(result.instanceId);
      }
    } else {
      forgetJobPlan(planKey);
    }
    return Boolean(result);
  } finally {
    releasePendingEnqueue(pendingKey, token);
  }
}

// Sends a prepared job to the main queue.
async function enqueuePreparedJob(job, label, token = null) {
  if (token?.cancelled) {
    return null;
  }
  if (!window.tidal?.enqueueDownload) {
    showToast('Download queue is unavailable');
    return null;
  }

  try {
    const result = await window.tidal.enqueueDownload(job);
    if (!result || !result.accepted) {
      throw new Error('Download queue rejected the job');
    }
    if (token?.cancelled) {
      // The cancel click landed while the job was already on its way to main:
      // drop the accepted job instead of letting it run invisibly.
      Promise.resolve(window.tidal.cancelDownloadJob?.(result.id || job.id)).catch(() => {});
      return null;
    }
    return result;
  } catch (err) {
    const message = extractIpcErrorMessage(err, 'Unknown error');
    if (message.includes('already active or queued')) {
      showToast(`${label} is already downloading or in queue`);
    } else {
      showToast(`Failed to queue ${label.toLowerCase()}: ${message}`, 4000, { isError: true });
    }
    return null;
  }
}

export async function enqueueTrack(track, album = null, options = {}) {
  if (!track || !track.id) return false;

  const trackIdStr = String(track.id);
  const jobId = buildDownloadJobId({ type: 'track', trackId: trackIdStr });
  const pendingKey = jobId;
  if (isTrackActiveOrQueued(trackIdStr) || pendingEnqueues.has(pendingKey)) {
    showToast('Track is already downloading or in queue');
    return false;
  }

  const albumIdStr = album?.id
    ? String(album.id)
    : (track.albumId ? String(track.albumId) : (track.album?.id ? String(track.album.id) : null));

  const token = beginPendingEnqueue(pendingKey);
  try {
    let effectiveAlbum = album;
    let effectiveTrack = track;

    if (
      albumIdStr &&
      (!effectiveAlbum || !effectiveAlbum.releaseDate || !Array.isArray(effectiveAlbum.tracks))
    ) {
      if (window.tidal?.getAlbum) {
        try {
          const fetched = await window.tidal.getAlbum(albumIdStr);
          if (token.cancelled) return false;
          if (fetched) {
            effectiveAlbum = fetched;
            if (Array.isArray(fetched.tracks)) {
              const matched = fetched.tracks.find((t) => String(t.id) === trackIdStr);
              if (matched) {
                effectiveTrack = { ...track, ...matched };
              }
            }
          }
        } catch {
          // Fallback to partial album/track metadata if fetch fails
        }
      }
    }

    if (token.cancelled) return false;

    const forcePrompt = Boolean(options.forcePrompt);
    const defaultDir = getDownloadDirectory();

    const existingPlanForAlbum = !forcePrompt && albumIdStr
      ? [...jobPlans.values()].find((plan) => plan?.albumId === albumIdStr && plan?.baseDir)
      : null;

    let baseDir = null;
    if (existingPlanForAlbum) {
      baseDir = existingPlanForAlbum.baseDir;
    } else if (defaultDir && !forcePrompt) {
      baseDir = defaultDir;
    } else if (window.tidal?.chooseFolder) {
      let selectedFolder = null;
      try {
        selectedFolder = await window.tidal.chooseFolder({
          title: 'Select Destination Folder for Track',
          defaultPath: defaultDir || undefined,
        });
      } catch (err) {
        showToast(extractIpcErrorMessage(err, 'Failed to select folder'), 3500, { isError: true });
        return false;
      }
      if (!selectedFolder || token.cancelled) return false;
      baseDir = selectedFolder;
    }

    if (!baseDir || token.cancelled) {
      return false;
    }

    const effectiveTrackTitle = getTrackTitle(effectiveTrack);
    effectiveTrack = {
      ...effectiveTrack,
      title: effectiveTrackTitle,
      rawTitle: effectiveTrack.rawTitle ?? effectiveTrackTitle,
    };

    const jobAlbum = effectiveAlbum || { tracks: [effectiveTrack] };

    const folderOptions = existingPlanForAlbum
      ? { ...(existingPlanForAlbum.folderOptions || {}) }
      : { skipArtistFolder: forcePrompt };

    // Same as a release job: the pair the folder is named with comes from the measurement the release.
    const folderPair = await resolveReleaseFolderPair({
      album: jobAlbum,
      albumId: albumIdStr,
      tracks: [effectiveTrack],
    });
    if (token.cancelled) return false;
    const qualityLabel =
      existingPlanForAlbum?.qualityLabel ||
      (hasMeasuredPair(folderPair) ? resolveFolderQualityValue(folderPair) : '');
    const expectedFolder = resolveReleaseFolderPath({
      baseDir,
      album: jobAlbum,
      firstTrack: effectiveTrack,
      folderOptions,
      qualityLabel,
    });
    const existing = albumIdStr
      ? await findExistingReleaseDownload({
          album: jobAlbum,
          albumId: albumIdStr,
          baseDir,
          folderOptions,
          qualityLabel,
          expectedFolder,
        })
      : null;
    if (token.cancelled) return false;
    const jobFolder =
      existingPlanForAlbum?.qualityLabel && existingPlanForAlbum?.albumDir
        ? existingPlanForAlbum.albumDir
        : (existing?.folder || expectedFolder);

    const needsQualityProbe =
      !qualityLabel &&
      !existing?.folder &&
      (templateStatesQuality(getFolderTemplate()) || templateStatesQuality(getTrackTemplate()));
    const albumDirTemplate = needsQualityProbe
      ? resolveReleaseFolderPath({
          baseDir,
          album: jobAlbum,
          firstTrack: effectiveTrack,
          folderOptions,
          qualityLabel: PROBE_QUALITY_MARKER,
        })
      : '';

    let items;
    try {
      items = buildJobItems(jobAlbum, baseDir, [effectiveTrack], true, {
        folder: jobFolder,
        qualityLabel,
        trackTemplate: getTrackTemplate(),
        folderTemplatePath: albumDirTemplate,
        qualityTemplateMarker: needsQualityProbe ? PROBE_QUALITY_MARKER : '',
      });
    } catch (err) {
      showToast(`Failed to prepare download: ${extractIpcErrorMessage(err, 'Unknown error')}`, 4000, { isError: true });
      return false;
    }

    if (items.length === 0) {
      showToast('No tracks found for this release');
      return false;
    }

    const artistIdStr =
      effectiveAlbum?.artistId ||
      effectiveAlbum?.artist?.id ||
      effectiveTrack.artistId ||
      effectiveTrack.artist?.id ||
      null;

    const job = {
      id: jobId,
      trackId: trackIdStr,
      albumId: albumIdStr,
      artistId: artistIdStr ? String(artistIdStr) : null,
      type: 'track',
      title: getTrackTitle(effectiveTrack),
      artist: effectiveTrack.artistName || effectiveAlbum?.artistName || 'Unknown Artist',
      coverUrl: effectiveAlbum?.coverUrl || effectiveTrack.album?.coverUrl || effectiveTrack.coverUrl || null,
      // The release snapshot the job was built from, while no release payload
      // means none at all.
      album: effectiveAlbum ? jobAlbum : effectiveAlbum,
      track: effectiveTrack,
      items,
      needsQualityProbe,
      albumDirTemplate: albumDirTemplate || null,
      totalTracks: items.length,
      status: 'queued',
      progress: {
        percent: 0,
        completedTrackIds: [],
      },
      cancel: false,
    };

    const planKey = allocatePlanKey(job.id);
    registerJobPlan({ ...job, id: planKey }, {
      baseDir,
      folderOptions,
      items,
      qualityLabel,
      reusedExistingFolder: Boolean(existing?.folder && existing.audioFiles > 0),
    });
    const result = await enqueuePreparedJob(job, 'Track', token);
    if (result) {
      const targetId = String(result.id || job.id);
      if (targetId !== planKey) {
        mergeJobPlan(planKey, targetId, result);
      }
      const plan = jobPlans.get(targetId);
      if (plan && !plan.instanceId && result.instanceId) {
        plan.instanceId = String(result.instanceId);
      }
    } else {
      forgetJobPlan(planKey);
    }
    return Boolean(result);
  } finally {
    releasePendingEnqueue(pendingKey, token);
  }
}

// Stops a download: a preparation that has not reached the main queue yet is aborted here, everything else goes to the queue in main.
export function cancelDownload(id) {
  const key = String(id);

  // While a release is still being prepared there is no job in the main queue,
  // so the click aborts the renderer-side preparation instead.
  const abortedPending = abortPendingEnqueue(key);
  if (abortedPending) {
    return true;
  }

  if (typeof window === 'undefined' || !window.tidal?.cancelDownloadJob) {
    return false;
  }

  window.tidal.cancelDownloadJob(key).catch((err) => {
    showToast(`Failed to cancel download: ${extractIpcErrorMessage(err, 'Unknown error')}`, 4000, { isError: true });
  });
  return true;
}

// Applies one track's progress to the snapshot the UI reads. A job may run more
// than one track at once, so the bar is the mean of every track's own progress:
// it only steps back when a track loses the share it had (its retry starts over).
function applyJobProgress(job, progress = {}) {
  if (!job?.progress) return null;

  const trackId = String(progress.trackId ?? '');
  if (!trackId) return null;

  const percent = normalizeDownloadPercent(progress.percent);

  const items = Array.isArray(job.items) ? job.items : [];
  const itemIndex = items.findIndex((item) => String(item?.trackId) === trackId);
  const activeTrackIds = Array.isArray(job.progress.activeTrackIds)
    ? job.progress.activeTrackIds.map(String)
    : [];

  if (itemIndex === -1) {
    if (items.length === 0 && job.type === 'track') {
      if (String(job.trackId) !== trackId) {
        return null;
      }
    } else if (String(job.progress.currentTrackId ?? '') !== trackId && !activeTrackIds.includes(trackId)) {
      return null;
    }
  }

  const completedSource = job.progress.completedTrackIds;
  const isCompleted = (id) => (completedSource instanceof Set
    ? completedSource.has(id)
    : Array.isArray(completedSource) && completedSource.some((entry) => String(entry) === id));
  const failedIds = new Set(
    (Array.isArray(job.failedTracks) ? job.failedTracks : []).map((entry) => String(entry?.trackId)),
  );
  // A finished track never reports bytes again, even if its report arrives late.
  if (isCompleted(trackId) || failedIds.has(trackId)) {
    return null;
  }

  const previousPercents = job.progress.trackPercents && typeof job.progress.trackPercents === 'object'
    ? job.progress.trackPercents
    : {};
  const trackPercents = { ...previousPercents, [trackId]: percent };
  job.progress.trackPercents = trackPercents;
  job.progress.activeTrackIds = activeTrackIds.includes(trackId)
    ? activeTrackIds
    : [...activeTrackIds, trackId];

  job.progress.currentTrackId = trackId;
  job.progress.currentTrackIndex = itemIndex !== -1
    ? itemIndex
    : (items.length <= 1 ? 0 : Number(job.progress.currentTrackIndex) || 0);
  job.progress.currentTrackState = 'downloading';
  job.progress.currentTrackPercent = percent;

  const total = Math.max(1, items.length || Number(job.totalTracks) || 1);
  let done = 0;
  for (const item of items) {
    const id = String(item?.trackId ?? '');
    if (isCompleted(id) || failedIds.has(id)) {
      done += 1;
      continue;
    }
    done += Math.min(1, Math.max(0, (Number(trackPercents[id]) || 0) / 100));
  }
  if (items.length === 0) {
    done = Math.min(1, percent / 100);
  }
  // A track waiting for its retry holds no percentage, so the bar follows the
  // tracks instead of the highest value it ever reached.
  job.progress.percent = normalizeDownloadPercent(Math.min(99, (done / total) * 100));

  return { trackId, percent };
}

if (typeof window !== 'undefined' && window.tidal?.onDownloadJobEvent) {
  window.tidal.onDownloadJobEvent(applyDownloadJobEvent);
  syncQueueFromMain();
}

if (typeof window !== 'undefined' && window.tidal?.onDownloadProgress) {
  window.tidal.onDownloadProgress((progress = {}) => {
    if (!activeJob) return;
    const applied = applyJobProgress(activeJob, progress);
    if (!applied) return;
    notifyChange({ type: 'progress', ...applied });
  });
}

export function removeCompletedRelease(albumId) {
  const idStr = String(albumId);
  const idx = completedReleases.findIndex(
    (r) => String(r.albumId) === idStr || String(r.id) === idStr,
  );
  if (idx !== -1) {
    completedReleases.splice(idx, 1);
    persistCompletedReleases();
    notifyChange({ type: 'completed_removed', albumId: idStr });
  }
}

export function clearCompletedReleases() {
  const toKeep = completedReleases.filter((r) => {
    // Entries with failed tracks stay in history so the missing tracks can be
    // retried; partial downloads without failures are cleared like complete ones.
    if (!isHistoryReleaseClearable(r)) return true;
    const idStr = String(r.albumId || r.id);
    if (activeJob) {
      const aId = activeJob.albumId || activeJob.album?.id;
      if (aId && String(aId) === idStr) return true;
    }
    return queue.some((j) => {
      const qId = j.albumId || j.album?.id;
      return qId && String(qId) === idStr;
    });
  });
  completedReleases.length = 0;
  completedReleases.push(...toKeep);
  persistCompletedReleases();
  notifyChange({ type: 'completed_cleared' });
}

export function hydrateCompletedReleaseArtists() {
  if (artistHydrationPromise) return artistHydrationPromise;
  if (typeof window === 'undefined' || typeof window.tidal?.getAlbum !== 'function') {
    return Promise.resolve();
  }

  const albumIds = [];
  for (const release of completedReleases) {
    const hasReleaseArtists =
      Array.isArray(release.artists) && release.artists.length > 0;
    const historyTrackRecords = [
      ...(Array.isArray(release.downloadedTracks) ? release.downloadedTracks : []),
      ...(Array.isArray(release.failedTracks) ? release.failedTracks : []),
    ];
    const hasTrackArtists = historyTrackRecords
      .every((track) => Array.isArray(track.artists) && track.artists.length > 0);
    if (hasReleaseArtists && hasTrackArtists) continue;

    const albumId = String(release.albumId || release.id);
    if (!/^\d+$/.test(albumId)) continue;
    if (artistHydrationAttempted.has(albumId)) continue;
    artistHydrationAttempted.add(albumId);
    albumIds.push(albumId);
  }
  if (albumIds.length === 0) return Promise.resolve();

  artistHydrationPromise = (async () => {
    for (const albumId of albumIds) {
      let album = null;
      try {
        album = await window.tidal.getAlbum(albumId);
      } catch {
        artistHydrationAttempted.delete(albumId);
        continue;
      }
      if (!album) continue;

      const release = completedReleases.find(
        (item) => String(item.albumId || item.id) === albumId,
      );
      if (!release) continue;

      let changed = false;
      if (!release.artistId && (album.artistId || album.artist?.id)) {
        release.artistId = String(album.artistId || album.artist.id);
        changed = true;
      }
      if (
        (!Array.isArray(release.artists) || release.artists.length === 0) &&
        Array.isArray(album.artists) &&
        album.artists.length > 0
      ) {
        release.artists = normalizeArtistEntries(album.artists);
        changed = true;
      }

      const albumTracks = Array.isArray(album.tracks) ? album.tracks : [];
      const historyTrackRecords = [
        ...(Array.isArray(release.downloadedTracks) ? release.downloadedTracks : []),
        ...(Array.isArray(release.failedTracks) ? release.failedTracks : []),
      ];
      for (const trackRecord of historyTrackRecords) {
        if (Array.isArray(trackRecord.artists) && trackRecord.artists.length > 0) {
          continue;
        }
        const fullTrack = albumTracks.find(
          (track) => String(track.id) === String(trackRecord.id),
        );
        if (!fullTrack || !Array.isArray(fullTrack.artists) || fullTrack.artists.length === 0) {
          continue;
        }
        trackRecord.artists = normalizeArtistEntries(fullTrack.artists);
        trackRecord.artistId = fullTrack.artistId ? String(fullTrack.artistId) : null;
        changed = true;
      }

      if (changed) {
        persistCompletedReleases();
        notifyChange({ type: 'release_artists_resolved', albumId });
      }
    }
  })().finally(() => {
    artistHydrationPromise = null;
  });

  return artistHydrationPromise;
}

export function getQueueState() {
  return {
    activeJob,
    queue: [...queue],
    completedReleases: [...completedReleases],
  };
}

// The quality of a release is measured in the renderer.
subscribeToQuality((quality) => {
  try {
    rememberMeasuredQuality(quality);
  } catch {
    // Repairing the history must never break the measurement itself.
  }
});
