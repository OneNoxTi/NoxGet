import {
  enqueueAlbum,
  enqueueTrack,
  cancelDownload,
  getAlbumStatus,
  getTrackStatus,
  isAlbumDownloadPending,
  buildDownloadJobId,
  subscribe,
} from '../services/downloadManager.js';
import { formatDownloadPercent } from '../utils/formatters.js';
import { extractIpcErrorMessage, showToast } from '../utils/helpers.js';

const SVGS = {
  download: `
    <svg class="dl-icon" viewBox="0 0 24 24">
      <line x1="12" y1="5" x2="12" y2="19"></line>
      <polyline points="19 12 12 19 5 12"></polyline>
    </svg>
  `,
  queued: `<svg class="dl-queued-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg><svg class="dl-cancel-icon" viewBox="0 0 24 24"><line x1="17" y1="7" x2="7" y2="17"></line><line x1="7" y1="7" x2="17" y2="17"></line></svg>`,
  preparing: `<svg class="dl-preparing-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" stroke-dasharray="34 16"></circle></svg><svg class="dl-cancel-icon" viewBox="0 0 24 24"><line x1="17" y1="7" x2="7" y2="17"></line><line x1="7" y1="7" x2="17" y2="17"></line></svg>`,
  cancel: `<svg class="dl-cancel-icon" viewBox="0 0 24 24"><line x1="17" y1="7" x2="7" y2="17"></line><line x1="7" y1="7" x2="17" y2="17"></line></svg>`,
  completed: `
    <svg class="dl-done-icon" viewBox="0 0 24 24">
      <polyline points="20 6 9 17 4 12"></polyline>
    </svg>
  `,
};

// Single shared subscription prevents accumulating detached button closures while browsing.
const liveButtons = new Set();
let sharedUnsubscribe = null;

function pruneAndNotifyButtons() {
  for (const entry of liveButtons) {
    if (entry.btn.isConnected) {
      entry.hasBeenConnected = true;
      entry.updateUI();
    } else if (entry.hasBeenConnected || entry.initialized) {
      liveButtons.delete(entry);
    }
  }
  if (liveButtons.size === 0 && typeof sharedUnsubscribe === 'function') {
    sharedUnsubscribe();
    sharedUnsubscribe = null;
  }
}

function registerButtonEntry(entry) {
  for (const existing of liveButtons) {
    if (!existing.btn.isConnected && (existing.hasBeenConnected || existing.initialized)) {
      liveButtons.delete(existing);
    }
  }
  liveButtons.add(entry);
  if (!sharedUnsubscribe) {
    sharedUnsubscribe = subscribe(pruneAndNotifyButtons);
  }
}

export function createDownloadButton({
  type = 'album',
  album = null,
  track = null,
  className = '',
}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `dl-btn ${className}`.trim();

  const albumIdStr =
    album?.id != null ? String(album.id) : (album?.albumId != null ? String(album.albumId) : null);
  const trackIdStr = track?.id != null ? String(track.id) : null;

  if (trackIdStr) btn.dataset.trackId = trackIdStr;
  if (albumIdStr) btn.dataset.albumId = albumIdStr;

  // Starts null so the first renderState() always paints the initial icon.
  let currentVisualState = null;
  let isQueuing = false;
  // Incremented on cancel so an aborted enqueue cannot clear a newer attempt's spinner.
  let pendingRunId = 0;

  const setButtonTitle = (value) => {
    if (btn.getAttribute('title') !== value) {
      btn.setAttribute('title', value);
    }
    if (btn.getAttribute('aria-label') !== value) {
      btn.setAttribute('aria-label', value);
    }
  };

  function renderState() {
    const isPending = isQueuing || (type === 'album' && albumIdStr && isAlbumDownloadPending(albumIdStr));
    if (isPending) {
      if (currentVisualState !== 'pending') {
        currentVisualState = 'pending';
        btn.classList.remove('completed', 'downloading', 'queued', 'preparing');
        btn.classList.add('preparing');
        btn.innerHTML = SVGS.preparing;
      }
      setButtonTitle('Preparing download • Click to cancel');
      return;
    }

    const statusInfo = type === 'album'
      ? getAlbumStatus(albumIdStr)
      : getTrackStatus(trackIdStr, albumIdStr);

    const { status, percent = 0, position } = statusInfo;

    if (status === 'completed') {
      if (currentVisualState !== 'completed') {
        currentVisualState = 'completed';
        btn.classList.remove('downloading', 'queued', 'preparing');
        btn.classList.add('completed');
        btn.innerHTML = SVGS.completed;
      }
      setButtonTitle('Downloaded');
      return;
    }

    if (status === 'downloading') {
      // Keep showing the overall percentage across tracks once bytes have arrived.
      const hasOverallProgress = Number(percent) > 0;
      // A track that failed and waits for its retry holds no percentage yet, so
      // the button keeps its spinner instead of stating 0% of the release.
      const isWaitingForRetry = statusInfo.currentTrackState === 'pending';
      const isPreparing =
        !hasOverallProgress &&
        (isWaitingForRetry ||
          statusInfo.currentTrackState === 'preparing' ||
          !statusInfo.currentTrackState);

      if (isPreparing) {
        if (currentVisualState !== 'preparing') {
          currentVisualState = 'preparing';
          btn.classList.remove('completed', 'queued', 'downloading');
          btn.classList.add('preparing');
          btn.innerHTML = SVGS.preparing;
        }
        setButtonTitle('Preparing download • Click to cancel');
        return;
      }

      const percentLabel = formatDownloadPercent(percent);
      const title = `Downloading (${percentLabel}) • Click to cancel`;

      if (currentVisualState === 'downloading') {
        const percentEl = btn.querySelector('.dl-btn-percent');
        if (percentEl && percentEl.textContent !== percentLabel) {
          percentEl.textContent = percentLabel;
        }
        setButtonTitle(title);
        return;
      }
      currentVisualState = 'downloading';
      btn.classList.remove('completed', 'queued', 'preparing');
      btn.classList.add('downloading');
      btn.innerHTML = SVGS.cancel;
      const percentEl = document.createElement('span');
      percentEl.className = 'dl-btn-percent';
      percentEl.textContent = percentLabel;
      btn.prepend(percentEl);
      setButtonTitle(title);
    } else if (status === 'queued') {
      const posText = position ? ` (#${position})` : '';
      if (currentVisualState !== 'queued') {
        currentVisualState = 'queued';
        btn.classList.remove('completed', 'downloading', 'preparing');
        btn.classList.add('queued');
        btn.innerHTML = SVGS.queued;
      }
      setButtonTitle(`In queue${posText} • Click to cancel`);
    } else {
      if (currentVisualState !== 'idle') {
        currentVisualState = 'idle';
        btn.classList.remove('completed', 'downloading', 'queued', 'preparing');
        btn.innerHTML = SVGS.download;
      }
      setButtonTitle(
        type === 'album'
          ? 'Download album (Ctrl+click to choose folder)'
          : 'Download track (Ctrl+click to choose folder)',
      );
    }
  }

  function updateUI() {
    renderState();
  }

  btn.addEventListener('click', async (e) => {
    e.stopPropagation();

    const pendingJobId = buildDownloadJobId({
      type,
      albumId: albumIdStr,
      trackId: trackIdStr,
    });

    if (isQueuing || (type === 'album' && albumIdStr && isAlbumDownloadPending(albumIdStr))) {
      pendingRunId += 1;
      isQueuing = false;
      cancelDownload(pendingJobId);
      updateUI();
      return;
    }

    const statusInfo = type === 'album'
      ? getAlbumStatus(albumIdStr)
      : getTrackStatus(trackIdStr, albumIdStr);

    if (statusInfo.status === 'downloading' || statusInfo.status === 'queued') {
      if (type === 'track' && statusInfo.status === 'queued' && statusInfo.jobId && trackIdStr) {
        cancelDownload(`track_item:${statusInfo.jobId}:${trackIdStr}`);
      } else {
        const targetJobId = statusInfo.jobId || pendingJobId;
        cancelDownload(targetJobId);
      }
      updateUI();
      return;
    }

    const forcePrompt = Boolean(e.ctrlKey || e.metaKey);

    const runId = pendingRunId + 1;
    pendingRunId = runId;
    isQueuing = true;
    updateUI();
    try {
      if (type === 'album') {
        await enqueueAlbum(album, null, { forcePrompt });
      } else {
        await enqueueTrack(track, album, { forcePrompt });
      }
    } catch (err) {
      showToast(extractIpcErrorMessage(err, 'Failed to start download'), 4000, { isError: true });
    } finally {
      if (runId === pendingRunId) {
        isQueuing = false;
        updateUI();
      }
    }
  });

  const entry = {
    btn,
    hasBeenConnected: false,
    initialized: false,
    updateUI,
  };
  setTimeout(() => {
    entry.initialized = true;
  }, 0);
  registerButtonEntry(entry);

  updateUI();

  return btn;
}
