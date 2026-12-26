import { createArtistCard } from './artistCard.js';

const STORAGE_KEY = 'noxget.recentArtists.v1';
// Five rows of five tiles on the home screen.
const MAX_RECENT_ARTISTS = 25;

function normalizeRecentArtist(artist) {
  if (!artist || typeof artist !== 'object') return null;
  const id = String(artist.id ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  return {
    id,
    name: typeof artist.name === 'string' ? artist.name.trim() : '',
    pictureUrl: typeof artist.pictureUrl === 'string' ? artist.pictureUrl.trim() : '',
  };
}

export function getRecentArtists() {
  if (typeof localStorage === 'undefined') return [];

  let raw = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seen = new Set();
  const artists = [];
  for (const item of parsed) {
    const artist = normalizeRecentArtist(item);
    if (!artist || seen.has(artist.id)) continue;
    seen.add(artist.id);
    artists.push(artist);
    if (artists.length >= MAX_RECENT_ARTISTS) break;
  }
  return artists;
}

function saveRecentArtists(artists) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(artists));
  } catch {
  }
}

export function rememberRecentArtist(artist) {
  const entry = normalizeRecentArtist(artist);
  const previous = getRecentArtists();
  if (!entry) return previous;

  const existing = previous.find((item) => item.id === entry.id) || null;
  const next = [
    {
      id: entry.id,
      name: entry.name || existing?.name || '',
      pictureUrl: entry.pictureUrl || existing?.pictureUrl || '',
    },
    ...previous.filter((item) => item.id !== entry.id),
  ].slice(0, MAX_RECENT_ARTISTS);

  saveRecentArtists(next);
  return next;
}

export function removeRecentArtist(artistId) {
  const id = String(artistId ?? '').trim();
  const previous = getRecentArtists();
  if (!id || !previous.some((item) => item.id === id)) return previous;

  const next = previous.filter((item) => item.id !== id);
  saveRecentArtists(next);
  return next;
}

export function clearRecentArtists() {
  saveRecentArtists([]);
  return [];
}

function createRemoveButton({ artist, onRemove }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'recent-artist-remove';
  button.title = 'Remove from recent artists';
  button.setAttribute('aria-label', `Remove ${artist.name || 'artist'} from recent artists`);
  button.innerHTML = `
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <line x1="18" y1="6" x2="6" y2="18"></line>
      <line x1="6" y1="6" x2="18" y2="18"></line>
    </svg>
  `;
  button.addEventListener('click', (event) => {
    // Prevent bubbling into the parent tile's open-artist click handler.
    event.stopPropagation();
    event.preventDefault();
    if (typeof onRemove === 'function') onRemove();
  });
  return button;
}

function createEmptyNotice() {
  const empty = document.createElement('div');
  empty.className = 'empty-state recent-artists-empty';
  empty.innerHTML = `
    <svg class="empty-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
      <circle cx="12" cy="7" r="4"></circle>
    </svg>
    <div class="empty-title">No Recent Artists</div>
    <div class="empty-text">Artists you open will appear here</div>
  `;
  return empty;
}

export function renderRecentArtists({ grid, onArtistClick, onRemoveArtist }) {
  const artists = getRecentArtists();

  if (grid) {
    grid.innerHTML = '';
    grid.classList.toggle('is-empty', artists.length === 0);

    if (artists.length === 0) {
      grid.appendChild(createEmptyNotice());
    } else {
      for (const artist of artists) {
        const card = createArtistCard({
          id: artist.id,
          name: artist.name,
          fallbackName: '',
          pictureUrl: artist.pictureUrl,
          extraClass: 'recent-artist-card',
          onClick: (artistId) => {
            if (typeof onArtistClick === 'function') onArtistClick(artistId);
          },
        });
        card.appendChild(createRemoveButton({
          artist,
          onRemove: () => {
            removeRecentArtist(artist.id);
            if (typeof onRemoveArtist === 'function') onRemoveArtist(artist.id);
          },
        }));
        grid.appendChild(card);
      }
    }
  }

  return artists;
}
