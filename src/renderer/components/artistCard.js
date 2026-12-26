// Artist navigation tile for the "Fans Also Like" and recent-artist grids.

import { resolveArtistDisplayName } from '../utils/artists.js';

export function createArtistCard({
  id,
  name,
  pictureUrl,
  extraClass = '',
  fallbackName = 'Unknown Artist',
  onClick,
}) {
  const card = document.createElement('div');
  card.className = `similar-artist-card ${extraClass}`.trim();
  if (id) {
    card.dataset.artistId = String(id);
    card.dataset.rawArtistName = String(name || '').trim();
  }
  card.setAttribute('role', 'button');
  card.setAttribute('tabindex', '0');

  const displayName = resolveArtistDisplayName({ id, name }, fallbackName);

  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'similar-artist-avatar-wrap';

  if (pictureUrl) {
    const img = document.createElement('img');
    img.className = 'similar-artist-avatar';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.src = pictureUrl;
    img.onerror = () => {
      img.remove();
    };
    avatarWrap.appendChild(img);
  }
  card.appendChild(avatarWrap);

  const nameEl = document.createElement('div');
  nameEl.className = 'similar-artist-name';
  nameEl.title = displayName || '';

  const nameTextEl = document.createElement('span');
  nameTextEl.className = 'similar-artist-name-text';
  nameTextEl.textContent = displayName || fallbackName;
  nameTextEl.title = displayName || '';
  nameEl.appendChild(nameTextEl);
  card.appendChild(nameEl);

  if (typeof onClick === 'function') {
    const handleSelect = () => {
      if (!id) return;
      onClick(id, displayName);
    };
    card.addEventListener('click', handleSelect);
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleSelect();
      }
    });
  }

  return card;
}
