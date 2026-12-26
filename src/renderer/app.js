import {
  LruCache,
  showToast,
  showErrorToastOnce,
  AUTH_ERROR_KEYS,
  extractIpcErrorMessage,
  refreshTrackBadgeWidths,
} from './utils/helpers.js';
import { resolveArtistDisplayName } from './utils/artists.js';
import { resolveSearchButtonAction } from './utils/navigation.js';
import {
  initSettingsView,
  updateSettingsAuthUI,
  loginWithTidal,
} from './views/settings.js';
import {
  initReleaseView,
  renderAlbum,
  clearAlbum,
} from './views/release.js';
import {
  initArtistView,
  renderArtist,
  clearArtist,
  hideArtistView,
  showArtistView,
  getCurrentArtist,
  getActiveArtistTab,
  getReleaseVersions,
  clearReleaseVersions,
  getSingleContainingReleases,
  clearSingleContainmentCache,
} from './views/artist.js';
import { initDownloadsView, renderDownloadsView } from './views/downloads.js';
import { createSearchBar } from './components/searchBar.js';
import {
  renderRecentArtists,
  rememberRecentArtist,
  clearRecentArtists,
} from './components/recentArtists.js';
import { subscribe as subscribeDownloads, getQueueState } from './services/downloadManager.js';
import {
  applyReleaseQuality,
  restoreDownloadedQuality,
  subscribeToQuality,
} from './services/qualityVerifier.js';

// Bounded in-memory caches for fast navigation and hover prefetch
const artistCache = new LruCache(50);
const albumCache = new LruCache(50);
const searchCache = new LruCache(30);
const albumRequests = new Map();
const artistRequests = new Map();
const PREFETCH_DELAY_MS = 150;
let prefetchTimer = null;

function getCachedSearch(query) {
  const key = String(query || '').trim().toLowerCase();
  return key ? searchCache.get(key) ?? null : null;
}

function setCachedSearch(query, results) {
  const key = String(query || '').trim().toLowerCase();
  if (key && results) {
    searchCache.set(key, results);
  }
}

function requestAlbumDetails(albumId, { force = false } = {}) {
  const id = String(albumId || '').trim();
  if (!id) return Promise.resolve(null);
  if (!force && albumCache.has(id)) {
    return Promise.resolve(albumCache.get(id));
  }

  let request = albumRequests.get(id);
  if (!request) {
    if (!window.tidal?.getAlbum) {
      return Promise.reject(
        new Error('Application service is still starting or needs a restart'),
      );
    }
    request = window.tidal
      .getAlbum(id)
      .then((data) => {
        if (tidalConnected === false) applyTidalConnection(true);
        if (data?.id) {
          albumCache.set(String(data.id), data);
        }
        return data;
      })
      .finally(() => {
        if (albumRequests.get(id) === request) albumRequests.delete(id);
      });
    albumRequests.set(id, request);
  }
  return request;
}

function requestArtistDetails(artistId) {
  const id = String(artistId || '').trim();
  if (!id) return Promise.resolve(null);

  let request = artistRequests.get(id);
  if (!request) {
    if (!window.tidal?.getArtist) {
      return Promise.reject(
        new Error('Application service is starting or needs restart (window.tidal not ready)'),
      );
    }
    request = window.tidal
      .getArtist(id)
      .then((data) => {
        if (data?.id) {
          artistCache.set(String(data.id), data);
        }
        return data;
      })
      .finally(() => {
        if (artistRequests.get(id) === request) artistRequests.delete(id);
      });
    artistRequests.set(id, request);
  }
  return request;
}

function cancelPrefetch() {
  if (prefetchTimer) {
    clearTimeout(prefetchTimer);
    prefetchTimer = null;
  }
}

function schedulePrefetch(prefetch, id) {
  cancelPrefetch();
  prefetchTimer = setTimeout(() => {
    prefetchTimer = null;
    prefetch(id).catch(() => {});
  }, PREFETCH_DELAY_MS);
}

function prefetchAlbum(albumId) {
  const id = String(albumId || '').trim();
  if (!id || albumCache.has(id) || albumRequests.has(id)) return Promise.resolve(null);
  return requestAlbumDetails(id);
}

function prefetchArtist(artistId) {
  const id = String(artistId || '').trim();
  if (!id || artistCache.has(id) || artistRequests.has(id)) return Promise.resolve(null);
  return requestArtistDetails(id);
}

function clearCatalogCaches() {
  cancelPrefetch();
  artistCache.clear();
  albumCache.clear();
  searchCache.clear();
  clearReleaseVersions();
  clearSingleContainmentCache();
}

// Top bar indicator: shows the signed-in account login, or the platform name
// while no TIDAL account is connected.
const tidalAuthIndicator = document.getElementById('tidal-auth-indicator');

// Welcome / authorization gate
const contentArea = document.querySelector('.content');
const welcomeView = document.getElementById('welcome-view');
const btnWelcomeLogin = document.getElementById('btn-welcome-login');
const recentArtistsSection = document.getElementById('recent-artists-section');
const recentArtistsGrid = document.getElementById('recent-artists-grid');
const recentArtistsClearBtn = document.getElementById('btn-clear-recent-artists');

// Auth state. The window is gated while the TIDAL account is not connected.
const tidalAuth = { resolved: false, authenticated: false, state: null };

// Startup service reachability: null until the check answers, false = offline.
let tidalConnected = null;

function isAuthResolved() {
  return tidalAuth.resolved;
}

function isAuthenticated() {
  return tidalAuth.authenticated;
}

// Navigation elements
const btnSearch = document.getElementById('btn-search');
const btnDownloads = document.getElementById('btn-downloads');
const navDownloadsDot = document.getElementById('nav-downloads-dot');
const btnSettings = document.getElementById('btn-settings');
const btnNavBack = document.getElementById('btn-nav-back');
const btnNavForward = document.getElementById('btn-nav-forward');
const btnNavHome = document.getElementById('btn-nav-home');

let wasDownloading = false;
let hasUnseenCompletions = false;

// Views
const searchView = document.getElementById('search-view');
const artistView = document.getElementById('artist-view');
const albumResult = document.getElementById('album-result');
const settingsView = document.getElementById('settings-view');
const downloadsView = document.getElementById('downloads-view');

// Search elements
const searchForm = document.getElementById('search-form');
const searchUrlInput = document.getElementById('search-url-input');
const searchSuggestionsEl = document.getElementById('search-suggestions');
const btnSearchAction = document.getElementById('btn-search-action');

let activeTab = 'search';
let searchBar = null;

// History navigation stack
const navHistory = [];
let navHistoryIndex = -1;
let historyNavDepth = 0;
let navigationSeq = 0;
let scrollRafId = null;
let scrollTimerId = null;
const tabScrollTops = new Map();

function isNavigatingHistory() {
  return historyNavDepth > 0;
}

function getCurrentScrollTop() {
  return contentArea ? contentArea.scrollTop : 0;
}

function restoreScrollPosition(top = 0) {
  if (!contentArea) return;
  if (scrollRafId !== null) {
    cancelAnimationFrame(scrollRafId);
    scrollRafId = null;
  }
  if (scrollTimerId !== null) {
    clearTimeout(scrollTimerId);
    scrollTimerId = null;
  }
  const targetTop = Math.max(0, top || 0);
  contentArea.scrollTop = targetTop;
  scrollRafId = requestAnimationFrame(() => {
    scrollRafId = null;
    contentArea.scrollTop = targetTop;
    scrollTimerId = setTimeout(() => {
      scrollTimerId = null;
      contentArea.scrollTop = targetTop;
    }, 25);
  });
}

function saveCurrentViewState() {
  if (isNavigatingHistory()) return;
  if (activeTab === 'settings') {
    tabScrollTops.set('settings', getCurrentScrollTop());
    return;
  }
  if (navHistoryIndex < 0 || navHistoryIndex >= navHistory.length) return;
  const current = navHistory[navHistoryIndex];
  if (!current) return;

  current.scrollTop = getCurrentScrollTop();
  if (current.type === 'artist') {
    current.tab = getActiveArtistTab() || 'albums';
  }
}

function updateNavHistoryUI() {
  if (btnNavBack) {
    btnNavBack.disabled = navHistoryIndex <= 0;
  }
  if (btnNavForward) {
    btnNavForward.disabled = navHistoryIndex < 0 || navHistoryIndex >= navHistory.length - 1;
  }
}

function pushNavHistory(entry) {
  if (isNavigatingHistory() || !entry || !entry.id) return;
  if (navHistoryIndex < navHistory.length - 1) {
    navHistory.splice(navHistoryIndex + 1);
  }
  const current = navHistory[navHistoryIndex];
  if (current && current.type === entry.type && String(current.id) === String(entry.id)) {
    if (entry.tab) current.tab = entry.tab;
    return;
  }
  navHistory.push({
    type: entry.type,
    id: String(entry.id),
    title: entry.title || '',
    url: entry.url || '',
    tab: entry.tab || (entry.type === 'artist' ? getActiveArtistTab() : undefined),
    scrollTop: entry.scrollTop !== undefined ? entry.scrollTop : 0,
  });
  navHistoryIndex = navHistory.length - 1;
  updateNavHistoryUI();
}

// Restores scroll position of the kept release/artist page when returning from another tab.
function restoreOpenPageScrollTop(pageType) {
  const current = navHistory[navHistoryIndex];
  if (current && current.type === pageType) {
    restoreScrollPosition(current.scrollTop || 0);
    return;
  }
  const prev = navHistory[navHistoryIndex - 1];
  if (prev && prev.type === pageType) {
    navHistoryIndex -= 1;
    updateNavHistoryUI();
    restoreScrollPosition(prev.scrollTop || 0);
  }
}

function updateDownloadsNavDot() {
  if (!navDownloadsDot) return;
  const { activeJob, queue } = getQueueState();
  const hasActive = Boolean(activeJob) || (Array.isArray(queue) && queue.length > 0);

  if (hasActive) {
    wasDownloading = true;
    navDownloadsDot.classList.remove('hidden', 'completed');
    navDownloadsDot.classList.add('active');
  } else {
    if (wasDownloading) {
      wasDownloading = false;
      if (activeTab !== 'downloads') {
        hasUnseenCompletions = true;
      }
    }

    if (hasUnseenCompletions && activeTab !== 'downloads') {
      navDownloadsDot.classList.remove('hidden', 'active');
      navDownloadsDot.classList.add('completed');
    } else {
      hasUnseenCompletions = false;
      navDownloadsDot.classList.remove('active', 'completed');
      navDownloadsDot.classList.add('hidden');
    }
  }
}

function setSearchActionState(state) {
  searchBar?.setActionState(state);
}

// The home screen shelf is the content of the current tab while no release or
// artist page is open; an opened page hides it until the user comes back home.
let homeScreenActive = true;

// Rebuilds the Recent artists shelf and reflects the current visibility, so the tiles.
function refreshRecentArtists() {
  const artists = renderRecentArtists({
    grid: recentArtistsGrid,
    onArtistClick: (artistId) => loadArtist(artistId),
    // A tile's own remove button has already dropped the storage entry.
    onRemoveArtist: () => refreshRecentArtists(),
  });
  if (recentArtistsClearBtn) {
    recentArtistsClearBtn.classList.toggle('hidden', artists.length === 0);
  }
  if (recentArtistsSection) {
    recentArtistsSection.classList.toggle('hidden', !homeScreenActive);
  }
}

function setHomeScreenVisible(visible) {
  homeScreenActive = visible;
  refreshRecentArtists();
}

// Reflects the TIDAL auth state in the startup gate and the visible view.
function refreshAuthGate() {
  if (!isAuthResolved()) return;

  document.body.classList.remove('auth-pending');
  document.body.classList.add('auth-resolved');
  document.body.dataset.authState = isAuthenticated() ? 'in' : 'out';
  applyViewVisibility();
}

function applyViewVisibility() {
  const showWelcome = activeTab === 'search' && isAuthResolved() && !isAuthenticated();

  if (welcomeView) {
    welcomeView.classList.toggle('hidden', !showWelcome);
  }
  if (searchView) searchView.classList.toggle('hidden', activeTab !== 'search' || showWelcome);
  if (settingsView) settingsView.classList.toggle('hidden', activeTab !== 'settings');
  if (downloadsView) downloadsView.classList.toggle('hidden', activeTab !== 'downloads');
  if (contentArea) contentArea.classList.toggle('welcome-mode', showWelcome);

  // A track list that was hidden could not be measured while it was off screen:
  // its badges get the width of the longest label now that it is visible.
  refreshTrackBadgeWidths();
}

function setActiveView(view) {
  activeTab = view;
  applyViewVisibility();

  if (btnSearch) btnSearch.classList.toggle('active', view === 'search');
  if (btnSettings) btnSettings.classList.toggle('active', view === 'settings');
  if (btnDownloads) btnDownloads.classList.toggle('active', view === 'downloads');

  if (view === 'downloads') {
    renderDownloadsView();
    hasUnseenCompletions = false;
    updateDownloadsNavDot();
  }
}

// Updates one titlebar indicator.
function updateIndicator(indicator, state, platform, connected) {
  if (!indicator) return;

  const label = indicator.querySelector('.auth-status-label');
  indicator.classList.remove('unauthenticated', 'premium', 'expired', 'offline');

  const isOffline =
    connected === false || state?.offline === true || state?.connectionBlocked === true;

  if (isOffline) {
    indicator.classList.add('offline');
  }

  const login = state?.loggedIn && state.login ? String(state.login) : '';
  if (label) label.textContent = login || platform;

  if (!login) {
    indicator.classList.add('unauthenticated');
    indicator.title = isOffline ? `${platform} — no connection` : `${platform} — not signed in`;
    return;
  }

  const isPremium = state.subscription === 'premium';
  indicator.classList.add(isPremium ? 'premium' : 'expired');
  if (isOffline) {
    indicator.title = `${platform} — no connection`;
  } else {
    indicator.title = isPremium
      ? `${platform} — ${login}`
      : `${platform} — ${login} (subscription inactive)`;
  }
}

function applyTidalConnection(connected) {
  tidalConnected = connected;
  updateIndicator(tidalAuthIndicator, tidalAuth.state, 'TIDAL', tidalConnected);
}

// Probes TIDAL once at startup so an unreachable service is visible in the titlebar.
function checkServiceConnection() {
  if (!window.tidal?.checkConnection) return Promise.resolve();

  return Promise.resolve(window.tidal.checkConnection())
    .then((connected) => applyTidalConnection(connected === true))
    .catch(() => {});
}

function applyAuthState(state) {
  const wasAuthenticated = tidalAuth.authenticated;
  tidalAuth.resolved = true;
  tidalAuth.authenticated = Boolean(state?.loggedIn && state.login);
  tidalAuth.state = state || null;

  if (wasAuthenticated && !tidalAuth.authenticated) {
    clearCatalogCaches();
  }
  if (state?.offline === true || state?.connectionBlocked === true) {
    tidalConnected = false;
  } else if (tidalAuth.authenticated) {
    tidalConnected = true;
  }

  updateSettingsAuthUI(state);
  updateIndicator(tidalAuthIndicator, state, 'TIDAL', tidalConnected);

  const reason = tidalAuth.authenticated ? '' : state?.reason || '';
  showErrorToastOnce(AUTH_ERROR_KEYS.tidal, reason);

  refreshAuthGate();
}

function showHome() {
  navigationSeq += 1;
  saveCurrentViewState();
  clearAlbum();
  clearArtist();
  setHomeScreenVisible(true);
  setActiveView('search');
}

async function loadRelease(query, options = {}) {
  const seq = options.navigationSeq ?? ++navigationSeq;
  try {
    saveCurrentViewState();
    const queryStr = String(query).trim();
    let albumData = options.force ? null : albumCache.get(queryStr);
    if (!albumData || !Array.isArray(albumData.tracks) || albumData.tracks.length === 0) {
      albumData = await requestAlbumDetails(queryStr);
    }
    if (seq !== navigationSeq) return;

    hideArtistView();
    setHomeScreenVisible(false);
    renderAlbum(albumData);
    setActiveView('search');

    if (albumData?.id && !options.skipHistory) {
      pushNavHistory({
        type: 'album',
        id: String(albumData.id),
        title: albumData.title || '',
        scrollTop: 0,
      });
    }

    restoreScrollPosition(options.restoreScrollTop !== undefined ? options.restoreScrollTop : 0);
    if (searchUrlInput?.value?.trim()) {
      setSearchActionState('clear');
    }
  } catch (err) {
    if (seq !== navigationSeq) return;
    const msg = extractIpcErrorMessage(err, 'Failed to load album info');
    showToast(msg, 4000, { isError: true });
  }
}

async function loadArtist(artistId, options = {}) {
  const seq = options.navigationSeq ?? ++navigationSeq;
  try {
    saveCurrentViewState();

    const artistIdStr = String(artistId).trim();
    let artistData = options.force ? null : artistCache.get(artistIdStr);
    if (!artistData) {
      artistData = await requestArtistDetails(artistIdStr);
      if (tidalConnected === false && artistData) applyTidalConnection(true);
    }
    if (seq !== navigationSeq) return;

    // The opened artist becomes the newest home screen tile; the shelf itself
    // stays hidden while the artist page is on screen.
    if (artistData?.id) {
      rememberRecentArtist({
        id: artistData.id,
        name: resolveArtistDisplayName(artistData, artistData.name || ''),
        pictureUrl: artistData.pictureUrlSmall || artistData.pictureUrl || '',
      });
    }
    setHomeScreenVisible(false);
    clearAlbum();

    const targetTab = options.initialTab || undefined;
    renderArtist(artistData, { initialTab: targetTab });
    setActiveView('search');

    if (artistData?.id && !options.skipHistory) {
      pushNavHistory({
        type: 'artist',
        id: String(artistData.id),
        title: resolveArtistDisplayName(artistData, artistData.name || ''),
        tab: getActiveArtistTab() || 'albums',
        scrollTop: options.restoreScrollTop || 0,
      });
    }

    restoreScrollPosition(options.restoreScrollTop !== undefined ? options.restoreScrollTop : 0);
    if (searchUrlInput?.value?.trim()) {
      setSearchActionState('clear');
    }
  } catch (err) {
    if (seq !== navigationSeq) return;
    const msg = extractIpcErrorMessage(err, 'Failed to load artist info');
    showToast(msg, 4500, { isError: true });
  }
}

async function restoreHistoryEntry(target) {
  if (!target) return;
  const seq = ++navigationSeq;
  historyNavDepth += 1;
  try {
    if (target.type === 'home') {
      showHome();
      searchBar?.setValue('');
      setSearchActionState('enter');
      restoreScrollPosition(target.scrollTop || 0);
    } else if (target.type === 'artist') {
      searchBar?.setValue(resolveArtistDisplayName({ id: target.id, name: target.title || '' }, target.title || ''));
      const current = getCurrentArtist();
      if (current && String(current.id) === String(target.id)) {
        clearAlbum();
        showArtistView(target.tab);
        setActiveView('search');
        restoreScrollPosition(target.scrollTop || 0);
      } else {
        await loadArtist(target.id, {
          initialTab: target.tab || 'albums',
          restoreScrollTop: target.scrollTop || 0,
          skipHistory: true,
          navigationSeq: seq,
        });
        if (seq !== navigationSeq) return;
      }
      setSearchActionState('clear');
    } else if (target.type === 'album') {
      searchBar?.setValue(target.title || '');
      await loadRelease(target.id, {
        restoreScrollTop: target.scrollTop || 0,
        skipHistory: true,
        navigationSeq: seq,
      });
      if (seq !== navigationSeq) return;
      setSearchActionState('clear');
    } else if (target.type === 'downloads') {
      setActiveView('downloads');
      restoreScrollPosition(target.scrollTop || 0);
    }
  } finally {
    historyNavDepth = Math.max(0, historyNavDepth - 1);
  }
}

function initWindowControls() {
  const btnWinMin = document.getElementById('btn-win-min');
  const btnWinMax = document.getElementById('btn-win-max');
  const btnWinClose = document.getElementById('btn-win-close');

  const updateMaximizeIcons = (isMaximized) => {
    if (!btnWinMax) return;
    const iconMax = btnWinMax.querySelector('.icon-maximize');
    const iconRestore = btnWinMax.querySelector('.icon-restore');
    if (iconMax && iconRestore) {
      iconMax.classList.toggle('hidden', Boolean(isMaximized));
      iconRestore.classList.toggle('hidden', !isMaximized);
    }
  };

  if (btnWinMin && window.tidal?.minimizeWindow) {
    btnWinMin.addEventListener('click', () => window.tidal.minimizeWindow());
  }

  if (btnWinMax && window.tidal?.maximizeWindow) {
    btnWinMax.addEventListener('click', async () => {
      updateMaximizeIcons(await window.tidal.maximizeWindow());
    });
  }

  if (btnWinClose && window.tidal?.closeWindow) {
    btnWinClose.addEventListener('click', () => window.tidal.closeWindow());
  }

  if (window.tidal?.onWindowStateChanged) {
    window.tidal.onWindowStateChanged(({ isMaximized }) => updateMaximizeIcons(isMaximized));
  }

  if (window.tidal?.isWindowMaximized) {
    window.tidal.isWindowMaximized().then(updateMaximizeIcons).catch(() => {});
  }
}

async function init() {
  void checkServiceConnection();
  window.addEventListener('online', () => { void checkServiceConnection(); });
  window.addEventListener('offline', () => applyTidalConnection(false));

  // The dimensions the downloaded files measured are kept on disk.
  void restoreDownloadedQuality();

  searchBar = createSearchBar({
    form: searchForm,
    input: searchUrlInput,
    suggestionsEl: searchSuggestionsEl,
    actionBtn: btnSearchAction,
    getCachedSearch,
    setCachedSearch,
    isTidalAuthenticated: () => tidalAuth.authenticated,
    onSelectArtist: (artistId) => loadArtist(artistId),
    onSelectAlbum: (albumId) => loadRelease(albumId),
  });

  // The home screen shows the artists the user opened last.
  setHomeScreenVisible(true);

  const handleGoHome = () => {
    saveCurrentViewState();
    showHome();
    searchBar.setValue('');
    setSearchActionState('enter');
    pushNavHistory({ type: 'home', id: 'home', title: '' });
  };

  if (btnNavHome) {
    btnNavHome.addEventListener('click', handleGoHome);
  }

  if (btnNavBack) {
    btnNavBack.addEventListener('click', async () => {
      if (navHistoryIndex > 0) {
        saveCurrentViewState();
        navHistoryIndex--;
        updateNavHistoryUI();
        await restoreHistoryEntry(navHistory[navHistoryIndex]);
      }
    });
  }

  if (btnNavForward) {
    btnNavForward.addEventListener('click', async () => {
      if (navHistoryIndex < navHistory.length - 1) {
        saveCurrentViewState();
        navHistoryIndex++;
        updateNavHistoryUI();
        await restoreHistoryEntry(navHistory[navHistoryIndex]);
      }
    });
  }

  initWindowControls();

  const sidebarVersionLink = document.getElementById('sidebar-version-link');
  if (sidebarVersionLink) {
    sidebarVersionLink.addEventListener('click', (event) => {
      event.preventDefault();
      window.tidal?.openExternal?.(sidebarVersionLink.href);
    });
    if (window.tidal?.getAppVersion) {
      window.tidal.getAppVersion()
        .then((version) => {
          if (!version) return;
          sidebarVersionLink.textContent = `v${version}`;
          sidebarVersionLink.title = `NoxGet v${version} — GitHub`;
        })
        .catch(() => {});
    }
  }

  if (btnSearch) {
    btnSearch.addEventListener('click', () => {
      // A release/artist page keeps its DOM while another tab is open.
      const isAlbumOpen = albumResult && !albumResult.classList.contains('hidden');
      const isArtistOpen =
        (artistView && !artistView.classList.contains('hidden')) || Boolean(getCurrentArtist());
      const action = resolveSearchButtonAction({
        activeTab,
        hasOpenPage: Boolean(isAlbumOpen || isArtistOpen),
      });

      if (action === 'home') {
        handleGoHome();
      } else if (action === 'restore-page') {
        saveCurrentViewState();
        setActiveView('search');
        restoreOpenPageScrollTop(isAlbumOpen ? 'album' : 'artist');
      } else {
        handleGoHome();
        searchBar.focus();
      }
    });
  }

  if (btnDownloads) {
    btnDownloads.addEventListener('click', () => {
      navigationSeq += 1;
      saveCurrentViewState();
      setActiveView('downloads');
      pushNavHistory({ type: 'downloads', id: 'downloads', title: 'Downloads' });
    });
  }

  if (recentArtistsClearBtn) {
    recentArtistsClearBtn.addEventListener('click', () => {
      clearRecentArtists();
      refreshRecentArtists();
    });
  }

  if (btnSettings) {
    btnSettings.addEventListener('click', () => {
      navigationSeq += 1;
      saveCurrentViewState();
      setActiveView('settings');
      restoreScrollPosition(tabScrollTops.get('settings') || 0);
    });
  }

  initSettingsView({
    container: settingsView,
    btnLogin: document.getElementById('btn-login'),
    btnLogout: document.getElementById('btn-logout'),
    onLoginSuccess: (state) => {
      applyAuthState(state);
      setActiveView('settings');
    },
    onLogout: () => {
      clearCatalogCaches();
      navHistory.length = 0;
      navHistoryIndex = -1;
      searchBar.setValue('');
      setSearchActionState('enter');
      applyAuthState(null);
      showHome();
      pushNavHistory({ type: 'home', id: 'home', title: '' });
      updateNavHistoryUI();
    },
  });

  if (btnWelcomeLogin) {
    btnWelcomeLogin.addEventListener('click', async () => {
      await loginWithTidal({
        button: btnWelcomeLogin,
        onSuccess: (state) => {
          applyAuthState(state);
          setActiveView('search');
          setSearchActionState('enter');
        },
      });
    });
  }

  subscribeToQuality((quality) => {
    const albumId = String(quality?.albumId ?? '').trim();
    if (!albumId) return;
    const cachedAlbum = albumCache.get(albumId);
    if (cachedAlbum) {
      applyReleaseQuality(cachedAlbum, quality);
    }
    for (const cachedArtist of artistCache.entries.values()) {
      for (const bucket of ['albums', 'eps', 'singles']) {
        const list = Array.isArray(cachedArtist?.[bucket]) ? cachedArtist[bucket] : null;
        if (!list) continue;
        for (const item of list) {
          if (item && String(item.id ?? item.albumId ?? '') === albumId) {
            applyReleaseQuality(item, quality);
          }
        }
      }
    }
  });

  initReleaseView({
    container: document.getElementById('album-result'),
    tracklists: document.getElementById('tracklists-container'),
    onArtistClick: (artistId) => {
      if (artistId) {
        loadArtist(String(artistId));
      }
    },
    onOpenAlbum: (albumId) => {
      if (albumId) {
        loadRelease(String(albumId));
      }
    },
    // The discography is what discovers the duplicates of a release, so it also
    // owns the "Other Versions" list of the release page.
    getOtherVersions: (albumId) => getReleaseVersions(albumId),
    getContainedInReleases: (albumId) => getSingleContainingReleases(albumId),
  });

  initArtistView({
    container: document.getElementById('artist-view'),
    photo: document.getElementById('artist-photo'),
    name: document.getElementById('artist-name'),
    facts: document.getElementById('artist-facts'),
    discography: document.getElementById('artist-discography'),
    onOpenAlbum: (albumId) => {
      loadRelease(String(albumId));
    },
    onArtistClick: (artistId) => {
      if (artistId) {
        loadArtist(String(artistId));
      }
    },
    // Duplicate releases are resolved from their tracks: the details are loaded
    // through the same cache the release page uses.
    loadAlbumDetails: (albumId) => requestAlbumDetails(albumId),
    onTabChange: (tab) => {
      if (navHistoryIndex >= 0 && navHistory[navHistoryIndex]?.type === 'artist') {
        navHistory[navHistoryIndex].tab = tab;
        navHistory[navHistoryIndex].scrollTop = 0;
      }
      restoreScrollPosition(0);
    },
  });

  const openHistoryRelease = async (albumId) => {
    if (!tidalAuth.authenticated) {
      showToast('Sign in with TIDAL to open releases', 3500, { isError: true });
      return;
    }
    await loadRelease(String(albumId));
  };

  initDownloadsView({
    container: document.getElementById('downloads-container'),
    clearBtn: document.getElementById('btn-clear-downloads'),
    onOpenAlbum: (albumId) => {
      void openHistoryRelease(albumId);
    },
    onOpenArtist: (artistId) => {
      if (!tidalAuth.authenticated) {
        showToast('Sign in with TIDAL to open artist pages', 3500, { isError: true });
        return;
      }
      loadArtist(String(artistId));
    },
  });

  subscribeDownloads(updateDownloadsNavDot);
  updateDownloadsNavDot();

  pushNavHistory({ type: 'home', id: 'home', title: '' });

  let lastPrefetchKey = '';
  document.addEventListener('pointerover', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) {
      lastPrefetchKey = '';
      cancelPrefetch();
      return;
    }

    const albumCard = target.closest('.album-header-card[data-album-id]');
    if (albumCard) {
      if (!tidalAuth.authenticated) {
        lastPrefetchKey = '';
        cancelPrefetch();
        return;
      }
      const key = `album:${albumCard.dataset.albumId}`;
      if (key === lastPrefetchKey) return;
      lastPrefetchKey = key;
      schedulePrefetch(prefetchAlbum, albumCard.dataset.albumId);
      return;
    }

    const artistCard = target.closest('.similar-artist-card[data-artist-id]');
    if (artistCard) {
      if (!tidalAuth.authenticated) {
        lastPrefetchKey = '';
        cancelPrefetch();
        return;
      }
      const key = `artist:${artistCard.dataset.artistId}`;
      if (key === lastPrefetchKey) return;
      lastPrefetchKey = key;
      schedulePrefetch(prefetchArtist, artistCard.dataset.artistId);
      return;
    }

    lastPrefetchKey = '';
    cancelPrefetch();
  });

  if (window.tidal) {
    window.tidal
      .getCached()
      .then((cached) => {
        applyAuthState(cached);
        // A failed status refresh keeps the cached state instead of signing out.
        return window.tidal.getStatus().catch(() => null);
      })
      .then((state) => {
        if (state) applyAuthState(state);
      })
      .catch(() => {
        applyAuthState(null);
      });

    window.tidal.onStateChanged((state) => {
      applyAuthState(state);
    });
  } else {
    applyAuthState(null);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

document.addEventListener('dragstart', (e) => {
  if (e.target instanceof Element && (e.target.tagName === 'IMG' || e.target.closest('img'))) {
    e.preventDefault();
  }
});
