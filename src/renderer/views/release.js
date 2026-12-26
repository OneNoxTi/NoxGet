import {
  formatStreamDimensions,
  formatTrackDuration,
  getAlbumQualityBadge,
  getTrackQualityBadge,
  composeTitleWithVersion,
} from '../utils/formatters.js';
import {
  applyQualityBadge,
  createBadge,
  extractIpcErrorMessage,
  formatQualityBadgeTitle,
  refreshTrackBadgeWidths,
  showToast,
} from '../utils/helpers.js';
import { resolveArtistDisplayName } from '../utils/artists.js';
import { createReleaseCard } from '../components/albumCard.js';
import { hideContainedReleasesPopover } from '../components/containedReleasesPopover.js';
import { createDownloadButton } from '../components/downloadButton.js';
import {
  applyReleaseQuality,
  isReleaseQualityFresh,
  subscribeToQuality,
} from '../services/qualityVerifier.js';
import {
  getDownloadDirectory,
  resolveCoverUrlForSize,
  getSaveCoverSize,
  getSaveCoverCustomSize,
  getCoverFileName,
  DEFAULT_COVER_FILE_NAME,
} from '../services/downloadManager.js';

let containerEl = null;
let tracklistsContainerEl = null;
let onArtistClickCb = null;
let onOpenAlbumCb = null;
let getOtherVersionsCb = null;
let getContainedInReleasesCb = null;
let isSavingCover = false;
let currentAlbum = null;
let currentOtherVersions = [];

// The "Other Versions" section of the release page, created on first use.
let versionsSectionEl = null;

function renderAlbumHeader(alb) {
  if (!containerEl || !alb) return;
  const existingHeader = containerEl.querySelector('.album-header-card');
  const containedInReleases =
    typeof getContainedInReleasesCb === 'function' ? getContainedInReleasesCb(alb.id) : [];
  const newHeader = createReleaseCard(alb, {
    variant: 'release',
    containedInReleases,
    onOpenContainedAlbum: (albumId) => {
      if (typeof onOpenAlbumCb === 'function' && albumId) {
        onOpenAlbumCb(String(albumId));
      }
    },
    onArtistClick: (artistId) => {
      if (typeof onArtistClickCb === 'function') {
        onArtistClickCb(artistId);
      }
    },
    onCoverDownload: () => downloadReleaseCover(alb),
  });
  if (existingHeader) {
    existingHeader.replaceWith(newHeader);
  } else {
    containerEl.prepend(newHeader);
  }
}

// Repaints the tooltip of a quality badge (release header or track row) from the measured dimensions of the downloaded stream.
function paintBadgeTitle(badge, item) {
  if (!badge) return;
  const dims = item && item.qualityMeasured === true ? formatStreamDimensions(item) : '';
  const title = formatQualityBadgeTitle(dims);
  if (title) {
    badge.setAttribute('title', title);
  } else {
    badge.removeAttribute('title');
  }
}

function markBadgeMeasured(badge, item) {
  if (!badge) return;
  paintBadgeTitle(badge, item);
}

function paintHeaderQuality(card, album) {
  const badge = card?.querySelector('[data-quality-badge="album"]');
  if (!badge) return;

  applyQualityBadge(badge, getAlbumQualityBadge(album));
  if (isReleaseQualityFresh(album)) {
    markBadgeMeasured(badge, album);
  } else {
    badge.removeAttribute('title');
  }
}

async function downloadReleaseCover(album) {
  if (!album || isSavingCover) return;
  isSavingCover = true;

  try {
    const saveSize = getSaveCoverSize();
    const maxDimension = saveSize === 'custom' ? getSaveCoverCustomSize() : null;

    const coverUrl =
      resolveCoverUrlForSize(album, null, 'origin') ||
      album.coverUrlLarge ||
      album.coverUrl;

    const fallbackCoverUrl = album.coverUrlLarge || album.coverUrl || null;

    if (!coverUrl && !fallbackCoverUrl) {
      showToast('Cover art unavailable for this release', 3500, { isError: true });
      return;
    }

    if (!window.tidal?.chooseFolder || !window.tidal?.saveCoverImage) {
      showToast('Cover saving is unavailable', 3500, { isError: true });
      return;
    }

    const defaultDir = getDownloadDirectory() || undefined;
    const targetDir = await window.tidal.chooseFolder({
      title: 'Select Destination Folder for Cover Art',
      defaultPath: defaultDir,
    });

    if (!targetDir) {
      return;
    }

    const rawCoverName = getCoverFileName() || DEFAULT_COVER_FILE_NAME;
    const fileName = `${rawCoverName}.jpg`;

    const result = await window.tidal.saveCoverImage({
      coverUrl: coverUrl || fallbackCoverUrl,
      fallbackCoverUrl,
      targetDirectory: targetDir,
      fileName,
      maxDimension,
    });

    if (result && result.success) {
      showToast(`Cover art saved: ${result.fileName}`);
    } else if (result && !result.canceled) {
      showToast(`Failed to save cover art: ${result.error || 'Unknown error'}`, 4000, { isError: true });
    }
  } catch (err) {
    showToast(`Failed to save cover art: ${extractIpcErrorMessage(err, 'Unknown error')}`, 4000, { isError: true });
  } finally {
    isSavingCover = false;
  }
}

function getValidTidalArtistId(artistLike) {
  if (!artistLike) return '';
  const raw = artistLike.id ?? artistLike.artistId ?? artistLike.tdId ?? '';
  const idStr = String(raw).trim();
  return /^\d+$/.test(idStr) ? idStr : '';
}

function getArtistDisplayName(artistLike, fallbackName = '') {
  return resolveArtistDisplayName(artistLike, fallbackName);
}

function appendTrackArtistItem(container, name, artistId, rawName = name) {
  const span = document.createElement('span');
  span.className = 'track-artist-item';
  span.textContent = name;

  if (artistId) {
    span.dataset.artistId = artistId;
    span.dataset.rawArtistName = rawName || name;
    if (typeof onArtistClickCb === 'function') {
      span.classList.add('clickable');
      span.addEventListener('click', (e) => {
        e.stopPropagation();
        onArtistClickCb(artistId);
      });
    }
  }
  container.appendChild(span);
}

function appendTrackArtistList(container, list) {
  let rendered = 0;
  for (const a of list) {
    const artistId = getValidTidalArtistId(a);
    const rawName = String(a?.rawName || a?.rawArtistName || a?.name || '').trim();
    const displayName = getArtistDisplayName(a, '');
    if (!displayName) continue;
    if (rendered > 0) {
      container.appendChild(document.createTextNode(', '));
    }
    appendTrackArtistItem(container, displayName, artistId, rawName);
    rendered++;
  }
  return rendered > 0;
}

function renderTrackArtistsSubline(subEl, track, album) {
  if (!subEl) return;
  subEl.innerHTML = '';

  if (Array.isArray(track?.artists) && track.artists.length > 0) {
    if (appendTrackArtistList(subEl, track.artists)) return;
  }

  const trackArtistId = getValidTidalArtistId({ id: track?.artistId });
  const trackRawName = String(track?.rawArtistName || track?.artistName || '').trim();
  const trackArtistName = getArtistDisplayName({
    id: trackArtistId,
    name: track?.artistName,
  });
  if (trackArtistName) {
    appendTrackArtistItem(subEl, trackArtistName, trackArtistId, trackRawName);
    return;
  }

  if (Array.isArray(album?.artists) && album.artists.length > 0) {
    if (appendTrackArtistList(subEl, album.artists)) return;
  }

  const fallbackArtistId = getValidTidalArtistId({ id: album?.artistId });
  const fallbackRawName = String(album?.rawArtistName || album?.artistName || '').trim();
  const fallbackName = getArtistDisplayName({
    id: fallbackArtistId,
    name: album?.artistName,
  });
  if (fallbackName) {
    appendTrackArtistItem(subEl, fallbackName, fallbackArtistId, fallbackRawName);
  }
}

// Repaints the quality badges of the release on screen.
let unsubscribeQuality = null;

function refreshQualityBadges() {
  const album = currentAlbum;
  if (!album) return;

  paintHeaderQuality(containerEl?.querySelector('.album-header-card'), album);

  for (const track of Array.isArray(album.tracks) ? album.tracks : []) {
    const row = tracklistsContainerEl?.querySelector(
      `.track-row[data-track-id="${CSS.escape(String(track.id))}"]`,
    );
    if (!row) continue;
    let badge = row.querySelector('[data-quality-badge="track"]');
    const tBadge = getTrackQualityBadge(track);
    if (!badge && tBadge?.label) {
      const badgesCol = row.querySelector('.track-badges');
      if (badgesCol) {
        badge = createBadge(tBadge.label, tBadge.cls);
        badge.dataset.qualityBadge = 'track';
        badgesCol.appendChild(badge);
      }
    }
    if (badge) {
      applyQualityBadge(badge, tBadge);
      if (track.qualityMeasured) {
        markBadgeMeasured(badge, track);
      }
    }
  }
}

function handleMeasuredQuality(quality) {
  const targetAlbumId = String(quality?.albumId ?? '').trim();
  if (!targetAlbumId) return;

  const currentAlbumId = String(currentAlbum?.id ?? currentAlbum?.albumId ?? '').trim();
  if (currentAlbumId && currentAlbumId === targetAlbumId) {
    if (applyReleaseQuality(currentAlbum, quality)) {
      refreshQualityBadges();
    }
  }

  for (const version of currentOtherVersions) {
    if (String(version?.id ?? version?.albumId ?? '') !== targetAlbumId) continue;
    if (applyReleaseQuality(version, quality)) {
      const versionBadge = versionsSectionEl?.querySelector(
        `.album-header-card[data-album-id="${CSS.escape(targetAlbumId)}"] [data-quality-badge="album"]`,
      );
      if (versionBadge) {
        applyQualityBadge(versionBadge, getAlbumQualityBadge(version));
        if (isReleaseQualityFresh(version)) {
          markBadgeMeasured(versionBadge, version);
        } else {
          versionBadge.removeAttribute('title');
        }
      }
    }
  }
}

export function initReleaseView({
  container,
  tracklists,
  onArtistClick,
  onOpenAlbum,
  getOtherVersions,
  getContainedInReleases,
}) {
  containerEl = container;
  tracklistsContainerEl = tracklists;
  onArtistClickCb = onArtistClick;
  onOpenAlbumCb = onOpenAlbum;
  getOtherVersionsCb = getOtherVersions;
  getContainedInReleasesCb = getContainedInReleases;

  if (unsubscribeQuality) unsubscribeQuality();
  unsubscribeQuality = subscribeToQuality(handleMeasuredQuality);
}

export function clearAlbum() {
  currentAlbum = null;
  currentOtherVersions = [];
  hideContainedReleasesPopover();
  hideOtherVersions();
  if (versionsSectionEl) {
    versionsSectionEl.remove();
    versionsSectionEl = null;
  }
  if (containerEl) {
    containerEl.querySelector('.album-header-card')?.remove();
    containerEl.classList.add('hidden');
  }
  if (tracklistsContainerEl) tracklistsContainerEl.innerHTML = '';
}

// Folds away the "Other Versions" section of the previous release.
function hideOtherVersions() {
  currentOtherVersions = [];
  if (!versionsSectionEl) return;
  versionsSectionEl.classList.add('hidden');
  versionsSectionEl.innerHTML = '';
}

// The section element at the bottom of the release page, created on first use.
function ensureVersionsSection() {
  if (!containerEl) return null;
  if (versionsSectionEl && containerEl.contains(versionsSectionEl)) {
    return versionsSectionEl;
  }

  versionsSectionEl = document.createElement('section');
  versionsSectionEl.className = 'album-versions-section hidden';
  containerEl.appendChild(versionsSectionEl);
  return versionsSectionEl;
}

// Renders the "Other Versions" section of the current release.
function renderOtherVersions(album) {
  if (!containerEl) return;

  const albumId = String(album?.id ?? album?.albumId ?? '').trim();
  const entry = typeof getOtherVersionsCb === 'function' && albumId
    ? getOtherVersionsCb(albumId)
    : null;
  const versions = Array.isArray(entry?.versions) ? entry.versions.filter(Boolean) : [];

  if (versions.length === 0) {
    hideOtherVersions();
    return;
  }

  currentOtherVersions = versions;
  const section = ensureVersionsSection();
  if (!section) return;

  section.innerHTML = '';
  section.classList.remove('hidden');

  const header = document.createElement('div');
  header.className = 'downloads-section-header';

  const titleEl = document.createElement('span');
  titleEl.className = 'downloads-section-title';
  titleEl.textContent = 'Other Versions';

  const countEl = document.createElement('span');
  countEl.className = 'downloads-section-count';
  countEl.textContent = String(versions.length);

  header.appendChild(titleEl);
  header.appendChild(countEl);

  const grid = document.createElement('div');
  grid.className = 'album-versions-grid';

  for (const version of versions) {
    grid.appendChild(
      createReleaseCard(version, {
        variant: 'discography',
        onOpenAlbum: (id) => {
          if (typeof onOpenAlbumCb === 'function' && id) {
            onOpenAlbumCb(id);
          }
        },
        onArtistClick: (artistId) => {
          if (typeof onArtistClickCb === 'function') {
            onArtistClickCb(artistId);
          }
        },
        defaultArtistName: resolveArtistDisplayName(
          { id: album?.artistId, name: album?.artistName },
          'Unknown Artist',
        ),
      }),
    );
  }

  section.appendChild(header);
  section.appendChild(grid);
}

export function renderAlbum(album) {
  if (!containerEl || !album) return;

  currentAlbum = album;
  renderAlbumHeader(currentAlbum);

  const tracks = Array.isArray(album.tracks) ? album.tracks : [];
  if (tracklistsContainerEl && !containerEl.contains(tracklistsContainerEl)) {
    containerEl.appendChild(tracklistsContainerEl);
  }
  tracklistsContainerEl.innerHTML = '';

  const volumesMap = new Map();
  for (const track of tracks) {
    const vol = Number(track.volumeNumber) || 1;
    if (!volumesMap.has(vol)) {
      volumesMap.set(vol, []);
    }
    volumesMap.get(vol).push(track);
  }

  const multiVolume = volumesMap.size > 1;
  const sortedVolumes = [...volumesMap.entries()].sort((a, b) => a[0] - b[0]);

  for (const [volNum, volTracks] of sortedVolumes) {
    const card = document.createElement('div');
    card.className = 'tracklist-card';

    if (multiVolume) {
      const volHeader = document.createElement('div');
      volHeader.className = 'volume-header';
      volHeader.textContent = `Disc ${volNum}`;
      card.appendChild(volHeader);
    }

    const body = document.createElement('div');
    body.className = 'tracklist-body';

    for (const track of volTracks) {
      body.appendChild(createTrackRow(track, album));
    }

    card.appendChild(body);
    tracklistsContainerEl.appendChild(card);
  }

  renderOtherVersions(album);
  containerEl.classList.remove('hidden');
  // The track list gives every badge the width of the longest label of the release.
  refreshTrackBadgeWidths(tracklistsContainerEl);
}

function createTrackRow(track, album) {
  const row = document.createElement('div');
  row.className = 'track-row';
  row.dataset.trackId = String(track.id);

  const num = document.createElement('div');
  num.className = 'track-num';
  num.textContent = track.trackNumber ?? '';

  const main = document.createElement('div');
  main.className = 'track-main';

  const titleLine = document.createElement('div');
  titleLine.className = 'track-title-line';

  if (track.explicit) {
    const exp = document.createElement('span');
    exp.className = 'explicit-mini';
    exp.textContent = 'E';
    titleLine.appendChild(exp);
  }

  const titleEl = document.createElement('span');
  titleEl.className = 'track-title';
  // TIDAL's separate `version` is folded into the title only when the title does
  // not already carry it.
  titleEl.textContent = composeTitleWithVersion(
    track.title,
    track.version ?? track.rawVersion,
  );
  // Long titles are ellipsized in a one-line row; the tooltip still shows the
  // full title with the version.
  titleEl.title = titleEl.textContent;
  titleLine.appendChild(titleEl);

  main.appendChild(titleLine);

  const sub = document.createElement('div');
  sub.className = 'track-artist track-subline';
  sub.dataset.trackId = String(track.id);
  renderTrackArtistsSubline(sub, track, album);
  main.appendChild(sub);

  const badgesCol = document.createElement('div');
  badgesCol.className = 'track-badges';
  const tBadge = getTrackQualityBadge(track);
  if (tBadge.label) {
    const badgeEl = createBadge(tBadge.label, tBadge.cls);
    badgeEl.dataset.qualityBadge = 'track';
    // The badge states TIDAL's tier until the track was downloaded; the tooltip
    // then spells out the measured dimensions of the file.
    paintBadgeTitle(badgeEl, track);
    badgesCol.appendChild(badgeEl);
  }

  const dur = document.createElement('div');
  dur.className = 'track-duration';
  dur.textContent = formatTrackDuration(track.duration);

  const dlBtn = createDownloadButton({
    type: 'track',
    track,
    album,
    className: 'track-dl-btn',
  });

  row.appendChild(num);
  row.appendChild(main);
  row.appendChild(dur);
  row.appendChild(badgesCol);
  row.appendChild(dlBtn);

  return row;
}
