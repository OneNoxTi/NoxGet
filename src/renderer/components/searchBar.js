import { formatTrackDuration, composeTitleWithVersion } from '../utils/formatters.js';
import { showToast, extractIpcErrorMessage } from '../utils/helpers.js';
import { resolveArtistDisplayName } from '../utils/artists.js';

function getArtistName(artistLike, fallbackName = '') {
  return resolveArtistDisplayName(artistLike, fallbackName);
}

// Any pasted URL is treated as a link rather than a TIDAL text query.
function looksLikeLink(value) {
  const text = String(value ?? '').trim();
  if (!text || /\s/.test(text)) return false;
  return (
    /^https?:\/\//i.test(text) ||
    /^(?:www|play|open|m)\./i.test(text) ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\//i.test(text)
  );
}

export function createSearchBar({
  form,
  input,
  suggestionsEl,
  actionBtn,
  getCachedSearch,
  setCachedSearch,
  onSelectArtist,
  onSelectAlbum,
  isTidalAuthenticated = () => true,
}) {
  let searchDebounceTimer = null;
  let currentSearchSeq = 0;
  let suggestionActionItems = [];
  let selectedSuggestionIndex = -1;

  function setActionState(state) {
    if (!actionBtn) return;
    const submitIcon = actionBtn.querySelector('.submit-icon');
    const clearIcon = actionBtn.querySelector('.clear-icon');
    if (state === 'clear') {
      submitIcon?.classList.add('hidden');
      clearIcon?.classList.remove('hidden');
      actionBtn.setAttribute('aria-label', 'Clear search');
    } else {
      submitIcon?.classList.remove('hidden');
      clearIcon?.classList.add('hidden');
      actionBtn.setAttribute('aria-label', 'Submit search');
    }
  }

  function setValue(value) {
    if (input) {
      input.value = value;
    }
  }

  function focus() {
    if (input) {
      input.focus();
    }
  }

  function closeSuggestions() {
    // Cancel the pending live search: otherwise its response arrives after the
    // form submission and reopens the dropdown.
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    currentSearchSeq += 1;

    if (suggestionsEl) {
      suggestionsEl.classList.add('hidden');
      suggestionsEl.innerHTML = '';
    }
    suggestionActionItems = [];
    selectedSuggestionIndex = -1;
  }

  function updateSelectedSuggestion() {
    const elements = suggestionsEl ? suggestionsEl.querySelectorAll('.suggestion-item') : [];
    elements.forEach((el, idx) => {
      el.classList.toggle('selected', idx === selectedSuggestionIndex);
    });
    if (selectedSuggestionIndex >= 0 && elements[selectedSuggestionIndex]) {
      elements[selectedSuggestionIndex].scrollIntoView({ block: 'nearest' });
    }
  }

  function appendSuggestionGroup(groupTitle, items, mapItem) {
    if (!items || items.length === 0) return;

    const group = document.createElement('div');
    group.className = 'suggestion-group';
    const title = document.createElement('div');
    title.className = 'suggestion-group-title';
    title.textContent = groupTitle;
    group.appendChild(title);

    for (const rawItem of items) {
      const {
        isAvatar = false,
        imageUrl,
        titleText,
        subtitleText,
        badgeText,
        onSelect,
      } = mapItem(rawItem);

      const item = document.createElement('div');
      item.className = 'suggestion-item';

      const wrap = document.createElement('div');
      wrap.className = isAvatar ? 'suggestion-avatar-wrap' : 'suggestion-cover-wrap';
      if (imageUrl) {
        const img = document.createElement('img');
        img.className = isAvatar ? 'suggestion-avatar' : 'suggestion-cover';
        img.src = imageUrl;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.onerror = () => {
          img.remove();
        };
        wrap.appendChild(img);
      }
      item.appendChild(wrap);

      const info = document.createElement('div');
      info.className = 'suggestion-info';
      const name = document.createElement('div');
      name.className = 'suggestion-title';
      name.textContent = titleText;
      const sub = document.createElement('div');
      sub.className = 'suggestion-subtitle';
      sub.textContent = subtitleText;
      info.appendChild(name);
      info.appendChild(sub);
      item.appendChild(info);

      if (badgeText) {
        const badge = document.createElement('div');
        badge.className = 'suggestion-meta-badge';
        badge.textContent = badgeText;
        item.appendChild(badge);
      }

      item.addEventListener('click', onSelect);
      group.appendChild(item);
      suggestionActionItems.push({ element: item, onSelect });
    }

    suggestionsEl.appendChild(group);
  }

  function renderLiveSuggestions(data, query = '') {
    if (!suggestionsEl) return;
    suggestionsEl.innerHTML = '';
    suggestionActionItems = [];
    selectedSuggestionIndex = -1;

    const artists = Array.isArray(data?.artists) ? data.artists : [];
    const albums = Array.isArray(data?.albums) ? data.albums : [];
    const tracks = Array.isArray(data?.tracks) ? data.tracks : [];

    if (artists.length === 0 && albums.length === 0 && tracks.length === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.className = 'suggestion-empty';
      emptyEl.textContent = `No results found for "${query}"`;
      suggestionsEl.appendChild(emptyEl);
      suggestionsEl.classList.remove('hidden');
      return;
    }

    appendSuggestionGroup('Artists', artists, (a) => ({
      isAvatar: true,
      imageUrl: a.pictureUrl,
      titleText: getArtistName(a, ''),
      subtitleText: 'Artist',
      onSelect: () => {
        closeSuggestions();
        setValue(getArtistName(a, a.rawName || a.name));
        onSelectArtist(String(a.id));
      },
    }));

    appendSuggestionGroup('Albums', albums, (alb) => {
      const albumArtist = getArtistName(
        (Array.isArray(alb.artists) && alb.artists[0]) ||
          {
            id: alb.artistId,
            name: alb.artistName,
            rawName: alb.rawArtistName || alb.artistName,
          },
        alb.rawArtistName || alb.artistName,
      );
      const relType = String(alb.typeCategory || alb.type || '').trim().toUpperCase();
      const releaseTypeLabel = relType === 'SINGLE' ? 'Single' : relType === 'EP' ? 'EP' : 'Album';
      return {
        imageUrl: alb.coverUrl,
        titleText: composeTitleWithVersion(alb.title, alb.version ?? alb.rawVersion),
        subtitleText: `${releaseTypeLabel} · ${albumArtist}`,
        badgeText: alb.year || '',
        onSelect: () => {
          closeSuggestions();
          setValue(alb.title);
          onSelectAlbum(String(alb.id));
        },
      };
    });

    appendSuggestionGroup('Tracks', tracks, (t) => {
      const trackArtist = getArtistName(
        (Array.isArray(t.artists) && t.artists[0]) ||
          {
            id: t.artistId,
            name: t.artistName,
            rawName: t.rawArtistName || t.artistName,
          },
        t.rawArtistName || t.artistName,
      );
      const subtitle = `${trackArtist} · ${t.albumTitle || 'Album'}`;
      return {
        imageUrl: t.coverUrl,
        titleText: composeTitleWithVersion(t.title, t.version ?? t.rawVersion),
        subtitleText: subtitle,
        badgeText: t.duration ? formatTrackDuration(t.duration) : '',
        onSelect: () => {
          closeSuggestions();
          if (t.albumId) {
            setValue(t.title);
            onSelectAlbum(String(t.albumId));
          }
        },
      };
    });

    suggestionsEl.classList.remove('hidden');
  }

  if (actionBtn) {
    actionBtn.addEventListener('click', () => {
      const clearIcon = actionBtn.querySelector('.clear-icon');
      const isClearState = clearIcon && !clearIcon.classList.contains('hidden');
      if (isClearState) {
        setValue('');
        closeSuggestions();
        setActionState('enter');
        focus();
      } else if (input?.value.trim()) {
        form?.requestSubmit();
      }
    });
  }

  if (input) {
    input.addEventListener('input', () => {
      setActionState('enter');
      const query = input.value.trim();

      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }

      if (!query) {
        closeSuggestions();
        return;
      }

      // A pasted link is never a TIDAL text query: no suggestions.
      // Plain text stays a TIDAL catalog query.
      if (looksLikeLink(query)) {
        closeSuggestions();
        return;
      }

      if (!isTidalAuthenticated()) {
        closeSuggestions();
        return;
      }

      // Re-typed query: render the previous payload immediately, no IPC or
      // network round-trip.
      const cachedResults = getCachedSearch(query);
      if (cachedResults) {
        currentSearchSeq += 1;
        renderLiveSuggestions(cachedResults, query);
        return;
      }

      const seq = ++currentSearchSeq;
      searchDebounceTimer = setTimeout(async () => {
        if (!window.tidal?.search) return;
        try {
          const results = await window.tidal.search(query);
          setCachedSearch(query, results);
          if (seq === currentSearchSeq && input.value.trim() === query) {
            renderLiveSuggestions(results, query);
          }
        } catch {
          if (seq === currentSearchSeq) {
            closeSuggestions();
          }
        }
      }, 250);
    });

    input.addEventListener('keydown', (e) => {
      if (!suggestionsEl || suggestionsEl.classList.contains('hidden') || suggestionActionItems.length === 0) {
        if (e.key === 'Escape') {
          closeSuggestions();
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedSuggestionIndex = (selectedSuggestionIndex + 1) % suggestionActionItems.length;
        updateSelectedSuggestion();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedSuggestionIndex = (selectedSuggestionIndex - 1 + suggestionActionItems.length) % suggestionActionItems.length;
        updateSelectedSuggestion();
      } else if (e.key === 'Enter') {
        if (selectedSuggestionIndex >= 0 && selectedSuggestionIndex < suggestionActionItems.length) {
          e.preventDefault();
          suggestionActionItems[selectedSuggestionIndex].onSelect();
        }
      } else if (e.key === 'Escape') {
        closeSuggestions();
      }
    });
  }

  document.addEventListener('click', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('.search-bar-wrapper')) {
      closeSuggestions();
    }
  });

  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      closeSuggestions();
      const query = input?.value.trim() || '';
      if (!query) return;

      if (looksLikeLink(query)) {
        showToast('Paste an artist, album or track name instead of a link', 4000, {
          isError: true,
        });
        return;
      }

      if (!isTidalAuthenticated()) {
        showToast('Sign in with TIDAL to search the catalog', 4000, { isError: true });
        return;
      }

      if (!window.tidal) return;

      const seq = ++currentSearchSeq;
      try {
        let results = getCachedSearch(query);
        if (!results) {
          results = await window.tidal.search(query);
          setCachedSearch(query, results);
        }
        if (seq !== currentSearchSeq) return;
        const topHit = results?.topHit;
        const canOpenTopHit =
          topHit &&
          (topHit.type === 'artist' ||
            topHit.type === 'album' ||
            (topHit.type === 'track' && topHit.albumId));

        if (canOpenTopHit) {
          if (topHit.type === 'artist') {
            setValue(getArtistName(topHit, topHit.title || query));
            await onSelectArtist(String(topHit.id));
          } else if (topHit.type === 'album') {
            setValue(topHit.title || query);
            await onSelectAlbum(String(topHit.id));
          } else {
            setValue(topHit.title || query);
            await onSelectAlbum(String(topHit.albumId));
          }
        } else if (Array.isArray(results?.artists) && results.artists.length > 0) {
          setValue(getArtistName(results.artists[0], query));
          await onSelectArtist(String(results.artists[0].id));
        } else if (Array.isArray(results?.albums) && results.albums.length > 0) {
          setValue(results.albums[0].title || query);
          await onSelectAlbum(String(results.albums[0].id));
        } else if (Array.isArray(results?.tracks) && results.tracks.length > 0 && results.tracks[0].albumId) {
          setValue(results.tracks[0].title || query);
          await onSelectAlbum(String(results.tracks[0].albumId));
        } else {
          showToast(`No results found for "${query}"`, 3500, { isError: true });
        }
      } catch (err) {
        if (seq !== currentSearchSeq) return;
        showToast(extractIpcErrorMessage(err, 'Search failed'), 4500, { isError: true });
      }
    });
  }

  return {
    setActionState,
    setValue,
    focus,
    closeSuggestions,
  };
}
