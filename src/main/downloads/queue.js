'use strict';

const {
  DEFAULT_TRACK_DELAY_MS,
  DEFAULT_RELEASE_GAP_MS,
  DEFAULT_RATE_LIMIT_BACKOFF_MS,
  DownloadRateLimiter,
} = require('./rateLimiter');
const { createLogger } = require('../logger');

const logger = createLogger('queue');

const MAX_JOB_TRACKS = 500;
const QUALITY_SLOT_MARKER = '__NOXGET_QUALITY__';
// Tracks kept in flight at once: one track's local tail (remux, cover, rename)
// overlaps the network of the next, while the shared CDN pool still bounds
// how many segment requests leave the app together.
const DEFAULT_TRACK_CONCURRENCY = 1;
const MAX_TRACK_CONCURRENCY = 3;
// A track that failed is downloaded again once its release has been walked to
// the end: one initial attempt plus up to this many retries.
const MAX_TRACK_RETRIES = 5;
// Skips that no retry can fix: TIDAL only serves a lossy or preview stream.
const PERMANENT_TRACK_FAILURE_CODES = new Set(['LOSSY_STREAM_DISABLED', 'PREVIEW_ONLY']);

function noop() {}

function isPermanentTrackFailure(code) {
  return PERMANENT_TRACK_FAILURE_CODES.has(String(code || ''));
}

function clampPercent(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  return Math.min(99, Math.max(0, Math.round(numeric)));
}

// Re-validates renderer-supplied FLAC tag and artist-separator settings against main-process allowlists before any file is written.
function normalizeTrackMetadata(payload = {}, metadata) {
  return {
    embedTags: metadata.normalizeEmbedTags(payload.embedTags),
    artistSeparator: metadata.normalizeArtistSeparator(payload.artistSeparator),
    artistNames: metadata.normalizeArtistNames(payload.artistNames),
    albumArtistNames: metadata.normalizeArtistNames(payload.albumArtistNames),
  };
}

function normalizeJobItem(rawItem, index, { requireNumericId, assertSafeFile, metadata }) {
  if (!rawItem || typeof rawItem !== 'object') {
    throw new Error('Invalid download track');
  }

  const payload = rawItem.payload && typeof rawItem.payload === 'object'
    ? rawItem.payload
    : rawItem;
  const trackId = requireNumericId(rawItem.trackId ?? payload.trackId, 'trackId');
  const targetFilePath = assertSafeFile(
    String(payload.targetFilePath ?? rawItem.targetFilePath ?? ''),
    ['.flac'],
    'Download path',
  );

  let saveCoverPath = payload.saveCoverPath || null;
  if (saveCoverPath) {
    saveCoverPath = assertSafeFile(
      saveCoverPath,
      ['.jpg', '.jpeg', '.png'],
      'Cover path',
    );
  }

  let targetFilePathTemplate = null;
  if (typeof rawItem.targetFilePathTemplate === 'string' && rawItem.targetFilePathTemplate.includes(QUALITY_SLOT_MARKER)) {
    assertSafeFile(
      rawItem.targetFilePathTemplate.replaceAll(QUALITY_SLOT_MARKER, '24-96'),
      ['.flac'],
      'Download path',
    );
    targetFilePathTemplate = rawItem.targetFilePathTemplate;
  }

  let saveCoverPathTemplate = null;
  if (typeof rawItem.saveCoverPathTemplate === 'string' && rawItem.saveCoverPathTemplate.includes(QUALITY_SLOT_MARKER)) {
    assertSafeFile(
      rawItem.saveCoverPathTemplate.replaceAll(QUALITY_SLOT_MARKER, '24-96'),
      ['.jpg', '.jpeg', '.png'],
      'Cover path',
    );
    saveCoverPathTemplate = rawItem.saveCoverPathTemplate;
  }

  return {
    trackId,
    trackIndex: index,
    targetFilePath,
    targetFilePathTemplate,
    saveCoverPathTemplate,
    payload: {
      ...payload,
      trackId,
      targetFilePath,
      saveCoverPath,
      ...normalizeTrackMetadata(payload, metadata),
    },
    track: rawItem.track || null,
  };
}

// Validates a renderer-built download job.
function normalizeDownloadJob(rawJob, { requireNumericId, assertSafeFile, assertSafeDirectory, metadata }) {
  if (!rawJob || typeof rawJob !== 'object') {
    throw new Error('Invalid download job');
  }

  const type = rawJob.type === 'track' ? 'track' : 'album';
  if (!Array.isArray(rawJob.items) || rawJob.items.length === 0) {
    throw new Error('Download job has no tracks');
  }
  if (rawJob.items.length > MAX_JOB_TRACKS) {
    throw new Error('Download job has too many tracks');
  }

  const albumId = rawJob.albumId ? requireNumericId(rawJob.albumId, 'albumId') : null;
  const trackId = rawJob.trackId ? requireNumericId(rawJob.trackId, 'trackId') : null;
  if (type === 'album' && !albumId) {
    throw new Error('Invalid albumId');
  }
  if (type === 'track' && !trackId) {
    throw new Error('Invalid trackId');
  }

  const items = rawJob.items.map((item, index) =>
    normalizeJobItem(item, index, { requireNumericId, assertSafeFile, metadata }),
  );

  if (type === 'track' && (items.length !== 1 || items[0].trackId !== trackId)) {
    throw new Error('Invalid single-track download job');
  }

  let albumDirTemplate = null;
  if (
    typeof rawJob.albumDirTemplate === 'string' &&
    rawJob.albumDirTemplate.includes(QUALITY_SLOT_MARKER) &&
    typeof assertSafeDirectory === 'function'
  ) {
    assertSafeDirectory(rawJob.albumDirTemplate.replaceAll(QUALITY_SLOT_MARKER, '24-96'), 'Download folder');
    albumDirTemplate = rawJob.albumDirTemplate;
  }

  return {
    type,
    albumId,
    trackId,
    artistId: rawJob.artistId ? requireNumericId(rawJob.artistId, 'artistId') : null,
    title: String(rawJob.title || 'Untitled').slice(0, 300),
    artist: String(rawJob.artist || 'Unknown Artist').slice(0, 300),
    coverUrl: rawJob.coverUrl || null,
    album: rawJob.album || null,
    track: rawJob.track || null,
    needsQualityProbe: Boolean(rawJob.needsQualityProbe),
    albumDirTemplate,
    totalTracks: items.length,
    items,
  };
}

// Executes one track download with path re-validation and clamped progress.
async function executeTrackDownload(
  payload = {},
  { api, downloader, metadata, requireNumericId, assertSafeFile, onProgress },
) {
  const {
    trackId,
    trackTitle,
    artistName,
    albumTitle,
    targetFilePath,
    version,
    ...restMeta
  } = payload;

  const safeTrackId = requireNumericId(trackId, 'trackId');
  const filePath = assertSafeFile(targetFilePath, ['.flac'], 'Download path');

  if (restMeta.saveCoverPath) {
    restMeta.saveCoverPath = assertSafeFile(
      restMeta.saveCoverPath,
      ['.jpg', '.jpeg', '.png'],
      'Cover path',
    );
  }

  // The track is written straight to the name the templates gave it.

  const reportProgress = (downloaded, total, percent) => {
    if (typeof onProgress !== 'function') {
      return;
    }
    const p = percent !== undefined
      ? percent
      : (total > 0 ? Math.round((downloaded / total) * 100) : 0);
    onProgress({
      downloaded,
      total,
      percent: Math.min(Math.max(p, 0), 100),
    });
  };

  const trackMeta = {
    ...restMeta,
    version,
    trackId: safeTrackId,
    title: trackTitle ? String(trackTitle).trim() : '',
    artist: metadata.formatArtistName(artistName || ''),
    album: albumTitle,
  };

  const download = await downloader.downloadTrackToFile(
    safeTrackId,
    filePath,
    api.getApiContext,
    reportProgress,
    trackMeta,
    api.requestTrackManifest,
  );

  // The dimensions of the stream that was written follow the track into the renderer.
  const quality = download && typeof download === 'object'
    ? {
        bitDepth: Number(download.bitDepth) || null,
        sampleRate: Number(download.sampleRate) || null,
        audioQuality: typeof download.audioQuality === 'string' ? download.audioQuality : null,
      }
    : null;

  return { success: true, filePath, quality };
}

// Owns the download queue in the main process.
class DownloadQueue {
  constructor({
    executeItem,
    beforeJob = null,
    applyResolvedQuality = null,
    cancelItem = noop,
    onEvent = noop,
    onProgress = noop,
    trackDelayMs = DEFAULT_TRACK_DELAY_MS,
    releaseGapMs = DEFAULT_RELEASE_GAP_MS,
    rateLimitBackoffMs = DEFAULT_RATE_LIMIT_BACKOFF_MS,
    trackConcurrency = DEFAULT_TRACK_CONCURRENCY,
    maxTrackRetries = MAX_TRACK_RETRIES,
    getThrottleCount = null,
    delayFn = undefined,
  } = {}) {
    if (typeof executeItem !== 'function') {
      throw new Error('DownloadQueue requires an executeItem function');
    }

    this.executeItem = executeItem;
    this.beforeJob = typeof beforeJob === 'function' ? beforeJob : null;
    this.applyResolvedQuality = typeof applyResolvedQuality === 'function' ? applyResolvedQuality : null;
    this.cancelItem = cancelItem;
    this.onEvent = onEvent;
    this.onProgress = onProgress;
    // Every pause of the flow - between tracks, between releases, after a 429 -
    // is owned by the limiter and applies unconditionally.
    this.rateLimiter = new DownloadRateLimiter({
      trackDelayMs,
      releaseGapMs,
      backoffMs: rateLimitBackoffMs,
      delayFn,
    });
    const requestedConcurrency = Math.round(Number(trackConcurrency));
    this.trackConcurrency = Number.isFinite(requestedConcurrency)
      ? Math.min(MAX_TRACK_CONCURRENCY, Math.max(1, requestedConcurrency))
      : DEFAULT_TRACK_CONCURRENCY;
    const requestedRetries = Math.round(Number(maxTrackRetries));
    this.maxTrackRetries = Number.isFinite(requestedRetries)
      ? Math.min(MAX_TRACK_RETRIES, Math.max(0, requestedRetries))
      : MAX_TRACK_RETRIES;
    // Reads how many throttled answers the transport has seen; a delta across a
    // track widens the pacing even when the track itself recovered from the 429.
    this.getThrottleCount = typeof getThrottleCount === 'function' ? getThrottleCount : null;
    this.activeJob = null;
    this.queue = [];
    this.shuttingDown = false;
    this._nextJobTimer = null;
    this._nextReleaseAllowedAt = 0;
    this._lastTrackThrottled = false;
    this._nextInstanceId = 0;
    // Per-job bookkeeping that stays in the main process: which tracks are in
    // flight and how far each one got.
    this._jobRuntime = new Map();
  }

  enqueue(rawJob) {
    if (this.shuttingDown) {
      throw new Error('Download queue is shutting down');
    }
    if (!rawJob || typeof rawJob !== 'object') {
      throw new Error('Invalid download job');
    }
    if (!Array.isArray(rawJob.items) || rawJob.items.length === 0) {
      throw new Error('Download job has no tracks');
    }

    const job = this._prepareJob(rawJob);

    if (job.albumId) {
      const existingJob = this._findExistingAlbumJob(job.albumId);
      if (existingJob) {
        const existingTrackIds = new Set(
          existingJob.items.map((item) => String(item.trackId)),
        );
        const newItems = job.items.filter(
          (item) => !existingTrackIds.has(String(item.trackId)),
        );

        if (newItems.length === 0) {
          throw new Error('Download is already active or queued');
        }
        if (existingJob.items.length + newItems.length > MAX_JOB_TRACKS) {
          throw new Error('Download job has too many tracks');
        }

        for (const item of newItems) {
          this.applyResolvedQuality?.(existingJob, item);
          existingJob.items.push({
            ...item,
            trackIndex: existingJob.items.length,
          });
        }
        existingJob.totalTracks = existingJob.items.length;

        if (job.type === 'album') {
          existingJob.type = 'album';
          existingJob.trackId = null;
          existingJob.track = null;
          if (job.album) existingJob.album = job.album;
          if (job.title) existingJob.title = job.title;
          if (job.coverUrl && !existingJob.coverUrl) {
            existingJob.coverUrl = job.coverUrl;
          }
        } else if (!existingJob.album && job.album) {
          existingJob.album = job.album;
        }

        if (existingJob.status === 'queued' && !existingJob.needsQualityProbe && job.needsQualityProbe) {
          existingJob.needsQualityProbe = true;
          if (!existingJob.albumDirTemplate && job.albumDirTemplate) {
            existingJob.albumDirTemplate = job.albumDirTemplate;
          }
        }

        if (existingJob === this.activeJob) {
          const runtime = this._jobRuntime.get(existingJob);
          if (runtime) {
            this._syncJobPercent(existingJob, runtime);
          }
        }

        this._emit('job_updated', existingJob, {
          addedTrackIds: newItems.map((i) => String(i.trackId)),
          addedTitle: job.title,
        });

        return {
          accepted: true,
          id: existingJob.id,
          instanceId: existingJob.instanceId,
          queued: true,
          merged: true,
          resolvedQualityLabel: existingJob.resolvedQualityLabel || '',
          resolvedAlbumDir: existingJob.resolvedAlbumDir || '',
          mergedItems: newItems.map((i) => ({
            trackId: i.trackId,
            targetFilePath: i.targetFilePath,
          })),
        };
      }
    }

    const duplicate = this._findDuplicate(job);
    if (duplicate) {
      throw new Error('Download is already active or queued');
    }

    if (!this.activeJob && this.queue.length === 0 && !this._nextJobTimer) {
      if (this._nextReleaseAllowedAt > Date.now()) {
        this.queue.push(job);
        this._emit('queued', job, { position: this.queue.length });
        this._processNext();
      } else {
        this._start(job);
      }
    } else {
      this.queue.push(job);
      this._emit('queued', job, { position: this.queue.length });
    }

    return {
      accepted: true,
      id: job.id,
      instanceId: job.instanceId,
      queued: Boolean(this.activeJob !== job),
    };
  }

  cancel(id) {
    const idStr = String(id);
    if (idStr.startsWith('track_item:')) {
      const rest = idStr.slice('track_item:'.length);
      const sepIdx = rest.lastIndexOf(':');
      if (sepIdx > 0) {
        return this._cancelTrackInJob(rest.slice(0, sepIdx), rest.slice(sepIdx + 1));
      }
      return false;
    }

    const active = this.activeJob;
    if (active && this._matches(active, idStr)) {
      if (!active.cancel) {
        active.cancel = true;
        active.status = 'cancelled';
        active.error = 'Cancelled';
        active._beforeAbort?.abort();
        this._emit('cancelled', active);
        this._cancelActiveTracks(active);
      }
      return true;
    }

    const index = this.queue.findIndex((job) => this._matches(job, idStr));
    if (index !== -1) {
      const [removed] = this.queue.splice(index, 1);
      removed.status = 'cancelled';
      removed.error = 'Cancelled';
      this._emit('dequeued', removed);
      // A gap timer may be waiting for the removed head: restart the gap for
      // the new queue head (or start it at once when nothing is queued).
      if (!this.activeJob && this._nextJobTimer) {
        this._clearNextJobTimer();
        this._processNext();
      }
      return true;
    }

    return false;
  }

  _cancelTrackInJob(targetJobId, targetTrackId) {
    if (this.activeJob && this.activeJob.id === targetJobId && !this.activeJob.cancel) {
      const itemIndex = this.activeJob.items.findIndex(
        (item) => String(item.trackId) === targetTrackId,
      );
      if (itemIndex === -1) {
        return false;
      }
      if (this.activeJob.progress.completedTrackIds.includes(targetTrackId)) {
        return false;
      }
      if (
        Array.isArray(this.activeJob.failedTracks) &&
        this.activeJob.failedTracks.some((entry) => String(entry?.trackId) === targetTrackId)
      ) {
        return false;
      }

      const runtime = this._jobRuntime.get(this.activeJob);
      // A track whose bytes are flowing right now, or the last remaining track of
      // the active job, is only removable by cancelling the job.
      if (
        this.activeJob.items.length <= 1 ||
        (runtime && runtime.activeTrackIds.has(targetTrackId))
      ) {
        return this.cancel(targetJobId);
      }

      const [removed] = this.activeJob.items.splice(itemIndex, 1);
      this.activeJob.items.forEach((item, idx) => {
        item.trackIndex = idx;
      });
      this.activeJob.totalTracks = this.activeJob.items.length;

      if (this.activeJob.type === 'track' && String(this.activeJob.trackId) === targetTrackId) {
        const first = this.activeJob.items[0];
        this.activeJob.trackId = String(first.trackId);
        this.activeJob.track = first.track || null;
        this.activeJob.title = String(first.payload?.trackTitle || first.track?.title || this.activeJob.title);
      }

      if (runtime) {
        runtime.percents.delete(targetTrackId);
        runtime.states.delete(targetTrackId);
        // A track removed from the job waits for no retry any more.
        runtime.failures?.delete(targetTrackId);
        runtime.retries?.delete(targetTrackId);
        this.activeJob.progress.trackPercents = Object.fromEntries(runtime.percents);
        this._syncJobPercent(this.activeJob, runtime);
      }

      this._emit('job_updated', this.activeJob, {
        removedTrackId: targetTrackId,
        removedTitle: removed?.payload?.trackTitle || removed?.track?.title || '',
      });
      return true;
    }

    const qIndex = this.queue.findIndex((job) => job && !job.cancel && job.id === targetJobId);
    if (qIndex !== -1) {
      const queuedJob = this.queue[qIndex];
      const itemIndex = queuedJob.items.findIndex(
        (item) => String(item.trackId) === targetTrackId,
      );
      if (itemIndex === -1) {
        return false;
      }

      if (queuedJob.items.length <= 1) {
        const [removedJob] = this.queue.splice(qIndex, 1);
        removedJob.status = 'cancelled';
        removedJob.error = 'Cancelled';
        this._emit('dequeued', removedJob);
        if (!this.activeJob && this._nextJobTimer) {
          this._clearNextJobTimer();
          this._processNext();
        }
        return true;
      }

      const [removed] = queuedJob.items.splice(itemIndex, 1);
      queuedJob.items.forEach((item, idx) => {
        item.trackIndex = idx;
      });
      queuedJob.totalTracks = queuedJob.items.length;

      if (queuedJob.type === 'track' && String(queuedJob.trackId) === targetTrackId) {
        const first = queuedJob.items[0];
        queuedJob.trackId = String(first.trackId);
        queuedJob.track = first.track || null;
        queuedJob.title = String(first.payload?.trackTitle || first.track?.title || queuedJob.title);
      }

      this._emit('job_updated', queuedJob, {
        removedTrackId: targetTrackId,
        removedTitle: removed?.payload?.trackTitle || removed?.track?.title || '',
      });
      return true;
    }

    return false;
  }

  getState() {
    return {
      activeJob: this.activeJob,
      queue: [...this.queue],
    };
  }

  clearForLogout() {
    this._clearNextJobTimer();
    this._nextReleaseAllowedAt = 0;
    this._lastTrackThrottled = false;
    this.rateLimiter.reset();

    const drained = this.queue.splice(0);
    for (const queuedJob of drained) {
      queuedJob.cancel = true;
      queuedJob.status = 'cancelled';
      queuedJob.error = 'Cancelled';
      this._emit('dequeued', queuedJob);
    }

    if (this.activeJob && !this.activeJob.cancel) {
      this.cancel(this.activeJob.id);
    }
  }

  shutdown() {
    this.shuttingDown = true;
    this._clearNextJobTimer();
    const active = this.activeJob;
    if (active && !active.cancel) {
      active.cancel = true;
      active.status = 'cancelled';
      active.error = 'Cancelled';
      active._beforeAbort?.abort();
      this._cancelActiveTracks(active);
    }
    this.queue.length = 0;
  }

  // Cancels every track download the job has in flight: the queue may run more
  // than one track at once, and all of them must stop with the job.
  _cancelActiveTracks(job) {
    if (!job) return;
    const ids = new Set();
    const runtime = this._jobRuntime.get(job);
    if (runtime) {
      for (const trackId of runtime.activeTrackIds) ids.add(String(trackId));
    }
    if (job.progress?.currentTrackId) ids.add(String(job.progress.currentTrackId));
    for (const id of Array.isArray(job.progress?.activeTrackIds) ? job.progress.activeTrackIds : []) {
      ids.add(String(id));
    }
    if (job.trackId && Array.isArray(job.items) && job.items.length <= 1) {
      ids.add(String(job.trackId));
    }
    for (const trackId of ids) {
      if (!trackId) continue;
      try {
        this.cancelItem(trackId);
      } catch {
        // A download that already finished has nothing left to cancel.
      }
    }
  }

  _prepareJob(rawJob) {
    const type = rawJob.type === 'track' ? 'track' : 'album';
    const items = rawJob.items.map((item, index) => ({
      trackId: String(item.trackId ?? item.payload?.trackId ?? ''),
      trackIndex: index,
      targetFilePath: String(item.targetFilePath ?? item.payload?.targetFilePath ?? ''),
      targetFilePathTemplate: item.targetFilePathTemplate || null,
      saveCoverPathTemplate: item.saveCoverPathTemplate || null,
      payload: item.payload,
      track: item.track || null,
    }));

    const albumId = rawJob.albumId ? String(rawJob.albumId) : null;
    const trackId = rawJob.trackId ? String(rawJob.trackId) : null;
    const id = type === 'album' ? `album_${albumId}` : `track_${trackId}`;

    return {
      id,
      instanceId: ++this._nextInstanceId,
      type,
      albumId,
      trackId,
      artistId: rawJob.artistId ? String(rawJob.artistId) : null,
      title: String(rawJob.title || 'Untitled'),
      artist: String(rawJob.artist || 'Unknown Artist'),
      coverUrl: rawJob.coverUrl || null,
      album: rawJob.album || null,
      track: rawJob.track || null,
      needsQualityProbe: Boolean(rawJob.needsQualityProbe),
      albumDirTemplate: rawJob.albumDirTemplate || null,
      totalTracks: items.length,
      items,
      status: 'queued',
      progress: {
        percent: 0,
        currentTrackIndex: 0,
        currentTrackId: null,
        currentTrackTitle: '',
        currentTrackPercent: 0,
        // A job that became active resolves its first stream until the first bytes flow.
        currentTrackState: 'preparing',
        // Tracks downloading right now (more than one when the job runs in parallel)
        // and how far every started track got.
        activeTrackIds: [],
        trackPercents: {},
        completedTrackIds: [],
      },
      failedTracks: [],
      cancel: false,
    };
  }

  _findExistingAlbumJob(albumId) {
    if (!albumId) {
      return null;
    }
    const matches = (job) =>
      Boolean(job) &&
      !job.cancel &&
      (job.status === 'queued' || job.status === 'downloading') &&
      job.albumId === albumId;
    if (matches(this.activeJob)) {
      return this.activeJob;
    }
    return this.queue.find(matches) || null;
  }

  _findDuplicate(candidate) {
    const check = (job) => {
      if (!job || job.cancel || (job.status !== 'queued' && job.status !== 'downloading')) {
        return false;
      }
      if (candidate.albumId && job.albumId === candidate.albumId && candidate.type === 'album' && job.type === 'album') {
        return true;
      }
      if (candidate.trackId) {
        if (job.trackId === candidate.trackId) {
          return true;
        }
        return Array.isArray(job.items) && job.items.some((item) => String(item.trackId) === String(candidate.trackId));
      }
      return false;
    };

    return check(this.activeJob) || this.queue.some(check);
  }

  _matches(job, idStr) {
    if (job.id === idStr) {
      return true;
    }
    return (
      (job.albumId && (job.albumId === idStr || `album_${job.albumId}` === idStr)) ||
      (job.type === 'track' && job.trackId && (job.trackId === idStr || `track_${job.trackId}` === idStr))
    );
  }

  _start(job) {
    this.activeJob = job;
    // A new release starts with a clean throttle state of its own.
    this._lastTrackThrottled = false;
    job.status = 'downloading';
    this._emit('started', job);

    this._runWhenAllowed(job)
      .catch((error) => {
        if (job.cancel || this.shuttingDown) {
          return;
        }
        job.status = 'failed';
        job.error = error?.message || String(error);
        this._emit('job_failed', job, { error: job.error });
      })
      .finally(() => {
        if (this.activeJob === job) {
          this.activeJob = null;
        }
        this._emit('finished', job);
        this._processNext();
      });
  }

  // A job becomes active (and its spinner starts) before a single byte is requested.
  async _runWhenAllowed(job) {
    if (this.beforeJob) {
      let allowed = true;
      const beforeAbort = new AbortController();
      job._beforeAbort = beforeAbort;
      try {
        allowed = (await this.beforeJob(job, { signal: beforeAbort.signal })) !== false;
      } catch {
        // Verification is advisory: a broken check must not block a download.
        allowed = true;
      } finally {
        if (job._beforeAbort === beforeAbort) {
          job._beforeAbort = null;
        }
      }

      if (job.cancel || this.shuttingDown) {
        // The cancellation already reported itself through `cancel()`.
        return;
      }

      if (!allowed) {
        job.status = 'cancelled';
        job.error = job.error || 'Cancelled';
        this._emit('cancelled', job);
        return;
      }
    }

    await this._run(job);
  }

  notifyJobPathsUpdated(job, { qualityLabel = '', albumDir = '' } = {}) {
    if (!job) return;
    this._emit('job_paths_updated', job, {
      qualityLabel: String(qualityLabel || ''),
      albumDir: String(albumDir || ''),
      items: (Array.isArray(job.items) ? job.items : []).map((item) => ({
        trackId: item.trackId,
        targetFilePath: item.targetFilePath,
      })),
    });
  }

  async _run(job) {
    const runtime = {
      activeTrackIds: new Set(),
      percents: new Map(),
      states: new Map(),
      // Tracks that failed and may still be retried, plus the retries each used.
      failures: new Map(),
      retries: new Map(),
    };
    this._jobRuntime.set(job, runtime);

    let lastThrottled = false;
    // Items waiting for a worker: the first pass walks the release in order, a
    // retry pass walks only the tracks that failed. Items are tracked by
    // identity, so adding or removing tracks mid-run keeps the list honest.
    const pending = [...job.items];
    const queuedItems = new Set(job.items);

    const appendMergedItems = () => {
      for (const item of job.items) {
        if (!queuedItems.has(item)) {
          queuedItems.add(item);
          pending.push(item);
        }
      }
    };

    const takeNextItem = () => {
      if (job.cancel || this.shuttingDown) return null;
      appendMergedItems();
      for (;;) {
        const item = pending.shift();
        if (!item) return null;
        // A track removed from the job while it waited is not downloaded.
        if (job.items.includes(item)) return item;
      }
    };

    const worker = async () => {
      for (;;) {
        const item = takeNextItem();
        if (!item) return;

        const outcome = await this._runTrack(job, runtime, item);
        if (outcome.throttled) lastThrottled = true;
        // The pause after a track belongs to the pacer: it widens after a 429 and
        // walks back to its base while the tracks keep coming clean.
        if (outcome.observed || outcome.throttled) {
          this.rateLimiter.noteThrottle();
        } else if (outcome.completed) {
          this.rateLimiter.noteClean();
        }
        if (job.cancel || this.shuttingDown) return;
        appendMergedItems();
        // Nothing left to pace: the release gap - or the retry pass - follows.
        if (pending.length === 0) return;

        const pauseMs = this.rateLimiter.trackPauseMs(job, { throttled: outcome.throttled });
        if (pauseMs > 0 && !outcome.failed) {
          this._emit('track_pause', job, {
            pauseMs,
            nextTrackIndex: job.progress.currentTrackIndex,
          });
        }
        const waited = await this.rateLimiter.wait(
          pauseMs,
          () => job.cancel || this.shuttingDown,
        );
        if (!waited) return;
      }
    };

    try {
      for (;;) {
        const remaining = Math.max(1, pending.length);
        const workers = Math.max(1, Math.min(this.trackConcurrency, remaining));
        await Promise.all(Array.from({ length: workers }, () => worker()));
        if (job.cancel || this.shuttingDown) break;
        // A release grows while it downloads: tracks merged in get picked up here.
        appendMergedItems();
        if (pending.length > 0) continue;
        // The whole release has been walked: its failed tracks get another go,
        // exactly like pressing "download" on the release once more.
        const retries = this._takeFailedTracksForRetry(job, runtime);
        if (retries.length === 0) break;
        if (!(await this._waitBeforeRetryPass(job, { throttled: lastThrottled }))) break;
        lastThrottled = false;
        pending.push(...retries);
      }
    } finally {
      this._jobRuntime.delete(job);
    }

    if (lastThrottled) this._lastTrackThrottled = true;

    if (job.cancel || this.shuttingDown) {
      job.status = 'cancelled';
      job.error = job.error || 'Cancelled';
      return;
    }

    const total = job.items.length;
    if (total === 0) {
      job.status = 'cancelled';
      job.error = job.error || 'Cancelled';
      return;
    }
    const completedCount = job.items.filter((item) =>
      job.progress.completedTrackIds.includes(String(item.trackId)),
    ).length;

    if (job.type === 'track' && total === 1) {
      if (completedCount === 1) {
        job.status = 'completed';
        job.progress.percent = 100;
        job.error = '';
        job.completedAt = job.completedAt || Date.now();
      } else {
        job.status = 'failed';
        job.error = job.error || 'Download failed';
      }
      return;
    }

    if (completedCount === total) {
      job.status = 'completed';
      job.progress.percent = 100;
      job.error = '';
      job.completedAt = Date.now();
      this._emit('album_completed', job);
    } else {
      job.status = completedCount > 0 ? 'completed_with_errors' : 'failed';
      job.error = job.error || `${job.failedTracks.length} track(s) failed`;
      job.finishedAt = Date.now();
      this._emit('album_failed', job);
    }
  }

  // A retry pass starts the way pressing "download" on the release again would:
  // after the release gap, widened when the CDN pushed back.
  async _waitBeforeRetryPass(job, { throttled = false } = {}) {
    const gapMs = this.rateLimiter.releasePauseMs(job, { throttled });
    if (gapMs <= 0) return true;
    this._emit('release_pause', job, { pauseMs: gapMs });
    const waited = await this.rateLimiter.wait(
      gapMs,
      () => job.cancel || this.shuttingDown,
    );
    return Boolean(waited);
  }

  // A failure that will not be retried any more: it is reported to the UI at
  // once and becomes part of the job's verdict.
  _recordTrackFailure(job, failure) {
    job.failedTracks.push(failure);
    job.error = failure.error || job.error;
    if (job.type === 'track' && job.items.length === 1) {
      job.status = 'failed';
    }
    this._emit('track_failed', job, {
      trackId: failure.trackId,
      error: failure.error,
      code: failure.code || null,
    });
  }

  // The release has been walked to the end: every track that failed gets another
  // go, while the retries of others hold. A track whose attempts ran out is
  // reported as failed for good; a track removed from the job is dropped.
  _takeFailedTracksForRetry(job, runtime) {
    const failures = runtime.failures;
    if (!failures || failures.size === 0) return [];
    const retryItems = [];
    const settled = [];
    for (const [trackId, failure] of failures) {
      const item = job.items.find((entry) => String(entry.trackId) === trackId);
      if (!item) continue;
      const usedRetries = runtime.retries.get(trackId) || 0;
      if (usedRetries >= this.maxTrackRetries) {
        settled.push(failure);
        continue;
      }
      runtime.retries.set(trackId, usedRetries + 1);
      runtime.percents.set(trackId, 0);
      runtime.states.set(trackId, 'preparing');
      retryItems.push(item);
    }
    failures.clear();
    for (const failure of settled) {
      this._recordTrackFailure(job, failure);
    }
    if (retryItems.length === 0) return [];

    job.progress.trackPercents = Object.fromEntries(runtime.percents);
    this._syncJobPercent(job, runtime);
    for (const item of retryItems) {
      const trackId = String(item.trackId);
      this._emit('track_retry', job, {
        trackId,
        attempt: runtime.retries.get(trackId) || 1,
        maxRetries: this.maxTrackRetries,
      });
    }
    logger.info(
      `Retrying ${retryItems.length} failed track(s) of "${job.title}" ` +
        `(up to ${this.maxTrackRetries} attempts each).`,
    );
    return retryItems;
  }

  // Runs one track of the job and reports how it ended for the pacing of the next.
  async _runTrack(job, runtime, item) {
    const outcome = { completed: false, failed: false, throttled: false, observed: false };
    if (!item) return outcome;

    const trackId = String(item.trackId);
    const index = job.items.indexOf(item);
    const trackTitle = item.payload?.trackTitle || item.track?.title || job.title;
    const throttleBefore = this._readThrottleCount();

    runtime.activeTrackIds.add(trackId);
    runtime.percents.set(trackId, 0);
    runtime.states.set(trackId, 'preparing');
    this.rateLimiter.touchActivity();
    job.progress.activeTrackIds = Array.from(runtime.activeTrackIds);
    job.progress.currentTrackId = trackId;
    job.progress.currentTrackIndex = Number.isInteger(item.trackIndex) ? item.trackIndex : index;
    job.progress.currentTrackTitle = trackTitle;
    job.progress.currentTrackPercent = 0;
    job.progress.currentTrackState = 'preparing';
    job.progress.trackPercents = Object.fromEntries(runtime.percents);
    this._syncJobPercent(job, runtime);
    this._emit('track_started', job, { trackIndex: job.progress.currentTrackIndex });

    try {
      const result = await this.executeItem(item.payload, (progress) => {
        this._handleProgress(job, runtime, item, progress);
      });

      if (!job.cancel && !this.shuttingDown) {
        outcome.completed = true;
        runtime.percents.set(trackId, 100);
        job.progress.completedTrackIds.push(trackId);

        const quality = result?.quality && typeof result.quality === 'object'
          ? result.quality
          : null;
        // The item keeps the dimensions of the stream it carries.
        item.quality = quality;
        runtime.activeTrackIds.delete(trackId);
        job.progress.trackPercents = Object.fromEntries(runtime.percents);
        this._syncCursor(job, runtime, { percent: 100, state: 'completed' });
        this._syncJobPercent(job, runtime);

        if (job.type === 'track' && job.items.length === 1) {
          job.status = 'completed';
          job.progress.percent = 100;
          job.completedAt = Date.now();
        }

        this._emit('track_completed', job, { trackId, quality });
      }
    } catch (error) {
      if (!job.cancel && !this.shuttingDown) {
        outcome.failed = true;
        const message = error?.message || String(error);
        const code = error?.code || null;
        outcome.throttled = error?.status === 429 || /\b429\b/.test(message);
        const permanent = isPermanentTrackFailure(code);
        const failure = { trackId, title: trackTitle, error: message, code };
        // A policy skip never succeeds on a retry, and a release only retries its
        // failed tracks once the whole release has been walked to the end: until
        // then the failure waits here instead of surfacing as a lost track.
        if (permanent) {
          this._recordTrackFailure(job, failure);
        } else {
          runtime.failures.set(trackId, failure);
        }
        // Nothing of this track is on disk: it holds no progress and its row waits
        // for the retry pass instead of reading as a failure. A skip that will not
        // be retried keeps its share through `failedTracks`.
        runtime.percents.set(trackId, 0);
        runtime.activeTrackIds.delete(trackId);
        job.progress.trackPercents = Object.fromEntries(runtime.percents);
        this._syncCursor(
          job,
          runtime,
          permanent ? { percent: 0, state: 'failed' } : { percent: 0, state: 'pending' },
        );
        this._syncJobPercent(job, runtime);
      }
    } finally {
      this.rateLimiter.touchActivity();
      runtime.activeTrackIds.delete(trackId);
      runtime.states.delete(trackId);
      job.progress.activeTrackIds = Array.from(runtime.activeTrackIds);
      // A 429 the transport recovered from still widens the pacing of the next track.
      outcome.observed = this._readThrottleCount() > throttleBefore;
    }

    return outcome;
  }

  // Points the job snapshot at the track the UI should show: the newest one
  // still in flight, or the one that just finished when nothing else runs.
  _syncCursor(job, runtime, lastFinished = null) {
    const active = Array.from(runtime.activeTrackIds);
    job.progress.activeTrackIds = active;
    const focusedId = active.length > 0 ? active[active.length - 1] : null;
    if (focusedId) {
      const item = job.items.find((entry) => String(entry.trackId) === focusedId);
      if (item) {
        job.progress.currentTrackIndex = Number.isInteger(item.trackIndex)
          ? item.trackIndex
          : job.progress.currentTrackIndex;
        job.progress.currentTrackTitle = item.payload?.trackTitle || item.track?.title || job.title;
      }
      job.progress.currentTrackId = focusedId;
      job.progress.currentTrackPercent = runtime.percents.get(focusedId) || 0;
      job.progress.currentTrackState = runtime.states.get(focusedId) || 'preparing';
      return;
    }
    job.progress.currentTrackId = null;
    if (lastFinished) {
      job.progress.currentTrackPercent = lastFinished.percent;
      job.progress.currentTrackState = lastFinished.state;
    }
  }

  // Job percentage: a finished track counts as one, a track in flight by how far
  // it got, and a failure that is settled for good counts as one. A track waiting
  // for its retry holds nothing yet, so the bar steps back by its share instead of
  // sitting at the end while the release downloads that track again.
  _syncJobPercent(job, runtime) {
    const total = Math.max(1, job.items.length);
    const failedIds = new Set(
      (Array.isArray(job.failedTracks) ? job.failedTracks : []).map((entry) =>
        String(entry?.trackId),
      ),
    );
    let done = 0;
    for (const item of job.items) {
      const id = String(item.trackId);
      if (job.progress.completedTrackIds.includes(id) || failedIds.has(id)) {
        done += 1;
        continue;
      }
      done += Math.min(1, Math.max(0, (runtime.percents.get(id) || 0) / 100));
    }
    job.progress.percent = Math.min(99, Math.round((done / total) * 100));
  }

  _readThrottleCount() {
    if (!this.getThrottleCount) return 0;
    try {
      const count = Number(this.getThrottleCount());
      return Number.isFinite(count) ? count : 0;
    } catch {
      return 0;
    }
  }

  _handleProgress(job, runtime, item, progress = {}) {
    if (job.cancel || this.shuttingDown) {
      return;
    }

    const percent = clampPercent(progress.percent);
    const trackId = String(item.trackId);
    this.rateLimiter.touchActivity();
    runtime.percents.set(trackId, percent);
    runtime.states.set(trackId, 'downloading');
    job.progress.activeTrackIds = Array.from(runtime.activeTrackIds);
    job.progress.currentTrackId = trackId;
    if (Number.isInteger(item.trackIndex)) {
      job.progress.currentTrackIndex = item.trackIndex;
    }
    job.progress.currentTrackTitle =
      item.payload?.trackTitle || item.track?.title || job.progress.currentTrackTitle || job.title;
    job.progress.currentTrackState = 'downloading';
    job.progress.currentTrackPercent = percent;
    job.progress.trackPercents = Object.fromEntries(runtime.percents);
    this._syncJobPercent(job, runtime);

    try {
      this.onProgress({
        trackId,
        downloaded: Number(progress.downloaded) || 0,
        total: Number(progress.total) || 0,
        percent,
      });
    } catch {
      // Progress delivery must never break a download.
    }
  }

  _clearNextJobTimer() {
    if (this._nextJobTimer) {
      clearTimeout(this._nextJobTimer);
      this._nextJobTimer = null;
    }
  }

  _processNext() {
    if (this.shuttingDown || this.activeJob) {
      return;
    }
    if (this.queue.length === 0) {
      const throttled = this._lastTrackThrottled;
      this._lastTrackThrottled = false;
      const gapMs = this.rateLimiter.releasePauseMs(null, { throttled });
      if (gapMs > 0) {
        this._nextReleaseAllowedAt = Math.max(this._nextReleaseAllowedAt, Date.now() + gapMs);
      }
      return;
    }
    if (this._nextJobTimer) {
      return;
    }

    const next = this.queue[0];
    const now = Date.now();
    let gapMs;
    if (this._nextReleaseAllowedAt > now) {
      gapMs = this._nextReleaseAllowedAt - now;
    } else {
      const throttled = this._lastTrackThrottled;
      this._lastTrackThrottled = false;
      gapMs = this.rateLimiter.releasePauseMs(next, { throttled });
      if (gapMs > 0) {
        this._nextReleaseAllowedAt = now + gapMs;
      }
    }

    if (gapMs <= 0) {
      this._nextReleaseAllowedAt = 0;
      this.queue.shift();
      this._start(next);
      return;
    }

    this._emit('release_pause', next, { pauseMs: gapMs });
    this._nextJobTimer = setTimeout(() => {
      this._nextJobTimer = null;
      this._nextReleaseAllowedAt = 0;
      if (this.shuttingDown || this.activeJob) {
        return;
      }
      const job = this.queue.shift();
      if (job) {
        this._start(job);
      }
    }, gapMs);
  }

  _emit(type, job, extra = {}) {
    try {
      this.onEvent({ type, job, ...extra });
    } catch {
      // Event delivery must never break the queue.
    }
  }
}

module.exports = {
  QUALITY_SLOT_MARKER,
  DownloadQueue,
  normalizeDownloadJob,
  executeTrackDownload,
};
