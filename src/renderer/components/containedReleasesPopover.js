import { composeTitleWithVersion, formatReleaseYear } from '../utils/formatters.js';

const DISC_SVG = `
  <svg class="contained-disc-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="9.5"></circle>
    <circle cx="12" cy="12" r="2.8"></circle>
    <path d="M12 6.2a5.8 5.8 0 0 1 5.8 5.8"></path>
  </svg>
`;

const CHEVRON_RIGHT_SVG = `
  <svg class="contained-item-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <polyline points="9 18 15 12 9 6"></polyline>
  </svg>
`;

let popoverEl = null;
let activeButtonEl = null;
let hideTimer = null;
let listenersInstalled = false;

function cancelHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function scheduleHidePopover() {
  cancelHideTimer();
  hideTimer = setTimeout(() => {
    hideTimer = null;
    hideContainedReleasesPopover();
  }, 160);
}

// Hides the floating contained-releases popover if open.
export function hideContainedReleasesPopover() {
  cancelHideTimer();
  if (activeButtonEl) {
    activeButtonEl.classList.remove('is-popover-open');
    activeButtonEl = null;
  }
  if (popoverEl) {
    popoverEl.classList.remove('is-visible');
    popoverEl.classList.add('hidden');
  }
}

function ensurePopoverElement() {
  if (typeof document === 'undefined' || !document.body) return null;
  if (!popoverEl) {
    popoverEl = document.createElement('div');
    popoverEl.className = 'contained-releases-popover hidden';
    popoverEl.setAttribute('role', 'dialog');
    popoverEl.setAttribute('aria-label', 'Contained in releases');
    popoverEl.addEventListener('mouseenter', () => {
      cancelHideTimer();
    });
    popoverEl.addEventListener('mouseleave', () => {
      scheduleHidePopover();
    });
    popoverEl.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!popoverEl || popoverEl.classList.contains('hidden')) return;
        const active = document.activeElement;
        if (active instanceof Node && (popoverEl.contains(active) || activeButtonEl?.contains(active))) {
          return;
        }
        hideContainedReleasesPopover();
      }, 0);
    });
    document.body.appendChild(popoverEl);
  }

  if (!listenersInstalled) {
    listenersInstalled = true;
    window.addEventListener('resize', () => {
      if (popoverEl && !popoverEl.classList.contains('hidden')) hideContainedReleasesPopover();
    });
    window.addEventListener('blur', () => {
      if (popoverEl && !popoverEl.classList.contains('hidden')) hideContainedReleasesPopover();
    });
    document.addEventListener(
      'scroll',
      (e) => {
        if (!popoverEl || popoverEl.classList.contains('hidden')) return;
        if (e.target instanceof Node && popoverEl.contains(e.target)) return;
        hideContainedReleasesPopover();
      },
      true,
    );
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && popoverEl && !popoverEl.classList.contains('hidden')) {
        const anchor = activeButtonEl;
        hideContainedReleasesPopover();
        anchor?.focus?.();
      }
    });
    document.addEventListener('click', (e) => {
      if (!popoverEl || popoverEl.classList.contains('hidden')) return;
      const target = e.target;
      if (
        target instanceof Node &&
        (popoverEl.contains(target) || activeButtonEl?.contains(target))
      ) {
        return;
      }
      hideContainedReleasesPopover();
    });
  }

  return popoverEl;
}

function positionPopover(popover, anchorBtn) {
  const rect = anchorBtn.getBoundingClientRect();
  const margin = 12;
  const gap = 8;

  popover.style.left = '0px';
  popover.style.top = '0px';
  popover.classList.remove('hidden');

  const popRect = popover.getBoundingClientRect();
  const width = popRect.width || 290;
  const height = popRect.height || 140;

  // Prefer opening to the left of the disc button; flip right if needed.
  let left = rect.left - width - gap;
  if (left < margin) {
    left = Math.min(window.innerWidth - width - margin, rect.right + gap);
  }
  left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));

  let top = rect.top + rect.height / 2 - height / 2;
  top = Math.max(margin, Math.min(top, window.innerHeight - height - margin));

  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
  popover.classList.add('is-visible');
}

function showPopoverForButton(buttonEl, releases, onOpenAlbum) {
  const popover = ensurePopoverElement();
  if (!popover || !buttonEl || !Array.isArray(releases) || releases.length === 0) return;

  cancelHideTimer();
  if (activeButtonEl && activeButtonEl !== buttonEl) {
    activeButtonEl.classList.remove('is-popover-open');
  }
  activeButtonEl = buttonEl;
  buttonEl.classList.add('is-popover-open');

  popover.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'contained-popover-header';

  const headerTitle = document.createElement('span');
  headerTitle.textContent = 'Included in';
  header.appendChild(headerTitle);

  if (releases.length > 1) {
    const countEl = document.createElement('span');
    countEl.className = 'contained-popover-count';
    countEl.textContent = String(releases.length);
    header.appendChild(countEl);
  }

  const list = document.createElement('div');
  list.className = 'contained-popover-list';

  for (const rel of releases) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'contained-release-item';

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'contained-item-cover-wrap';
    if (rel.coverUrl) {
      const img = document.createElement('img');
      img.className = 'contained-item-cover';
      img.src = rel.coverUrl;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.draggable = false;
      img.onerror = () => {
        img.remove();
      };
      thumbWrap.appendChild(img);
    }

    const info = document.createElement('div');
    info.className = 'contained-item-info';

    const titleEl = document.createElement('div');
    titleEl.className = 'contained-item-title';
    const fullTitle = composeTitleWithVersion(rel.title, rel.version ?? rel.rawVersion) || 'Untitled';
    titleEl.textContent = fullTitle;
    titleEl.title = fullTitle;

    const metaEl = document.createElement('div');
    metaEl.className = 'contained-item-meta';
    const typeLabel = String(rel.type || 'ALBUM').toUpperCase();
    const year = formatReleaseYear(rel.releaseDate || rel.rawReleaseDate);
    metaEl.textContent = year ? `${typeLabel} · ${year}` : typeLabel;

    info.appendChild(titleEl);
    info.appendChild(metaEl);

    const arrowWrap = document.createElement('span');
    arrowWrap.className = 'contained-item-arrow';
    arrowWrap.innerHTML = CHEVRON_RIGHT_SVG;

    item.appendChild(thumbWrap);
    item.appendChild(info);
    item.appendChild(arrowWrap);

    item.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideContainedReleasesPopover();
      if (typeof onOpenAlbum === 'function' && rel.id) {
        onOpenAlbum(String(rel.id));
      }
    });
    item.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const items = Array.from(list.querySelectorAll('.contained-release-item'));
      const idx = items.indexOf(item);
      if (idx === -1 || items.length === 0) return;
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      items[(idx + delta + items.length) % items.length].focus();
    });

    list.appendChild(item);
  }

  popover.appendChild(header);
  popover.appendChild(list);

  positionPopover(popover, buttonEl);
}

// Attaches or updates the middle-right disc icon button on a release card.
export function attachContainedReleasesButton(cardEl, releases = [], { onOpenAlbum = null } = {}) {
  if (!cardEl) return null;

  const list = Array.isArray(releases) ? releases.filter((r) => r && r.id) : [];
  const existing = cardEl.querySelector('.album-contained-btn');

  if (list.length === 0) {
    if (existing) {
      if (activeButtonEl === existing) {
        hideContainedReleasesPopover();
      }
      existing.remove();
    }
    cardEl.classList.remove('has-contained-btn');
    return null;
  }

  cardEl.classList.add('has-contained-btn');

  if (existing) {
    if (activeButtonEl === existing) {
      hideContainedReleasesPopover();
    }
    existing.remove();
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'album-contained-btn';
  const label = `Included in ${list.length} release${list.length === 1 ? '' : 's'}`;
  btn.setAttribute('aria-label', label);
  btn.innerHTML = DISC_SVG;

  btn.addEventListener('mouseenter', () => {
    showPopoverForButton(btn, list, onOpenAlbum);
  });
  btn.addEventListener('mouseleave', () => {
    scheduleHidePopover();
  });
  btn.addEventListener('focus', () => {
    showPopoverForButton(btn, list, onOpenAlbum);
  });
  btn.addEventListener('blur', (e) => {
    const next = e.relatedTarget;
    if (next instanceof Node && popoverEl?.contains(next)) return;
    scheduleHidePopover();
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      showPopoverForButton(btn, list, onOpenAlbum);
      popoverEl?.querySelector('.contained-release-item')?.focus();
    }
  });
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activeButtonEl === btn && popoverEl && !popoverEl.classList.contains('hidden')) {
      hideContainedReleasesPopover();
    } else {
      showPopoverForButton(btn, list, onOpenAlbum);
    }
  });

  cardEl.appendChild(btn);
  return btn;
}
