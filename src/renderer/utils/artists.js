function getTidalArtistId(artistLike) {
  if (!artistLike) return '';
  const raw = typeof artistLike === 'object'
    ? (artistLike.id ?? artistLike.artistId ?? artistLike.tdId ?? '')
    : artistLike;
  const id = String(raw).trim();
  return /^\d+$/.test(id) ? id : '';
}

function normalizeText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).trim();
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveArtistDisplayName(artistLike, fallbackName = '') {
  if (artistLike && typeof artistLike === 'object') {
    for (const candidate of [artistLike.rawName, artistLike.rawArtistName, artistLike.name]) {
      const normalized = normalizeText(candidate);
      if (normalized) return normalized;
    }
    return normalizeText(fallbackName);
  }
  return normalizeText(artistLike) || normalizeText(fallbackName);
}

export function normalizeArtistEntries(artists, fallbackName = '', fallbackId = '') {
  const entries = [];
  const seen = new Map();

  const addEntry = (artist) => {
    let rawName = '';
    let id = '';
    if (typeof artist === 'string' || typeof artist === 'number') {
      rawName = String(artist).trim();
    } else if (artist && typeof artist === 'object') {
      rawName = String(artist.rawName || artist.rawArtistName || artist.name || '').trim();
      id = getTidalArtistId(artist);
    }

    if (!rawName) return;
    const existing = seen.get(rawName);
    if (existing) {
      if (!existing.id && id) existing.id = id;
      return;
    }

    const entry = { id, name: rawName, rawName };
    seen.set(rawName, entry);
    entries.push(entry);
  };

  if (Array.isArray(artists)) {
    for (const artist of artists) addEntry(artist);
  }

  if (entries.length === 0 && Array.isArray(fallbackName)) {
    for (const artist of fallbackName) addEntry(artist);
  }

  if (entries.length === 0) {
    addEntry(fallbackName);
    if (entries.length > 0 && !entries[0].id) {
      entries[0].id = getTidalArtistId({ id: fallbackId });
    }
  }

  return entries;
}

// Prefers the primary artist ID over array order so folder names stay stable.
export function getMainArtistName(album) {
  const artists = normalizeArtistEntries(album?.artists);
  const mainId = getTidalArtistId(album?.artistId || album?.artist?.id || album?.artist);
  const mainArtist = mainId
    ? artists.find((entry) => entry.id === mainId)
    : null;
  if (mainArtist?.name) return mainArtist.name;
  if (artists[0]?.name) return artists[0].name;

  const directArtist = normalizeArtistEntries([album?.artist])[0];
  if (directArtist?.name) return directArtist.name;

  return String(album?.artistName || album?.rawArtistName || '').trim();
}

// Appends artist names to a container as separate spans joined by ", ".
export function appendArtistEntries(container, entries, {
  itemClass = 'track-artist-item',
  onArtistClick = null,
  clickableTitle = '',
} = {}) {
  let rendered = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry?.name) continue;
    if (rendered > 0) {
      container.appendChild(document.createTextNode(', '));
    }

    const item = document.createElement('span');
    item.className = itemClass;
    item.textContent = entry.name;

    if (entry.id) {
      item.dataset.artistId = entry.id;
      item.dataset.rawArtistName = entry.rawName || entry.name;
      if (typeof onArtistClick === 'function') {
        item.classList.add('clickable');
        if (clickableTitle) item.title = clickableTitle;
        item.addEventListener('click', (event) => {
          event.stopPropagation();
          onArtistClick(entry.id);
        });
      }
    }

    container.appendChild(item);
    rendered += 1;
  }
  return rendered;
}
