import {
  getQueueState,
  cancelDownload,
  removeCompletedRelease,
  clearCompletedReleases,
  hydrateCompletedReleaseArtists,
  isHistoryReleaseClearable,
  partitionHistoryReleases,
  subscribe,
  applyKnownAlbumQuality,
  applyKnownTrackQuality,
  getKnownQualityKey,
} from '../services/downloadManager.js';
import {
  formatStreamDimensions,
  getTrackQualityBadge,
  formatTrackDuration,
  formatDownloadPercent,
  normalizeDownloadPercent,
  composeTitleWithVersion,
} from '../utils/formatters.js';
import { createBadge, formatQualityBadgeTitle, refreshTrackBadgeWidths } from '../utils/helpers.js';
import { appendArtistEntries, normalizeArtistEntries } from '../utils/artists.js';
import { createReleaseCard } from '../components/albumCard.js';
import { isMixedQualityTracks } from '../services/qualityVerifier.js';

// The cross matches the 16px glyph of the .dl-btn cancel icon the track rows use.
const CLEAR_SVG = `
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
    <line x1="18" y1="6" x2="6" y2="18"></line>
    <line x1="6" y1="6" x2="18" y2="18"></line>
  </svg>
`;

const TRASH_SVG = `
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polyline points="4 6.5 6 6.5 20 6.5"></polyline>
    <path d="M18.5 6.5v12a1.5 1.5 0 0 1-1.5 1.5H7a1.5 1.5 0 0 1-1.5-1.5v-12"></path>
    <path d="M9 6.5V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1.5"></path>
    <line x1="10" y1="10.5" x2="10" y2="16.5"></line>
    <line x1="14" y1="10.5" x2="14" y2="16.5"></line>
  </svg>
`;

const CHECK_SVG = `
  <svg class="dl-done-icon" viewBox="0 0 24 24">
    <polyline points="20 6 9 17 4 12"></polyline>
  </svg>
`;

const CHEVRON_DOWN_SVG = `
  <svg viewBox="0 0 24 24">
    <polyline points="6 9 12 15 18 9"></polyline>
  </svg>
`;

const QUEUED_SVG = `
  <svg class="dl-queued-icon" viewBox="0 0 24 24">
    <circle cx="12" cy="12" r="9"></circle>
    <polyline points="12 7 12 12 15 14"></polyline>
  </svg>
`;

const FAILED_SVG = `
  <svg class="dl-failed-icon" viewBox="0 0 24 24">
    <line x1="18" y1="6" x2="6" y2="18"></line>
    <line x1="6" y1="6" x2="18" y2="18"></line>
  </svg>
`;

// A track that never landed on disk: the warning triangle replaces the green
// check of the downloaded rows in the history of an incomplete release.
const WARNING_SVG = `
  <svg class="dl-warning-icon" viewBox="0 0 24 24">
    <path d="M12 4.1 21.1 19.5H2.9Z"></path>
    <line x1="12" y1="9.9" x2="12" y2="14.1"></line>
    <line x1="12" y1="16.9" x2="12" y2="17"></line>
  </svg>
`;

const PREPARING_SVG = `
  <svg class="dl-preparing-icon" viewBox="0 0 24 24">
    <circle cx="12" cy="12" r="8" stroke-dasharray="34 16"></circle>
  </svg>
`;

let containerEl = null;
let clearBtnEl = null;
let onOpenAlbumCb = null;
let onOpenArtistCb = null;
let unsubscribeManager = null;
let lastRenderedKey = null;

// Preserves accordion expansion state across re-renders
const expandedReleaseIds = new Set();

function isDownloadsViewVisible() {
  const panel = document.getElementById('downloads-view');
  return Boolean(panel && !panel.classList.contains('hidden'));
}

// Returns the release metadata for an active or queued job.
function getReleaseMeta(item) {
  return item?.album || item?.track?.album || null;
}

// Resolves the title shown on active and queued card headers.
function getReleaseDisplayTitle(item) {
  const title = getReleaseMeta(item)?.title;
  return String(title || 'Untitled').trim() || 'Untitled';
}

// Resolves the artist list for a download header.
function getReleaseArtistEntries(item) {
  if (!item) return [];
  const album = getReleaseMeta(item);
  const albumArtists = Array.isArray(album?.artists) ? album.artists : undefined;
  const fallbackName = album?.rawArtistName || album?.artistName || '';
  const fallbackId = album?.artistId || album?.artist?.id || '';
  return normalizeArtistEntries(albumArtists, fallbackName, fallbackId);
}

// Normalizes a release into the exact object consumed by the release card.
function buildReleaseCardAlbum(source = {}) {
  const album = source && typeof source === 'object' ? source : {};
  const directArtistName = typeof album.artist === 'string' ? album.artist.trim() : '';
  const artistName = String(
    album.rawArtistName || album.artistName || directArtistName || ''
  ).trim();
  const artistId = album.artistId || album.artist?.id || '';
  const artists = normalizeArtistEntries(
    Array.isArray(album.artists) ? album.artists : undefined,
    artistName,
    artistId
  );
  const type = album.type || album.rawType || 'ALBUM';
  const title = String(album.title || 'Untitled').trim() || 'Untitled';

  return {
    ...album,
    id: album.id || album.albumId || '',
    albumId: album.albumId || album.id || '',
    title,
    artistName,
    artists,
    artistId,
    version: album.version || album.rawVersion || '',
    coverUrl: album.coverUrl || null,
    type,
    rawType: album.rawType || type,
    mediaTags: Array.isArray(album.mediaTags) ? album.mediaTags : [],
    audioQuality: album.audioQuality || '',
    bitDepth: album.bitDepth || null,
    sampleRate: album.sampleRate || null,
    explicit: Boolean(album.explicit),
  };
}

// Release header data for an active or queued job.
function getReleaseCardAlbum(item) {
  const release = getReleaseMeta(item) || {};
  // The measurements remembered in the download manager are what the badges state.
  return applyKnownAlbumQuality(buildReleaseCardAlbum({
    ...release,
    id: release.id || item?.albumId || '',
    title: getReleaseDisplayTitle(item),
    artists: getReleaseArtistEntries(item),
    coverUrl: release.coverUrl || item?.coverUrl || null,
  }));
}

// Release header data for a completed history entry.
function getCompletedReleaseCardAlbum(release = {}) {
  const tracks = Array.isArray(release.downloadedTracks) ? release.downloadedTracks : [];
  const failedTracks = Array.isArray(release.failedTracks) ? release.failedTracks : [];
  const qualityMixed = release.qualityMixed === true ||
    isMixedQualityTracks(tracks.filter((track) => track?.qualityMeasured === true));
  return buildReleaseCardAlbum({
    id: release.albumId || release.id || '',
    albumId: release.albumId || release.id || '',
    url: release.url || null,
    title: release.title,
    artistName: release.artist,
    artists: release.artists,
    artistId: release.artistId,
    version: release.version,
    coverUrl: release.coverUrl,
    type: release.type,
    rawType: release.rawType,
    mediaTags: release.mediaTags,
    audioQuality: release.audioQuality,
    bitDepth: release.bitDepth,
    sampleRate: release.sampleRate,
    qualityMeasured: Boolean(release.qualityMeasured),
    qualityMixed,
    explicit: release.explicit,
    totalTracks: Number(release.totalTracks) || 0,
    tracks: [...tracks, ...failedTracks],
  });
}

// Expansion key shared across active, queued, and completed cards of the same release.
function getJobExpansionKey(job) {
  return String(job?.albumId || job?.album?.id || job?.id || '');
}

function getHistoryExpansionKey(release) {
  return String(release?.albumId || release?.id || '');
}

// Quality signature of a history entry.
function getHistoryQualityKey(release) {
  const tracks = [
    ...(Array.isArray(release?.downloadedTracks) ? release.downloadedTracks : []),
    ...(Array.isArray(release?.failedTracks) ? release.failedTracks : []),
  ];
  const trackKeys = tracks
    .map((track) => `${track.bitDepth || ''}x${track.sampleRate || ''}${track.qualityMeasured ? 'm' : ''}${track.audioQuality || ''}`)
    .join(',');
  return `${release?.bitDepth || ''}x${release?.sampleRate || ''}${release?.qualityMeasured ? 'm' : ''}${release?.qualityMixed ? 'M' : ''}|${trackKeys}`;
}

// Release id of an active or queued job: the remembered measurement is stored per release, exactly like the release page stores it.
function getJobReleaseId(job) {
  return String(getReleaseMeta(job)?.id || job?.albumId || job?.album?.id || '');
}

// Toggles the expanded track list of an active or queued download job from its chevron.
function toggleActiveJobExpansion(expansionKey) {
  const keyStr = String(expansionKey);
  if (!keyStr) return;
  if (expandedReleaseIds.has(keyStr)) {
    expandedReleaseIds.delete(keyStr);
  } else {
    expandedReleaseIds.add(keyStr);
  }
  renderDownloadsView();
}

function findCompletedReleaseForJob(job, completedReleases) {
  if (!job || !Array.isArray(completedReleases)) return null;
  const albumId = job.albumId || job.album?.id;
  if (!albumId) return null;
  const albumIdStr = String(albumId);
  return (
    completedReleases.find((r) => String(r.albumId || r.id) === albumIdStr) || null
  );
}

function getJobTrackIdsKey(job) {
  return Array.isArray(job?.items)
    ? job.items.map((item) => String(item.trackId)).join(',')
    : '';
}

function getPriorCompletedIdsKey(job, completedRelease) {
  if (!completedRelease || !Array.isArray(completedRelease.downloadedTracks)) {
    return '';
  }
  const jobIds = new Set(
    Array.isArray(job?.items) ? job.items.map((item) => String(item.trackId)) : [],
  );
  return completedRelease.downloadedTracks
    .map((track) => String(track.id))
    .filter((id) => !jobIds.has(id))
    .join(',');
}

let clearBtnBound = false;

export function initDownloadsView({ container, clearBtn, onOpenAlbum, onOpenArtist }) {
  containerEl = container;
  clearBtnEl = clearBtn;
  onOpenAlbumCb = onOpenAlbum;
  onOpenArtistCb = onOpenArtist;

  if (clearBtnEl && !clearBtnBound) {
    clearBtnBound = true;
    clearBtnEl.addEventListener('click', () => {
      const { activeJob, queue = [], completedReleases = [] } = getQueueState();
      for (const rel of completedReleases) {
        if (!isHistoryReleaseClearable(rel)) continue;
        const relAlbumId = String(rel.albumId || rel.id);
        const isLive =
          (activeJob && String(activeJob.albumId || activeJob.album?.id) === relAlbumId) ||
          queue.some((j) => String(j.albumId || j.album?.id) === relAlbumId);
        if (!isLive) {
          expandedReleaseIds.delete(getHistoryExpansionKey(rel));
        }
      }
      clearCompletedReleases();
    });
  }

  if (unsubscribeManager) unsubscribeManager();
  unsubscribeManager = subscribe(() => {
    if (isDownloadsViewVisible()) {
      renderDownloadsView();
    }
  });
}

export function renderDownloadsView() {
  if (!isDownloadsViewVisible()) return;
  if (!containerEl) return;

  const { activeJob, queue = [], completedReleases = [] } = getQueueState();

  // Exclude releases that are currently actively downloading or queued
  const visibleCompleted = completedReleases.filter((release) => {
    const relAlbumId = String(release.albumId || release.id);
    if (activeJob) {
      const activeAlbumId = activeJob.albumId || activeJob.album?.id;
      if (activeAlbumId && String(activeAlbumId) === relAlbumId) {
        return false;
      }
    }
    return !queue.some((j) => {
      const qAlbumId = j.albumId || j.album?.id;
      return qAlbumId && String(qAlbumId) === relAlbumId;
    });
  });

  // Releases that still miss tracks (failed or cancelled mid-release) are filed
  // under their own group: an unfinished download must not sit in "Completed".
  const { completed: completedHistory, incomplete: incompleteHistory } =
    partitionHistoryReleases(visibleCompleted);

  const totalItems = (activeJob ? 1 : 0) + queue.length + visibleCompleted.length;

  // Empty State
  if (totalItems === 0) {
    lastRenderedKey = '';
    if (clearBtnEl) clearBtnEl.classList.add('hidden');

    const empty = document.createElement('div');
    empty.className = 'empty-state downloads-empty-state';
    empty.innerHTML = `
      <svg class="empty-icon downloads-empty-icon" viewBox="0 0 24 24">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
        <polyline points="7 10 12 15 17 10"></polyline>
        <line x1="12" y1="15" x2="12" y2="3"></line>
      </svg>
      <div class="empty-title downloads-empty-title">No Downloads</div>
      <div class="empty-text downloads-empty-text">Click <b>Download</b> on any album or track to start downloading</div>
    `;
    containerEl.innerHTML = '';
    containerEl.appendChild(empty);
    return;
  }

  // Header clear button removes entries without failed tracks (including
  // partial downloads), so it is hidden while history holds only broken entries.
  if (clearBtnEl) {
    const clearableCount = visibleCompleted.filter(isHistoryReleaseClearable).length;
    clearBtnEl.classList.toggle('hidden', clearableCount === 0);
  }

  const activeCompletedRelease = findCompletedReleaseForJob(activeJob, completedReleases);

  const currentKey = [
    activeJob
      ? `active_${activeJob.id}_${getJobTrackIdsKey(activeJob)}_${getPriorCompletedIdsKey(activeJob, activeCompletedRelease)}_${expandedReleaseIds.has(getJobExpansionKey(activeJob)) ? 'open' : 'closed'}_${getKnownQualityKey(getJobReleaseId(activeJob))}`
      : 'none',
    ...queue.map((j) => {
      const qCompleted = findCompletedReleaseForJob(j, completedReleases);
      return `queue_${j.id}_${getJobTrackIdsKey(j)}_${getPriorCompletedIdsKey(j, qCompleted)}_${expandedReleaseIds.has(getJobExpansionKey(j)) ? 'open' : 'closed'}_${getKnownQualityKey(getJobReleaseId(j))}`;
    }),
    ...visibleCompleted.map((r) => {
      const trackArtistCount = [
        ...(Array.isArray(r.downloadedTracks) ? r.downloadedTracks : []),
        ...(Array.isArray(r.failedTracks) ? r.failedTracks : []),
      ].reduce((sum, t) => sum + (Array.isArray(t?.artists) ? t.artists.length : 0), 0);
      return `rel_${r.albumId}_${r.downloadedTracks?.length || 0}_${r.failedTracks?.length || 0}_${r.artists?.length || 0}_${trackArtistCount}_${r.version || ''}_${expandedReleaseIds.has(getHistoryExpansionKey(r)) ? '1' : '0'}_${getHistoryQualityKey(r)}`;
    }),
  ].join('|');

  if (lastRenderedKey === currentKey) {
    if (activeJob) {
      const activeCard = containerEl.querySelector(
        `.download-release-card[data-job-id="${CSS.escape(String(activeJob.id))}"][data-state="downloading"]`,
      );
      if (activeCard) {
        updateActiveCardProgress(activeCard, activeJob, activeCompletedRelease);
        return;
      }
    } else {
      return;
    }
  }

  void hydrateCompletedReleaseArtists();

  const list = document.createElement('div');
  list.className = 'downloads-list';

  // 1. Active Job (Currently Downloading) at the very top
  const inProgressCount = (activeJob ? 1 : 0) + queue.length;
  if (inProgressCount > 0) {
    list.appendChild(createDownloadsSectionHeader('In progress', inProgressCount));
  }

  if (activeJob) {
    list.appendChild(createActiveCard(activeJob, activeCompletedRelease));
  }

  // 2. Queued Jobs
  queue.forEach((item) => {
    list.appendChild(
      createQueuedCard(item, findCompletedReleaseForJob(item, completedReleases)),
    );
  });

  // 3. Incomplete Releases.
  if (incompleteHistory.length > 0) {
    list.appendChild(
      createDownloadsSectionHeader('Incomplete', incompleteHistory.length, 'downloads-section-incomplete'),
    );
  }

  incompleteHistory.forEach((release) => {
    list.appendChild(createHistoryCard(release));
  });

  // 4. Completed Releases (newest on top), separated from in-flight work
  if (completedHistory.length > 0) {
    list.appendChild(createDownloadsSectionHeader('Completed', completedHistory.length));
  }

  completedHistory.forEach((release) => {
    list.appendChild(createHistoryCard(release));
  });

  containerEl.innerHTML = '';
  containerEl.appendChild(list);
  lastRenderedKey = currentKey;
  // Every expanded track list gives its badges the width of the longest label
  // of that list, so the duration and download-button columns line up.
  refreshTrackBadgeWidths(containerEl);
}

// Section label that separates in-flight downloads from completed history.
function createDownloadsSectionHeader(title, count, modifier = '') {
  const header = document.createElement('div');
  header.className = `downloads-section-header${modifier ? ` ${modifier}` : ''}`;

  const titleEl = document.createElement('span');
  titleEl.className = 'downloads-section-title';
  titleEl.textContent = title;

  const countEl = document.createElement('span');
  countEl.className = 'downloads-section-count';
  countEl.textContent = String(count);

  header.appendChild(titleEl);
  header.appendChild(countEl);
  return header;
}

// Rebuilds a minimal track object from a prepared job item.
function buildTrackFromJobItem(item, index, job) {
  const payload = item?.payload && typeof item.payload === 'object' ? item.payload : {};
  const album = job?.album || job?.track?.album || null;
  const trackId = item?.trackId ?? payload.trackId ?? `job_track_${index + 1}`;
  return {
    id: trackId,
    title: payload.trackTitle || job?.title || 'Unknown Track',
    artistName: payload.artistName || job?.artist || album?.artistName || '',
    artists: Array.isArray(payload.artistNames)
      ? payload.artistNames
      : (Array.isArray(album?.artists) ? album.artists : []),
    trackNumber: payload.trackNumber ?? index + 1,
    volumeNumber: payload.discNumber ?? 1,
    duration: payload.duration ?? null,
    mediaTags: Array.isArray(payload.mediaTags) ? payload.mediaTags : [],
    audioQuality: payload.audioQuality || album?.audioQuality || '',
    bitDepth: payload.bitDepth ?? album?.bitDepth ?? null,
    sampleRate: payload.sampleRate ?? album?.sampleRate ?? null,
    album,
  };
}

// Resolves the tracks of a job in queue order.
function getJobTracks(job, completedRelease = null) {
  if (!job) return [];

  let jobTracks = [];
  if (Array.isArray(job.items) && job.items.length > 0) {
    const albumTracks = Array.isArray(job.album?.tracks) ? job.album.tracks : [];
    jobTracks = job.items.map((item, index) => {
      let track = item?.track || null;
      if (!track && albumTracks.length > 0) {
        track = albumTracks.find((candidate) => String(candidate.id) === String(item?.trackId)) || null;
      }
      if (!track && job.track && String(job.track.id) === String(item?.trackId)) {
        track = job.track;
      }
      if (!track) {
        track = buildTrackFromJobItem(item, index, job);
      }
      return {
        ...track,
        id: track.id ?? item?.trackId,
        trackNumber: track.trackNumber ?? index + 1,
      };
    });
  } else if (Array.isArray(job.album?.tracks) && job.album.tracks.length > 0) {
    jobTracks = job.album.tracks;
  } else if (job.track) {
    jobTracks = [job.track];
  }

  if (completedRelease && Array.isArray(completedRelease.downloadedTracks) && completedRelease.downloadedTracks.length > 0) {
    const jobTrackIdSet = new Set(jobTracks.map((track) => String(track.id)));
    const priorTracks = completedRelease.downloadedTracks.filter(
      (track) => !jobTrackIdSet.has(String(track.id)),
    );
    if (priorTracks.length > 0) {
      return [...priorTracks, ...jobTracks].sort((a, b) => {
        const volDiff = (Number(a.volumeNumber) || 1) - (Number(b.volumeNumber) || 1);
        if (volDiff !== 0) return volDiff;
        return (Number(a.trackNumber) || 0) - (Number(b.trackNumber) || 0);
      });
    }
  }

  return jobTracks;
}

// Derives the live state of one track inside an active or queued download job.
function getActiveTrackStatus(job, trackId, completedRelease = null) {
  const idStr = String(trackId);
  const completedIds = job?.progress?.completedTrackIds;
  const isCompletedInJob = completedIds instanceof Set
    ? completedIds.has(idStr)
    : Array.isArray(completedIds) && completedIds.some((id) => String(id) === idStr);

  if (isCompletedInJob) {
    return { state: 'completed', percent: 100, label: 'Downloaded' };
  }

  const failedTracks = Array.isArray(job?.failedTracks) ? job.failedTracks : [];
  const failedEntry = failedTracks.find((entry) => String(entry?.trackId) === idStr);
  if (failedEntry) {
    // Policy skips (lossy-only or preview-only tracks) never produced a file, so
    // the row says "Skipped" instead of pretending the download broke.
    const isSkip =
      failedEntry.code === 'LOSSY_STREAM_DISABLED' || failedEntry.code === 'PREVIEW_ONLY';
    return {
      state: 'failed',
      percent: 0,
      label: isSkip ? 'Skipped' : 'Failed',
      reason: failedEntry.error || '',
    };
  }

  const items = Array.isArray(job?.items) ? job.items : [];
  const isInJobItems = items.length > 0
    ? items.some((item) => String(item?.trackId ?? '') === idStr)
    : String(job?.track?.id ?? '') === idStr;

  if (isInJobItems) {
    const isJobActive = job?.status !== 'queued';
    if (isJobActive) {
      const currentTrackId = String(job?.progress?.currentTrackId ?? '');
      // Before `track_started` arrives, a single-track job has no current track id.
      const isOnlyTrack =
        items.length === 1 && String(items[0]?.trackId ?? '') === idStr;
      const isCurrentTrack = currentTrackId === idStr || (!currentTrackId && isOnlyTrack);

      if (isCurrentTrack) {
        // A track that failed and waits for its retry pass is not being fetched
        // right now: its row says so instead of showing a stale bar.
        if (job?.progress?.currentTrackState === 'pending') {
          return { state: 'pending', percent: 0, label: 'Waiting' };
        }
        const percent = normalizeDownloadPercent(job?.progress?.currentTrackPercent);
        // A snapshot may omit `currentTrackState`; a non-zero per-track percentage
        // still proves that bytes are flowing.
        if (job?.progress?.currentTrackState === 'downloading' || percent > 0) {
          return { state: 'downloading', percent, label: 'Downloading' };
        }
        return { state: 'preparing', percent: 0, label: 'Preparing stream' };
      }

      // A job that runs two tracks at once keeps a percentage per track, so the
      // row that is not the focused one still shows its own bar.
      const activeIds = Array.isArray(job?.progress?.activeTrackIds)
        ? job.progress.activeTrackIds
        : [];
      if (activeIds.some((id) => String(id) === idStr)) {
        const trackPercent = normalizeDownloadPercent(job?.progress?.trackPercents?.[idStr]);
        if (trackPercent > 0) {
          return { state: 'downloading', percent: trackPercent, label: 'Downloading' };
        }
        return { state: 'preparing', percent: 0, label: 'Preparing stream' };
      }
    }
    return { state: 'pending', percent: 0, label: 'Waiting' };
  }

  const isPreviouslyCompleted = Array.isArray(completedRelease?.downloadedTracks) &&
    completedRelease.downloadedTracks.some((track) => String(track.id) === idStr);
  if (isPreviouslyCompleted) {
    return { state: 'completed', percent: 100, label: 'Downloaded' };
  }

  return { state: 'pending', percent: 0, label: 'Waiting' };
}

// Updates the compact per-track action button without rebuilding its parent row on every progress tick.
function updateTrackStateButton(btn, status) {
  if (!btn) return;

  const stateClass = {
    completed: 'completed',
    downloading: 'downloading',
    preparing: 'preparing',
    pending: 'queued',
    failed: 'failed',
    warning: 'warning',
  }[status.state] || 'queued';

  if (btn.dataset.trackState !== status.state) {
    btn.className = `dl-btn track-dl-btn download-track-state-btn ${stateClass}`.trim();
    btn.dataset.trackState = status.state;
    if (status.state === 'completed') {
      btn.innerHTML = CHECK_SVG;
    } else if (status.state === 'downloading') {
      const percentEl = document.createElement('span');
      percentEl.className = 'dl-btn-percent';
      percentEl.textContent = formatDownloadPercent(status.percent);
      btn.textContent = '';
      btn.appendChild(percentEl);
    } else if (status.state === 'preparing') {
      btn.innerHTML = PREPARING_SVG;
    } else if (status.state === 'failed') {
      btn.innerHTML = FAILED_SVG;
    } else if (status.state === 'warning') {
      btn.innerHTML = WARNING_SVG;
    } else {
      btn.innerHTML = QUEUED_SVG;
    }
  } else if (status.state === 'downloading') {
    const percentEl = btn.querySelector('.dl-btn-percent');
    if (percentEl) percentEl.textContent = formatDownloadPercent(status.percent);
  }

  const title = status.state === 'downloading'
    ? `Downloading (${formatDownloadPercent(status.percent)})`
    : status.reason
      ? `${status.label}: ${status.reason}`
      : status.label;
  btn.setAttribute('title', title);
  btn.setAttribute('aria-label', title);
}

function createTrackStateButton(status) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.disabled = true;
  btn.tabIndex = -1;
  btn.className = 'dl-btn track-dl-btn download-track-state-btn';
  updateTrackStateButton(btn, status);
  return btn;
}

// Updates an expanded active track row in place.
function updateActiveTrackRow(row, status) {
  if (!row) return;

  row.classList.remove(
    'download-track-completed',
    'download-track-downloading',
    'download-track-preparing',
    'download-track-pending',
    'download-track-failed',
  );
  row.classList.add(`download-track-${status.state}`);
  row.dataset.trackState = status.state;

  updateTrackStateButton(row.querySelector('.download-track-state-btn'), status);
}

// Groups download track entries by their volume number, keeping the original order inside each disc.
function groupEntriesByVolume(entries, getTrack) {
  const groups = new Map();
  for (const entry of entries) {
    const track = getTrack(entry);
    const volume = Math.max(1, Math.round(Number(track?.volumeNumber) || 1));
    if (!groups.has(volume)) groups.set(volume, []);
    groups.get(volume).push(entry);
  }
  return Array.from(groups.entries())
    .sort(([a], [b]) => a - b)
    .map(([volume, volumeEntries]) => ({ volume, entries: volumeEntries }));
}

// Appends track rows to a downloads tracklist.
function appendDownloadTrackGroups(
  container,
  entries,
  { numberOfVolumes = 1, getTrack = (entry) => entry, createRow },
) {
  if (entries.length === 0) return;

  const groups = groupEntriesByVolume(entries, getTrack);
  const multiVolume = numberOfVolumes > 1 || groups.length > 1;

  if (!multiVolume) {
    entries.forEach((entry) => container.appendChild(createRow(entry)));
    return;
  }

  container.classList.add('download-tracks-multi-volume');

  groups.forEach(({ volume, entries: volumeEntries }) => {
    const groupEl = document.createElement('div');
    groupEl.className = 'tracklist-card download-volume-group';

    const headerEl = document.createElement('div');
    headerEl.className = 'volume-header';
    headerEl.textContent = `Disc ${volume}`;
    groupEl.appendChild(headerEl);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'tracklist-body';
    volumeEntries.forEach((entry) => bodyEl.appendChild(createRow(entry)));
    groupEl.appendChild(bodyEl);

    container.appendChild(groupEl);
  });
}

// Mirrors a release-page track row.
function createDownloadTrackRow(track, options = {}) {
  const {
    fallbackArtist = '',
    mediaTags = [],
    audioQuality = '',
    bitDepth = null,
    sampleRate = null,
    actionEl = null,
    progressState = null,
  } = options;

  const row = document.createElement('div');
  row.className = 'track-row';
  row.dataset.trackId = String(track.id);
  if (progressState) {
    row.classList.add('download-track-row', `download-track-${progressState.state}`);
    row.dataset.trackState = progressState.state;
  }

  const trackNum = track.trackNumber || 1;
  const numEl = document.createElement('div');
  numEl.className = 'track-num';
  numEl.textContent = String(trackNum);

  const trackMain = document.createElement('div');
  trackMain.className = 'track-main';

  const titleLine = document.createElement('div');
  titleLine.className = 'track-title-line';

  if (track.explicit) {
    const expBadge = document.createElement('span');
    expBadge.className = 'explicit-mini';
    expBadge.textContent = 'E';
    titleLine.appendChild(expBadge);
  }

  const titleEl = document.createElement('span');
  titleEl.className = 'track-title';
  titleEl.textContent = composeTitleWithVersion(
    track.title || 'Untitled',
    track.version ?? track.rawVersion,
  ).trim();
  // Full title in the tooltip: the one-line row ellipsizes long names.
  titleEl.title = titleEl.textContent;
  titleLine.appendChild(titleEl);

  trackMain.appendChild(titleLine);

  const trackArtistEntries = normalizeArtistEntries(
    track.artists,
    track.artistName || fallbackArtist,
    track.artistId,
  );
  if (trackArtistEntries.length > 0) {
    const artistEl = document.createElement('div');
    artistEl.className = 'track-artist track-subline';
    artistEl.dataset.trackId = String(track.id);
    appendArtistEntries(artistEl, trackArtistEntries, {
      itemClass: 'track-artist-item',
      clickableTitle: 'Open artist',
      onArtistClick: (id) => {
        if (typeof onOpenArtistCb === 'function') {
          onOpenArtistCb(String(id));
        }
      },
    });
    trackMain.appendChild(artistEl);
  }

  const rawTrackQuality = String(track.audioQuality || '').trim().toUpperCase();
  const isLossyTrack = rawTrackQuality === 'HIGH' || rawTrackQuality === 'LOW';
  const trackForBadge = {
    ...track,
    mediaTags: isLossyTrack
      ? []
      : ((Array.isArray(track.mediaTags) && track.mediaTags.length > 0) ? track.mediaTags : mediaTags),
    audioQuality: track.audioQuality || audioQuality,
    bitDepth: isLossyTrack ? null : (track.bitDepth || bitDepth),
    sampleRate: isLossyTrack ? null : (track.sampleRate || sampleRate),
  };
  applyKnownTrackQuality(trackForBadge);
  const trackBadge = getTrackQualityBadge(trackForBadge);
  const badgesCol = document.createElement('div');
  badgesCol.className = 'track-badges';
  if (trackBadge?.label) {
    const badgeEl = createBadge(trackBadge.label, trackBadge.cls);
    if (trackForBadge.qualityMeasured === true) {
      const dims = formatStreamDimensions(trackForBadge);
      const title = formatQualityBadgeTitle(dims);
      if (title) badgeEl.setAttribute('title', title);
    }
    badgesCol.appendChild(badgeEl);
  }

  const durEl = document.createElement('div');
  durEl.className = 'track-duration';
  durEl.textContent = formatTrackDuration(track.duration);

  const action = actionEl instanceof HTMLElement
    ? actionEl
    : createTrackStateButton({ state: 'completed', percent: 100, label: 'Downloaded' });

  row.appendChild(numEl);
  row.appendChild(trackMain);
  row.appendChild(durEl);
  row.appendChild(badgesCol);
  row.appendChild(action);

  return row;
}

// Builds the expandable track list for an active or queued job.
function createActiveTracksList(job, tracks, completedRelease = null) {
  const releaseMeta = job.album || job.track?.album || {};
  const releaseArtist = String(job.artist || releaseMeta.artistName || '').trim();
  const fallbackTrackArtist = /^(various artists|unknown artist)$/i.test(releaseArtist)
    ? ''
    : releaseArtist;
  const albumMediaTags = Array.isArray(job.album?.mediaTags) ? job.album.mediaTags : [];
  const trackMediaTags = Array.isArray(job.track?.mediaTags) ? job.track.mediaTags : [];
  const mediaTags = albumMediaTags.length > 0 ? albumMediaTags : trackMediaTags;
  const numberOfVolumes = Number(releaseMeta.numberOfVolumes)
    || Number(completedRelease?.numberOfVolumes)
    || Math.max(1, ...tracks.map((track) => Number(track.volumeNumber) || 1));

  const tracksContainer = document.createElement('div');
  tracksContainer.className = 'download-release-tracks-list download-active-tracks-list';

  if (tracks.length === 0) {
    const emptyState = document.createElement('div');
    emptyState.className = 'download-active-tracks-empty';
    emptyState.textContent = 'Track list is not available yet';
    tracksContainer.appendChild(emptyState);
  }

  const singleJobTrack = tracks.length === 1 ? job.track : null;
  appendDownloadTrackGroups(tracksContainer, tracks, {
    numberOfVolumes,
    createRow: (track) => {
      const status = getActiveTrackStatus(job, track.id, completedRelease);
      return createDownloadTrackRow(track, {
        fallbackArtist: fallbackTrackArtist,
        mediaTags,
        audioQuality: releaseMeta.audioQuality || singleJobTrack?.audioQuality || completedRelease?.audioQuality || '',
        bitDepth: releaseMeta.bitDepth || singleJobTrack?.bitDepth || completedRelease?.bitDepth || null,
        sampleRate: releaseMeta.sampleRate || singleJobTrack?.sampleRate || completedRelease?.sampleRate || null,
        actionEl: createTrackStateButton(status),
        progressState: status,
      });
    },
  });

  return tracksContainer;
}

function getActiveDownloadStatusTitle(job) {
  return `Downloading (${formatDownloadPercent(job?.progress?.percent)}) • Click to cancel`;
}

// Refreshes the active card percentage and, when expanded, every per-track status row in place.
function updateActiveCardProgress(card, job, completedRelease = null) {
  if (!card || !job) return;

  const progressBtn = card.querySelector('.download-active-progress-btn');
  if (progressBtn) {
    const percentLabel = formatDownloadPercent(job.progress?.percent);
    const percentEl = progressBtn.querySelector('.download-active-percent');
    if (percentEl) {
      percentEl.textContent = percentLabel;
    }
    const title = getActiveDownloadStatusTitle(job);
    progressBtn.setAttribute('title', title);
    progressBtn.setAttribute('aria-label', title);
  }

  const tracksList = card.querySelector('.download-active-tracks-list');
  if (tracksList) {
    tracksList.querySelectorAll('.download-track-row').forEach((row) => {
      updateActiveTrackRow(row, getActiveTrackStatus(job, row.dataset.trackId, completedRelease));
    });
  }
}

function createActiveCard(item, completedRelease = null) {
  const jobIdStr = String(item.id);
  const expansionKey = getJobExpansionKey(item);
  const jobTracks = getJobTracks(item, completedRelease);
  // Main normalizes every job to `album` or `track`, so each active download gets an expandable track list.
  const isExpanded = expandedReleaseIds.has(expansionKey);
  const trackListId = `download-active-tracks-${jobIdStr}`;

  const card = document.createElement('div');
  card.className = `download-release-card${isExpanded ? ' is-expanded' : ''}`;
  card.dataset.jobId = item.id;
  card.dataset.state = 'downloading';

  const releaseAlbum = getReleaseCardAlbum(item);
  const targetAlbumId = releaseAlbum.id || item.albumId || '';

  const progressPercent = formatDownloadPercent(item.progress?.percent);
  const progressTitle = getActiveDownloadStatusTitle(item);

  // The chevron is the only expansion control; the card header stays passive.
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'btn-dir btn-dir-browse download-release-toggle-btn';
  toggleBtn.setAttribute('title', isExpanded ? 'Collapse tracks' : 'Expand tracks');
  toggleBtn.setAttribute('aria-label', isExpanded ? 'Collapse tracks' : 'Expand tracks');
  toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
  if (isExpanded) toggleBtn.setAttribute('aria-controls', trackListId);
  toggleBtn.innerHTML = CHEVRON_DOWN_SVG;
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleActiveJobExpansion(expansionKey);
  });

  const headerCard = createReleaseCard(releaseAlbum, {
    variant: 'downloads',
    onTitleClick: (id) => {
      if (typeof onOpenAlbumCb === 'function') onOpenAlbumCb(String(id), releaseAlbum);
    },
    onArtistClick: (id) => {
      if (typeof onOpenArtistCb === 'function') {
        onOpenArtistCb(String(id));
      }
    },
    extraActions: [toggleBtn],
  });

  // The cancel control carries the release download percentage: it is visible
  // at rest and turns into the destructive icon on hover.
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className =
    'btn-dir download-release-clear-btn download-release-cancel-btn download-active-progress-btn';
  cancelBtn.setAttribute('title', progressTitle);
  cancelBtn.setAttribute('aria-label', progressTitle);
  cancelBtn.innerHTML = CLEAR_SVG;
  const percentSpan = document.createElement('span');
  percentSpan.className = 'download-active-percent';
  percentSpan.textContent = progressPercent;
  cancelBtn.prepend(percentSpan);
  cancelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    cancelDownload(item.id);
  });
  headerCard.appendChild(cancelBtn);

  card.dataset.albumId = String(targetAlbumId);
  card.appendChild(headerCard);

  if (isExpanded) {
    const tracksList = createActiveTracksList(item, jobTracks, completedRelease);
    tracksList.id = trackListId;
    card.appendChild(tracksList);
  }

  return card;
}

function createQueuedCard(item, completedRelease = null) {
  const jobIdStr = String(item.id);
  const expansionKey = getJobExpansionKey(item);
  const jobTracks = getJobTracks(item, completedRelease);
  const isExpanded = expandedReleaseIds.has(expansionKey);
  const trackListId = `download-queued-tracks-${jobIdStr}`;

  const card = document.createElement('div');
  card.className = `download-release-card download-release-card-queued${isExpanded ? ' is-expanded' : ''}`;
  card.dataset.jobId = item.id;
  card.dataset.state = 'queued';

  const releaseAlbum = getReleaseCardAlbum(item);
  const targetAlbumId = releaseAlbum.id || item.albumId || '';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'btn-dir btn-dir-browse download-release-toggle-btn';
  toggleBtn.setAttribute('title', isExpanded ? 'Collapse tracks' : 'Expand tracks');
  toggleBtn.setAttribute('aria-label', isExpanded ? 'Collapse tracks' : 'Expand tracks');
  toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
  if (isExpanded) toggleBtn.setAttribute('aria-controls', trackListId);
  toggleBtn.innerHTML = CHEVRON_DOWN_SVG;
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleActiveJobExpansion(expansionKey);
  });

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.className =
    'btn-dir btn-dir-clear download-release-clear-btn download-queued-remove-btn';
  removeBtn.setAttribute('title', 'Remove from queue');
  removeBtn.setAttribute('aria-label', 'Remove from queue');
  removeBtn.innerHTML = CLEAR_SVG;
  removeBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    cancelDownload(item.id);
  });

  const headerCard = createReleaseCard(releaseAlbum, {
    variant: 'downloads',
    onTitleClick: (id) => {
      if (typeof onOpenAlbumCb === 'function') onOpenAlbumCb(String(id), releaseAlbum);
    },
    onArtistClick: (id) => {
      if (typeof onOpenArtistCb === 'function') {
        onOpenArtistCb(String(id));
      }
    },
    extraActions: [toggleBtn],
  });
  headerCard.appendChild(removeBtn);

  card.dataset.albumId = String(targetAlbumId);
  card.appendChild(headerCard);

  if (isExpanded) {
    const tracksList = createActiveTracksList(item, jobTracks, completedRelease);
    tracksList.id = trackListId;
    card.appendChild(tracksList);
  }

  return card;
}

// Policy skips (lossy/preview) show "Skipped" instead of "Failed".
function getHistoryFailedTrackStatus(failedTrack = {}) {
  const isSkip =
    failedTrack.code === 'LOSSY_STREAM_DISABLED' || failedTrack.code === 'PREVIEW_ONLY';
  return {
    state: 'warning',
    percent: 0,
    label: isSkip ? 'Skipped' : 'Failed',
    reason: failedTrack.error || '',
  };
}

function createHistoryCard(release) {
  const albumIdStr = String(release.albumId);
  const expansionKey = getHistoryExpansionKey(release);
  const downloadedTracks = Array.isArray(release.downloadedTracks) ? release.downloadedTracks : [];
  const failedTracks = Array.isArray(release.failedTracks) ? release.failedTracks : [];
  const hasFailures = failedTracks.length > 0;
  const isExpanded = expandedReleaseIds.has(expansionKey);
  // A history entry may have no per-track artists; fall back to the release
  // artist unless it is a generic placeholder that would be misleading.
  const releaseArtist = String(release.artist || '').trim();
  const fallbackTrackArtist = /^(various artists|unknown artist)$/i.test(releaseArtist)
    ? ''
    : releaseArtist;

  const card = document.createElement('div');
  card.className = `download-release-card${isExpanded ? ' is-expanded' : ''}`;
  card.dataset.albumId = albumIdStr;
  card.dataset.state = hasFailures ? 'incomplete' : 'completed';

  function toggleAccordion() {
    if (expandedReleaseIds.has(expansionKey)) {
      expandedReleaseIds.delete(expansionKey);
    } else {
      expandedReleaseIds.add(expansionKey);
    }
    renderDownloadsView();
  }

  // Download result is conveyed by the completed history section itself.
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'btn-dir download-release-clear-btn download-history-remove-btn';
  clearBtn.setAttribute('title', 'Remove from history');
  clearBtn.setAttribute('aria-label', 'Remove from history');
  clearBtn.innerHTML = TRASH_SVG;
  clearBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    expandedReleaseIds.delete(expansionKey);
    removeCompletedRelease(albumIdStr);
  });

  const trackListId = `download-history-tracks-${albumIdStr}`;

  // The chevron is the only expansion control; the card header stays passive.
  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'btn-dir btn-dir-browse download-release-toggle-btn';
  toggleBtn.setAttribute('title', isExpanded ? 'Collapse tracks' : 'Expand tracks');
  toggleBtn.setAttribute('aria-label', isExpanded ? 'Collapse tracks' : 'Expand tracks');
  toggleBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
  if (isExpanded) toggleBtn.setAttribute('aria-controls', trackListId);
  toggleBtn.innerHTML = CHEVRON_DOWN_SVG;
  toggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAccordion();
  });

  // Reuse the release header card without facts and without the download button.
  const headerReleaseAlbum = getCompletedReleaseCardAlbum(release);
  const headerCard = createReleaseCard(headerReleaseAlbum, {
    variant: 'downloads',
    onTitleClick: (id) => {
      if (typeof onOpenAlbumCb === 'function') {
        onOpenAlbumCb(String(id), headerReleaseAlbum);
      }
    },
    onArtistClick: (id) => {
      if (typeof onOpenArtistCb === 'function') {
        onOpenArtistCb(String(id));
      }
    },
    extraActions: [toggleBtn],
  });
  // Clear/remove button sits at the top-right corner; expand/collapse toggle
  // sits at the bottom-right corner.
  headerCard.appendChild(clearBtn);
  card.appendChild(headerCard);

  // Accordion track list (if expanded)
  if (isExpanded && (downloadedTracks.length > 0 || failedTracks.length > 0)) {
    const tracksContainer = document.createElement('div');
    tracksContainer.className = 'download-release-tracks-list';
    tracksContainer.id = trackListId;

    // Downloaded and failed tracks share one list in release order: the gaps sit
    // exactly where the track belongs, marked by the warning triangle.
    const historyRows = [
      ...downloadedTracks.map((track) => ({ track, failed: null })),
      ...failedTracks.map((track) => ({ track, failed: track })),
    ].sort((a, b) => {
      const volumeDiff = (Number(a.track?.volumeNumber) || 1) - (Number(b.track?.volumeNumber) || 1);
      if (volumeDiff !== 0) return volumeDiff;
      return (Number(a.track?.trackNumber) || 0) - (Number(b.track?.trackNumber) || 0);
    });

    const historyVolumeCount = Math.max(
      Number(release.numberOfVolumes) || 1,
      ...historyRows.map(({ track }) => Number(track?.volumeNumber) || 1),
    );
    appendDownloadTrackGroups(tracksContainer, historyRows, {
      numberOfVolumes: historyVolumeCount,
      getTrack: (entry) => entry.track,
      createRow: ({ track, failed }) => {
        const status = failed ? getHistoryFailedTrackStatus(failed) : null;
        return createDownloadTrackRow(track, {
          fallbackArtist: fallbackTrackArtist,
          mediaTags: Array.isArray(release.mediaTags) ? release.mediaTags : [],
          audioQuality: release.audioQuality || '',
          bitDepth: release.bitDepth || null,
          sampleRate: release.sampleRate || null,
          actionEl: status ? createTrackStateButton(status) : null,
          progressState: status ? { state: 'failed' } : null,
        });
      },
    });

    card.appendChild(tracksContainer);
  }

  return card;
}
