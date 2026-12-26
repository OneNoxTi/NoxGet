import { createReleaseCard } from '../components/albumCard.js';
import { createArtistCard } from '../components/artistCard.js';
import { applyQualityBadge, formatQualityBadgeTitle, renderFacts } from '../utils/helpers.js';
import {
  formatStreamDimensions,
  getAlbumQualityBadge,
  getReleaseSortTime,
} from '../utils/formatters.js';
import { resolveArtistDisplayName } from '../utils/artists.js';
import { collapseReleaseGroups, groupReleasesByTitle } from '../utils/releaseVersions.js';
import { buildParentTrackIndex, findContainingReleases } from '../utils/singleContainment.js';
import {
  attachContainedReleasesButton,
  hideContainedReleasesPopover,
} from '../components/containedReleasesPopover.js';
import { showIdContextMenu } from '../components/idContextMenu.js';
import {
  applyReleaseQuality,
  isReleaseQualityFresh,
  subscribeToQuality,
} from '../services/qualityVerifier.js';

const TIDAL_ARTIST_URL = 'https://tidal.com/artist/';
const MAX_SIMILAR_ARTIST_CARDS = 25;

// How many grouped releases keep their "Other Versions" list.
const MAX_VERSION_REGISTRY = 400;
const MAX_CONTAINMENT_CACHE_ARTISTS = 50;

// The three discography tabs TIDAL splits an artist page into.
const DISCOGRAPHY_TABS = ['albums', 'eps', 'singles'];

let containerEl = null;
let artistPhotoEl = null;
let artistNameEl = null;
let artistFactsEl = null;
let discographyContainerEl = null;
let onOpenAlbumCb = null;
let onArtistClickCb = null;
let onTabChangeCb = null;
let loadAlbumDetailsCb = null;
let unsubscribeQuality = null;

let currentArtist = null;
let activeTab = 'albums';

// Album id → the other versions of the same release, for the release page.
const releaseVersionsById = new Map();

// Artist id → { complete: boolean, bySingleId: Map<string, Array<Object>> }.
const singleContainmentCache = new Map();

// Guards the discography against an older async render winning over a newer tab.
let discographyRenderToken = 0;

function getOrCreateArtistContainmentEntry(artistId) {
  const key = String(artistId ?? '').trim();
  if (!key) return null;

  let entry = singleContainmentCache.get(key);
  if (!entry) {
    entry = { complete: false, bySingleId: new Map() };
    singleContainmentCache.set(key, entry);
    while (singleContainmentCache.size > MAX_CONTAINMENT_CACHE_ARTISTS) {
      const oldestKey = singleContainmentCache.keys().next().value;
      singleContainmentCache.delete(oldestKey);
    }
  }
  return entry;
}

function getCachedSingleContainment(artistId, albumId) {
  const aKey = String(artistId ?? '').trim();
  const sKey = String(albumId ?? '').trim();
  if (!aKey || !sKey) return [];
  return singleContainmentCache.get(aKey)?.bySingleId?.get(sKey) || [];
}

export function getSingleContainingReleases(albumId) {
  const sKey = String(albumId ?? '').trim();
  if (!sKey) return [];

  const currentId = String(currentArtist?.id ?? '').trim();
  if (currentId) {
    const currentHit = singleContainmentCache.get(currentId)?.bySingleId?.get(sKey);
    if (Array.isArray(currentHit) && currentHit.length > 0) {
      return currentHit;
    }
  }

  for (const entry of singleContainmentCache.values()) {
    const hit = entry?.bySingleId?.get(sKey);
    if (Array.isArray(hit) && hit.length > 0) {
      return hit;
    }
  }
  return [];
}

export function clearSingleContainmentCache() {
  singleContainmentCache.clear();
  hideContainedReleasesPopover();
}

function artistDisplayName(artist) {
  return resolveArtistDisplayName(artist, 'Unknown Artist');
}

// Paints the artist name of the page header using the name TIDAL states.
function paintArtistName(artist) {
  if (!artistNameEl || !artist) return;

  artistNameEl.textContent = artistDisplayName(artist);
  artistNameEl.removeAttribute('title');
}

// Releases of one tab, exactly as TIDAL lists them.
function discographyReleases(artist, tab) {
  const list = Array.isArray(artist?.[tab]) ? artist[tab] : [];
  return list.filter((release) => release && typeof release === 'object');
}

function sortReleasesNewestFirst(list) {
  if (!Array.isArray(list)) return [];
  return [...list].sort((a, b) => {
    const timeA = getReleaseSortTime(a);
    const timeB = getReleaseSortTime(b);
    if (timeA === timeB) return 0;
    if (!timeA) return 1;
    if (!timeB) return -1;
    return timeB - timeA;
  });
}

function sortArtistDiscography(art) {
  if (!art) return art;
  for (const key of DISCOGRAPHY_TABS) {
    if (Array.isArray(art[key])) {
      art[key] = sortReleasesNewestFirst(art[key]);
    }
  }
  return art;
}

let tabsBarBound = false;

export function initArtistView({
  container,
  photo,
  name,
  facts,
  discography,
  onOpenAlbum,
  onArtistClick,
  onTabChange,
  loadAlbumDetails,
}) {
  containerEl = container;
  artistPhotoEl = photo;
  artistNameEl = name;
  artistFactsEl = facts;
  discographyContainerEl = discography;
  onOpenAlbumCb = onOpenAlbum;
  onArtistClickCb = onArtistClick;
  onTabChangeCb = onTabChange;
  loadAlbumDetailsCb = loadAlbumDetails;

  if (unsubscribeQuality) unsubscribeQuality();
  unsubscribeQuality = subscribeToQuality((quality) => {
    const albumId = String(quality?.albumId ?? '').trim();
    if (!albumId) return;

    let matchedRelease = null;
    if (currentArtist) {
      for (const bucket of DISCOGRAPHY_TABS) {
        const list = Array.isArray(currentArtist[bucket]) ? currentArtist[bucket] : null;
        if (!list) continue;
        for (const item of list) {
          if (String(item?.id ?? item?.albumId ?? '') === albumId) {
            applyReleaseQuality(item, quality);
            matchedRelease = matchedRelease || item;
          }
        }
      }
    }

    for (const entry of releaseVersionsById.values()) {
      for (const rel of [entry?.primary, ...(entry?.versions || []), ...(entry?.group || [])]) {
        if (rel && String(rel.id ?? rel.albumId ?? '') === albumId) {
          applyReleaseQuality(rel, quality);
          matchedRelease = matchedRelease || rel;
        }
      }
    }

    if (!discographyContainerEl || !containerEl || containerEl.classList.contains('hidden')) return;
    const badge = discographyContainerEl.querySelector(
      `.album-header-card[data-album-id="${CSS.escape(albumId)}"] [data-quality-badge="album"]`,
    );
    if (badge && matchedRelease) {
      applyQualityBadge(badge, getAlbumQualityBadge(matchedRelease));
      const dims = isReleaseQualityFresh(matchedRelease)
        ? formatStreamDimensions(matchedRelease)
        : '';
      const title = formatQualityBadgeTitle(dims);
      if (title) {
        badge.setAttribute('title', title);
      } else {
        badge.removeAttribute('title');
      }
    }
  });

  const tabsBar = document.getElementById('artist-tabs-bar');
  if (tabsBar && !tabsBarBound) {
    tabsBarBound = true;
    tabsBar.addEventListener('click', (e) => {
      const btn = e.target.closest('.artist-tab-btn');
      if (!btn) return;
      const tab = btn.dataset.tab;
      if (tab && tab !== activeTab) {
        switchArtistTab(tab);
        if (typeof onTabChangeCb === 'function') {
          onTabChangeCb(tab);
        }
      }
    });
  }
}

export function clearArtist() {
  discographyRenderToken += 1;
  currentArtist = null;
  activeTab = 'albums';
  hideContainedReleasesPopover();
  if (discographyContainerEl) discographyContainerEl.innerHTML = '';
  if (containerEl) containerEl.classList.add('hidden');
}

export function hideArtistView() {
  discographyRenderToken += 1;
  hideContainedReleasesPopover();
  if (containerEl) containerEl.classList.add('hidden');
}

export function showArtistView(tab = activeTab) {
  if (containerEl) containerEl.classList.remove('hidden');
  if (currentArtist) {
    refreshArtistHeader(currentArtist);
    switchArtistTab(tab || activeTab);
  }
}

export function getCurrentArtist() {
  return currentArtist;
}

export function getActiveArtistTab() {
  return activeTab;
}

export function renderArtist(artist, options = {}) {
  if (!containerEl || !artist) return;
  currentArtist = artist;
  containerEl.classList.remove('hidden');

  if (artist.pictureUrl) {
    artistPhotoEl.src = artist.pictureUrl;
    artistPhotoEl.alt = '';
    artistPhotoEl.classList.remove('hidden');
    artistPhotoEl.onerror = () => {
      artistPhotoEl.removeAttribute('src');
      artistPhotoEl.classList.add('hidden');
    };
  } else {
    artistPhotoEl.removeAttribute('src');
    artistPhotoEl.alt = '';
    artistPhotoEl.classList.add('hidden');
  }

  paintArtistName(artist);
  artistNameEl.dataset.artistId = String(artist.id || '');

  renderArtistFacts(artist);
  sortArtistDiscography(artist);

  const hasTabItems = (tab) =>
    tab === 'similar'
      ? (artist.similarArtists?.length || 0) > 0
      : discographyReleases(artist, tab).length > 0;

  let initialTab = options.initialTab;
  if (!initialTab || !hasTabItems(initialTab)) {
    const firstNonEmpty = [...DISCOGRAPHY_TABS, 'similar'].find((tab) => hasTabItems(tab));
    initialTab = firstNonEmpty || initialTab || 'albums';
  }

  switchArtistTab(initialTab);
}

// Identifiers shown in the artist page header.
function buildArtistFacts(artist) {
  const artistId = String(artist?.id ?? '').trim();
  const facts = [];

  const tidalFact = { label: 'TIDAL ID', value: artistId || '—' };
  if (/^\d+$/.test(artistId)) {
    tidalFact.href = `${TIDAL_ARTIST_URL}${artistId}`;
    tidalFact.linkTitle = 'Open artist page on TIDAL';
  }
  facts.push(tidalFact);

  return facts;
}

function renderArtistFacts(artist) {
  if (!artistFactsEl || !artist) return;
  // Reuse the release fact classes so both headers share the same typography
  // and spacing instead of drifting apart over time.
  renderFacts(artistFactsEl, buildArtistFacts(artist), {
    itemClass: 'album-fact-item',
    labelClass: 'album-fact-label',
    valueClass: 'album-fact-value',
    onLinkContextMenu: showIdContextMenu,
  });
}

function refreshArtistHeader(artist) {
  if (!artist || !artistNameEl) return;
  paintArtistName(artist);
  renderArtistFacts(artist);
}

function updateTabVisibility(tabName, count) {
  const btn = document.querySelector(`.artist-tab-btn[data-tab="${tabName}"]`);
  if (!btn) return;
  const countEl = btn.querySelector('.artist-tab-count');
  if (countEl) {
    countEl.textContent = String(count || 0);
  }
  btn.classList.toggle('hidden', !(count > 0));
}

// Updates every tab counter and hides the tabs that own no release.
function updateAllTabHeaders() {
  if (!currentArtist) return;
  for (const tab of DISCOGRAPHY_TABS) {
    const collapsedCount = collapseReleaseGroups(discographyReleases(currentArtist, tab)).primaries.length;
    updateTabVisibility(tab, collapsedCount);
  }
  updateTabVisibility('similar', currentArtist.similarArtists?.length || 0);
}

function switchArtistTab(tab) {
  activeTab = tab;
  hideContainedReleasesPopover();

  const buttons = document.querySelectorAll('.artist-tab-btn');
  buttons.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  if (!currentArtist || !discographyContainerEl) return;

  discographyContainerEl.classList.remove('hidden');
  updateAllTabHeaders();

  const isArtistList = tab === 'similar';
  discographyContainerEl.classList.toggle('is-artist-grid', isArtistList);

  if (isArtistList) {
    // An async release render may still be in flight: the token invalidates it so
    // it cannot paint the album grid over the similar-artist cards.
    discographyRenderToken += 1;
    renderSimilarArtistCards(currentArtist.similarArtists || []);
    return;
  }

  const emptyText =
    tab === 'albums'
      ? 'No albums available'
      : tab === 'eps'
        ? 'No EPs available'
        : 'No singles available';

  void renderDiscographyReleases(sortReleasesNewestFirst(discographyReleases(currentArtist, tab)), emptyText);
}

// Renders one discography tab, collapsing the duplicate pages of a release.
async function renderDiscographyReleases(releases, emptyText) {
  const token = ++discographyRenderToken;
  const tabName = activeTab;
  const targetArtist = currentArtist;
  const initial = collapseReleaseGroups(releases);
  rememberReleaseVersions(initial.versionsByAlbumId);
  renderReleaseCards(initial.primaries, emptyText);

  let activePrimaries = initial.primaries;
  if (initial.versionsByAlbumId.size > 0) {
    const shouldContinue = () => token === discographyRenderToken;
    const enriched = await enrichDuplicateVersions(releases, shouldContinue);
    if (!shouldContinue()) return;

    if (targetArtist && Array.isArray(targetArtist[tabName])) {
      targetArtist[tabName] = enriched;
    }

    const resolved = collapseReleaseGroups(enriched);
    rememberReleaseVersions(resolved.versionsByAlbumId);
    activePrimaries = resolved.primaries;

    if (!hasSameReleaseCards(initial.primaries, resolved.primaries)) {
      renderReleaseCards(resolved.primaries, emptyText);
      updateAllTabHeaders();
    }
  }

  if (tabName === 'singles') {
    void checkSinglesContainment(targetArtist, activePrimaries, token);
  }
}

async function fetchReleasesWithPacing(releases, loadDetails, shouldContinue, onEachLoaded) {
  const tasks = [];
  const loaded = new Map();
  let hadFailures = false;

  for (const rel of releases) {
    const id = String(rel?.id ?? rel?.albumId ?? '').trim();
    if (!id) continue;
    if (Array.isArray(rel.tracks) && rel.tracks.length > 0) {
      loaded.set(id, rel);
      onEachLoaded?.(id, rel);
    } else {
      tasks.push({ id, rel });
    }
  }

  if (tasks.length === 0) return { loaded, hadFailures };

  const MAX_CONCURRENT = 2;
  const PACING_MS = 180;
  const RATE_LIMIT_BACKOFF_MS = 2500;
  let cursor = 0;

  const worker = async () => {
    while (cursor < tasks.length) {
      if (!shouldContinue()) return;
      const { id, rel } = tasks[cursor];
      cursor += 1;

      const startedAt = Date.now();
      let rateLimited = false;
      try {
        const details = await loadDetails(id);
        if (!shouldContinue()) return;
        if (details && Array.isArray(details.tracks) && details.tracks.length > 0) {
          const merged = { ...rel, ...details };
          loaded.set(id, merged);
          onEachLoaded?.(id, merged);
        }
      } catch (err) {
        hadFailures = true;
        if (String(err?.message || '').includes('429')) {
          rateLimited = true;
        }
      }

      if (!shouldContinue()) return;
      const elapsed = Date.now() - startedAt;
      if (rateLimited) {
        await new Promise((resolve) => setTimeout(resolve, RATE_LIMIT_BACKOFF_MS));
      } else if (cursor < tasks.length && elapsed >= 15) {
        await new Promise((resolve) => setTimeout(resolve, PACING_MS));
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(MAX_CONCURRENT, tasks.length) }, () => worker()),
  );
  return { loaded, hadFailures };
}

// Checks whether each displayed single is fully contained.
async function checkSinglesContainment(artist, primarySingles, token) {
  const artistId = String(artist?.id ?? '').trim();
  if (
    !artistId ||
    typeof loadAlbumDetailsCb !== 'function' ||
    !Array.isArray(primarySingles) ||
    primarySingles.length === 0
  ) {
    return;
  }

  const shouldContinue = () =>
    token === discographyRenderToken &&
    activeTab === 'singles' &&
    String(currentArtist?.id ?? '').trim() === artistId &&
    containerEl &&
    !containerEl.classList.contains('hidden');

  if (!shouldContinue()) return;

  const parentCandidates = [
    ...collapseReleaseGroups(discographyReleases(artist, 'albums')).primaries,
    ...collapseReleaseGroups(discographyReleases(artist, 'eps')).primaries,
  ];

  const artistCacheEntry = getOrCreateArtistContainmentEntry(artistId);
  if (parentCandidates.length === 0) {
    artistCacheEntry.complete = true;
    return;
  }

  const applyMatchesToCard = (singleId, matches) => {
    if (!shouldContinue() || !discographyContainerEl) return;
    if (!Array.isArray(matches) || matches.length === 0) return;
    const cardEl = discographyContainerEl.querySelector(
      `.album-header-card[data-album-id="${CSS.escape(singleId)}"]`,
    );
    if (cardEl) {
      attachContainedReleasesButton(cardEl, matches, {
        onOpenAlbum: (id) => onOpenAlbumCb?.(id),
      });
    }
  };

  for (const single of primarySingles) {
    const singleId = String(single?.id ?? single?.albumId ?? '').trim();
    if (!singleId) continue;
    const cachedMatches = artistCacheEntry.bySingleId.get(singleId);
    if (Array.isArray(cachedMatches) && cachedMatches.length > 0) {
      applyMatchesToCard(singleId, cachedMatches);
    }
  }

  const allAlreadyChecked =
    artistCacheEntry.complete &&
    primarySingles.every((single) => {
      const id = String(single?.id ?? single?.albumId ?? '').trim();
      return !id || artistCacheEntry.bySingleId.has(id);
    });
  if (allAlreadyChecked) return;

  const { loaded: loadedParentsMap, hadFailures: parentFailures } = await fetchReleasesWithPacing(
    parentCandidates,
    loadAlbumDetailsCb,
    shouldContinue,
  );
  if (!shouldContinue()) return;

  const parentIndex = buildParentTrackIndex([...loadedParentsMap.values()]);
  if (parentIndex.length === 0) {
    if (!parentFailures) {
      artistCacheEntry.complete = true;
    }
    return;
  }

  const singlesToCheck = artistCacheEntry.complete
    ? primarySingles.filter((s) => !artistCacheEntry.bySingleId.has(String(s?.id ?? s?.albumId ?? '').trim()))
    : primarySingles;

  const { hadFailures: singleFailures } = await fetchReleasesWithPacing(
    singlesToCheck,
    loadAlbumDetailsCb,
    shouldContinue,
    (singleId, loadedSingle) => {
      const matches = findContainingReleases(loadedSingle, parentIndex);
      artistCacheEntry.bySingleId.set(singleId, matches);
      applyMatchesToCard(singleId, matches);
    },
  );

  if (shouldContinue() && !parentFailures && !singleFailures) {
    artistCacheEntry.complete = true;
  }
}

async function enrichDuplicateVersions(releases, shouldContinue = () => true) {
  if (typeof loadAlbumDetailsCb !== 'function') return releases;

  const groups = groupReleasesByTitle(releases).filter((group) => group.versions.length > 1);
  if (groups.length === 0) return releases;

  const tasks = [];
  const seenIds = new Set();
  for (const group of groups) {
    for (const release of group.versions) {
      const albumId = String(release?.id ?? release?.albumId ?? '');
      if (!albumId || seenIds.has(albumId)) continue;
      if (Array.isArray(release.tracks) && release.tracks.length > 0) continue;
      seenIds.add(albumId);
      tasks.push({ albumId, release });
    }
  }
  if (tasks.length === 0) return releases;

  const enrichedById = new Map();
  const MAX_CONCURRENT_ENRICH = 2;
  const ENRICH_PACING_MS = 150;
  let cursor = 0;

  const worker = async () => {
    while (cursor < tasks.length) {
      if (!shouldContinue()) return;
      const { albumId, release } = tasks[cursor];
      cursor += 1;
      try {
        const details = await loadAlbumDetailsCb(albumId);
        if (!shouldContinue()) return;
        if (details && Array.isArray(details.tracks) && details.tracks.length > 0) {
          enrichedById.set(albumId, {
            ...release,
            ...details,
          });
        }
      } catch {
      }
      if (!shouldContinue()) return;
      if (cursor < tasks.length) {
        await new Promise((resolve) => setTimeout(resolve, ENRICH_PACING_MS));
      }
    }
  };

  const workerCount = Math.min(MAX_CONCURRENT_ENRICH, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (enrichedById.size === 0) return releases;

  return releases.map((release) => {
    const albumId = String(release?.id ?? release?.albumId ?? '');
    return enrichedById.get(albumId) || release;
  });
}

// Whether two collapsed card lists are identical.
function hasSameReleaseCards(before, after) {
  if (before.length !== after.length) return false;

  return before.every(
    (card, index) => String(card?.id ?? '') === String(after[index]?.id ?? ''),
  );
}

// Keeps the "Other Versions" list of every grouped release.
function rememberReleaseVersions(versionsByAlbumId) {
  if (!versionsByAlbumId || versionsByAlbumId.size === 0) return;

  for (const [albumId, entry] of versionsByAlbumId) {
    releaseVersionsById.set(albumId, entry);
    while (releaseVersionsById.size > MAX_VERSION_REGISTRY) {
      const oldestKey = releaseVersionsById.keys().next().value;
      releaseVersionsById.delete(oldestKey);
    }
  }
}

// The other versions of one release, as the discography grouped them.
export function getReleaseVersions(albumId) {
  const id = String(albumId ?? '').trim();
  if (!id) return null;
  return releaseVersionsById.get(id) || null;
}

export function clearReleaseVersions() {
  releaseVersionsById.clear();
}

function buildReleaseCard(album) {
  const containedInReleases = getCachedSingleContainment(currentArtist?.id, album?.id ?? album?.albumId);
  return createReleaseCard(album, {
    variant: 'discography',
    containedInReleases,
    onOpenAlbum: (albumId) => {
      if (typeof onOpenAlbumCb === 'function') {
        onOpenAlbumCb(albumId);
      }
    },
    onArtistClick: (artistId) => {
      if (typeof onArtistClickCb === 'function') {
        onArtistClickCb(artistId);
      }
    },
    defaultArtistName: artistDisplayName(currentArtist),
  });
}

function renderReleaseCards(releases = [], emptyText = 'No items available') {
  if (!discographyContainerEl) return;
  discographyContainerEl.innerHTML = '';

  if (!releases || releases.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'empty-section';
    emptyMsg.textContent = emptyText;
    discographyContainerEl.appendChild(emptyMsg);
    return;
  }

  for (const album of releases) {
    discographyContainerEl.appendChild(buildReleaseCard(album));
  }
}

function renderSimilarArtistCards(artists = []) {
  if (!discographyContainerEl) return;
  discographyContainerEl.innerHTML = '';

  const list = (Array.isArray(artists) ? artists : []).slice(0, MAX_SIMILAR_ARTIST_CARDS);
  if (list.length === 0) {
    const emptyMsg = document.createElement('div');
    emptyMsg.className = 'empty-section';
    emptyMsg.textContent = 'No similar artists available';
    discographyContainerEl.appendChild(emptyMsg);
    return;
  }

  // Similar artists reuse the compact artist tile with a cache-only label.
  for (const similar of list) {
    const card = createArtistCard({
      id: similar.id,
      name: similar.rawName || similar.name,
      fallbackName: '',
      pictureUrl: similar.pictureUrl,
      onClick: (artistId) => {
        if (typeof onArtistClickCb === 'function') {
          onArtistClickCb(artistId);
        }
      },
    });
    discographyContainerEl.appendChild(card);
  }
}
