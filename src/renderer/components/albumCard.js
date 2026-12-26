import {
  formatReleaseYear,
  formatAlbumDuration,
  formatStreamDimensions,
  getAlbumQualityBadge,
  composeTitleWithVersion,
} from '../utils/formatters.js';
import {
  createBadge,
  formatQualityBadgeTitle,
  renderFacts,
} from '../utils/helpers.js';
import { appendArtistEntries, normalizeArtistEntries } from '../utils/artists.js';
import { createDownloadButton } from './downloadButton.js';
import { attachContainedReleasesButton } from './containedReleasesPopover.js';
import { showIdContextMenu } from './idContextMenu.js';

const TIDAL_ALBUM_URL = 'https://tidal.com/album/';
const RELEASE_PRIMARY_TYPES = new Set(['ALBUM', 'EP', 'SINGLE']);

function releasePrimaryType(album) {
  for (const candidate of [album?.type, album?.rawType]) {
    const type = String(candidate ?? '').trim().toUpperCase();
    if (RELEASE_PRIMARY_TYPES.has(type)) {
      return type;
    }
  }
  return 'ALBUM';
}

function albumIdFact(album) {
  const albumId = String(album?.id ?? album?.albumId ?? '').trim();

  if (!/^\d+$/.test(albumId)) {
    return { label: 'Album ID', value: '—' };
  }

  return {
    label: 'Album ID',
    value: albumId,
    href: `${TIDAL_ALBUM_URL}${albumId}`,
    linkTitle: 'Open release on TIDAL',
  };
}

// Low-level card builder; views use createReleaseCard() presets below.
function createAlbumCard(
  album = {},
  onOpenAlbumOrOptions = null,
  defaultArtistName = 'Unknown Artist'
) {
  const isOptionsObj =
    onOpenAlbumOrOptions && typeof onOpenAlbumOrOptions === 'object';
  const onOpenAlbum = isOptionsObj
    ? onOpenAlbumOrOptions.onOpenAlbum
    : onOpenAlbumOrOptions;
  const onArtistClick = isOptionsObj
    ? onOpenAlbumOrOptions.onArtistClick
    : null;
  const enableCoverDownload = isOptionsObj
    ? Boolean(onOpenAlbumOrOptions.enableCoverDownload)
    : false;
  const onCoverDownload = isOptionsObj
    ? onOpenAlbumOrOptions.onCoverDownload
    : null;
  // Card-level click handler (defaults to opening the album).
  const onCardClick = isOptionsObj
    ? onOpenAlbumOrOptions.onCardClick
    : null;
  const onTitleClick = isOptionsObj
    ? onOpenAlbumOrOptions.onTitleClick
    : null;
  const containedInReleases =
    isOptionsObj && Array.isArray(onOpenAlbumOrOptions.containedInReleases)
      ? onOpenAlbumOrOptions.containedInReleases.filter((rel) => rel && rel.id)
      : [];
  const onOpenContainedAlbum =
    isOptionsObj && typeof onOpenAlbumOrOptions.onOpenContainedAlbum === 'function'
      ? onOpenAlbumOrOptions.onOpenContainedAlbum
      : typeof onOpenAlbum === 'function'
        ? onOpenAlbum
        : onTitleClick;
  const handleCardClick = typeof onCardClick === 'function'
    ? onCardClick
    : onOpenAlbum;
  // Optional blocks keep the release header reusable for the downloads history.
  const showFacts = isOptionsObj
    ? onOpenAlbumOrOptions.showFacts !== false
    : true;
  const showDownloadButton = isOptionsObj
    ? onOpenAlbumOrOptions.showDownloadButton !== false
    : true;
  const extraBadges = isOptionsObj && Array.isArray(onOpenAlbumOrOptions.extraBadges)
    ? onOpenAlbumOrOptions.extraBadges.filter((badge) => badge instanceof HTMLElement)
    : [];
  const extraActions = isOptionsObj && Array.isArray(onOpenAlbumOrOptions.extraActions)
    ? onOpenAlbumOrOptions.extraActions.filter((action) => action instanceof HTMLElement)
    : [];
  const extraClass = isOptionsObj && typeof onOpenAlbumOrOptions.className === 'string'
    ? onOpenAlbumOrOptions.className.trim()
    : '';

  const albumId = String(album?.id ?? album?.albumId ?? '').trim();
  const card = document.createElement('div');
  card.className = [
    'album-header-card',
    typeof handleCardClick === 'function' ? 'album-card-clickable' : '',
    extraClass,
  ].filter(Boolean).join(' ');
  card.dataset.albumId = albumId;

  const coverWrap = document.createElement('div');
  coverWrap.className = 'album-cover-wrap';

  const img = document.createElement('img');
  img.className = 'album-cover';
  img.alt = composeTitleWithVersion(album.title || album.rawTitle, album.version ?? album.rawVersion) || 'Album';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.draggable = false;
  if (album.coverUrl) {
    img.src = album.coverUrl;
    img.onerror = () => {
      img.classList.add('hidden');
    };
  } else {
    img.classList.add('hidden');
  }
  coverWrap.appendChild(img);

  if (enableCoverDownload && (album.coverUrl || album.coverUrlLarge || album.coverId || album.cover)) {
    coverWrap.classList.add('is-downloadable');
    coverWrap.title = 'Download cover art';
    coverWrap.setAttribute('role', 'button');
    coverWrap.setAttribute('tabindex', '0');
    coverWrap.setAttribute('aria-label', 'Download cover art');

    const overlay = document.createElement('div');
    overlay.className = 'album-cover-overlay';
    overlay.innerHTML = `
      <svg class="album-cover-dl-icon" viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
        <polyline points="7 10 12 15 17 10"></polyline>
        <line x1="12" y1="15" x2="12" y2="3"></line>
      </svg>
    `;
    coverWrap.appendChild(overlay);

    const triggerDownload = (e) => {
      e.stopPropagation();
      if (typeof onCoverDownload === 'function') {
        onCoverDownload();
      }
    };

    coverWrap.addEventListener('click', triggerDownload);
    coverWrap.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        triggerDownload(e);
      }
    });
  }

  const meta = document.createElement('div');
  meta.className = 'album-meta';

  const topWrap = document.createElement('div');
  topWrap.className = 'album-top-wrap';

  const badgesWrap = document.createElement('div');
  badgesWrap.className = 'album-badges';

  badgesWrap.appendChild(createBadge(releasePrimaryType(album)));

  const quality = getAlbumQualityBadge(album);
  if (quality) {
    const qBadge = createBadge(quality.label, quality.cls);
    qBadge.dataset.qualityBadge = 'album';
    if (album.qualityMeasured === true) {
      const dims = formatStreamDimensions(album);
      const title = formatQualityBadgeTitle(dims);
      if (title) {
        qBadge.setAttribute('title', title);
      }
    }
    badgesWrap.appendChild(qBadge);
  }

  if (album.explicit) {
    badgesWrap.appendChild(createBadge('EXPLICIT', 'explicit'));
  }

  for (const badge of extraBadges) {
    badgesWrap.appendChild(badge);
  }

  topWrap.appendChild(badgesWrap);

  const titleBlock = document.createElement('div');
  titleBlock.className = 'album-title-block';

  const titleRow = document.createElement('div');
  titleRow.className = 'album-title-row';

  const titleEl = document.createElement('div');
  titleEl.className = 'album-title';
  const rawTitle = String(album.title || album.rawTitle || '').trim();
  const displayTitle = composeTitleWithVersion(
    rawTitle,
    album.version ?? album.rawVersion,
  );
  titleEl.textContent = displayTitle;
  titleEl.title = displayTitle;
  titleRow.appendChild(titleEl);

  if (typeof onTitleClick === 'function') {
    titleEl.classList.add('clickable');
    titleEl.setAttribute('role', 'button');
    titleEl.setAttribute('tabindex', '0');
    titleEl.setAttribute('aria-label', `Open ${displayTitle}`);
    titleEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (albumId) onTitleClick(albumId);
    });
    titleEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        if (albumId) onTitleClick(albumId);
      }
    });
  }

  titleBlock.appendChild(titleRow);

  topWrap.appendChild(titleBlock);

  const artistEl = document.createElement('div');
  artistEl.className = 'album-artist';
  appendArtistEntries(
    artistEl,
    normalizeArtistEntries(
      album.artists,
      album.rawArtistName || album.artistName || defaultArtistName,
      album.artistId,
    ),
    {
      itemClass: 'album-artist-item',
      onArtistClick: typeof onArtistClick === 'function' ? onArtistClick : null,
    },
  );
  topWrap.appendChild(artistEl);

  meta.appendChild(topWrap);

  const bottomBlock = document.createElement('div');
  bottomBlock.className = 'album-bottom-block';

  if (showFacts) {
    const factsWrap = document.createElement('div');
    factsWrap.className = 'album-facts';

    const factsList = [
      { label: 'Year', value: formatReleaseYear(album.releaseDate) || '—' },
      { label: 'Tracks', value: String(album.numberOfTracks || 0) },
      { label: 'Duration', value: formatAlbumDuration(album.duration) },
      albumIdFact(album),
    ];

    renderFacts(
      factsWrap,
      factsList,
      {
        itemClass: 'album-fact-item',
        labelClass: 'album-fact-label',
        valueClass: 'album-fact-value',
        onLinkContextMenu: showIdContextMenu,
      }
    );

    bottomBlock.appendChild(factsWrap);
  }

  const actionsRow = document.createElement('div');
  actionsRow.className = 'album-actions-row';

  if (showDownloadButton) {
    const dlBtn = createDownloadButton({
      type: 'album',
      album,
      className: 'album-dl-btn',
    });
    actionsRow.appendChild(dlBtn);
  }

  for (const action of extraActions) {
    actionsRow.appendChild(action);
  }

  if (actionsRow.childElementCount > 0) {
    if (!showFacts) {
      bottomBlock.classList.add('is-actions-only');
    }
    bottomBlock.appendChild(actionsRow);
  }

  if (bottomBlock.childElementCount > 0) {
    meta.appendChild(bottomBlock);
  }

  card.appendChild(coverWrap);
  card.appendChild(meta);

  if (containedInReleases.length > 0) {
    attachContainedReleasesButton(card, containedInReleases, {
      onOpenAlbum: onOpenContainedAlbum,
    });
  }

  if (typeof handleCardClick === 'function') {
    card.addEventListener('click', (e) => {
      // Nested interactive controls own their clicks.
      if (e.target.closest('.dl-btn, .album-contained-btn, a[href]')) return;
      if (albumId) {
        handleCardClick(albumId);
      }
    });
    if (!card.hasAttribute('tabindex')) {
      card.setAttribute('tabindex', '0');
    }
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (albumId) handleCardClick(albumId);
      }
    });
  }

  return card;
}

// Surface presets: - `discography` — artist page grid: full card with facts and download button.
const RELEASE_CARD_VARIANTS = {
  discography: {},
  release: {
    enableCoverDownload: true,
  },
  downloads: {
    showFacts: false,
    showDownloadButton: false,
    className: 'download-release-header',
  },
};

const DEFAULT_RELEASE_CARD_VARIANT = 'discography';

// Renders a release card for one of the release surfaces.
export function createReleaseCard(album, options = {}) {
  const {
    variant = DEFAULT_RELEASE_CARD_VARIANT,
    defaultArtistName = 'Unknown Artist',
    className = '',
    ...cardOptions
  } = options;

  const preset = RELEASE_CARD_VARIANTS[variant];
  if (!preset) {
    throw new Error(`Unknown release card variant: ${variant}`);
  }

  const mergedClassName = [preset.className, className]
    .filter(Boolean)
    .join(' ');

  return createAlbumCard(
    album,
    {
      ...preset,
      ...cardOptions,
      ...(mergedClassName ? { className: mergedClassName } : {}),
    },
    defaultArtistName,
  );
}
