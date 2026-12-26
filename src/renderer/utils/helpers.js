export function createBadge(text, extraClass = '') {
  const span = document.createElement('span');
  span.className = `tag-badge ${extraClass}`.trim();
  span.textContent = text;
  return span;
}

// The colour classes a quality badge can carry; the base `tag-badge` always stays.
const QUALITY_BADGE_CLASSES = ['quality-max', 'quality-lossless', 'quality-lossy'];

// Tooltip of a quality badge: the measured dimensions of the downloaded stream (`24-bit / 44 kHz`).
export function formatQualityBadgeTitle(dims = '') {
  return String(dims ?? '').trim();
}

// Repaints an already rendered quality badge in place.
export function applyQualityBadge(element, badge) {
  if (!element || !badge) return;

  element.textContent = badge.label || '';
  element.classList.remove(...QUALITY_BADGE_CLASSES);
  if (badge.cls) {
    element.classList.add(badge.cls);
  }

  // A longer or shorter label changes the width of the track list's badge
  // column; the pass runs once for the whole repaint, before the next frame.
  if (typeof element.closest === 'function') {
    queueTrackBadgeWidthSync(element.closest(TRACK_BADGE_SCOPE_SELECTOR));
  }
}

// Elements whose track rows share one quality badge width.
const TRACK_BADGE_SCOPE_SELECTOR = '.tracklists-wrapper, .download-release-tracks-list';

// Width of the longest track quality badge of a list, set on its scope element.
const TRACK_BADGE_WIDTH_VAR = '--track-badge-width';

// Track lists waiting for the width pass of the running task.
const pendingBadgeScopes = new Set();
let badgeScopePassQueued = false;

// Queues one width pass for a track list.
function queueTrackBadgeWidthSync(scope) {
  if (!scope || typeof queueMicrotask !== 'function') return;
  pendingBadgeScopes.add(scope);
  if (badgeScopePassQueued) return;
  badgeScopePassQueued = true;
  queueMicrotask(() => {
    badgeScopePassQueued = false;
    const scopes = Array.from(pendingBadgeScopes);
    pendingBadgeScopes.clear();
    for (const element of scopes) {
      syncTrackBadgeWidth(element);
    }
  });
}

// Gives every quality badge of one track list the width of the longest label of that list.
export function syncTrackBadgeWidth(scope) {
  const root = typeof scope === 'string' ? document.querySelector(scope) : scope;
  if (!root) return 0;

  const badges = Array.from(root.querySelectorAll('.track-badges > .tag-badge'));
  if (badges.length === 0) {
    root.style.removeProperty(TRACK_BADGE_WIDTH_VAR);
    return 0;
  }

  // A list that is off screen (a hidden view) has nothing to measure.
  const scopeRect = root.getBoundingClientRect();
  if (scopeRect.width <= 0 || scopeRect.height <= 0) {
    root.style.removeProperty(TRACK_BADGE_WIDTH_VAR);
    return 0;
  }

  // Remove previous width before measuring so shorter labels shrink back cleanly.
  root.style.removeProperty(TRACK_BADGE_WIDTH_VAR);
  let widest = 0;
  for (const badge of badges) {
    widest = Math.max(widest, badge.getBoundingClientRect().width);
  }
  if (widest <= 0) return 0;

  // To a hundredth of a pixel, rounded up so the widest label never clips.
  const widthPx = Math.ceil(widest * 100) / 100;
  root.style.setProperty(TRACK_BADGE_WIDTH_VAR, `${widthPx}px`);
  return widthPx;
}

// Runs the width pass for every track list on screen (or inside `root`).
export function refreshTrackBadgeWidths(root = document) {
  const scopeRoot = root || document;
  const scopes = new Set();
  if (scopeRoot.nodeType === 1 && scopeRoot.matches(TRACK_BADGE_SCOPE_SELECTOR)) {
    scopes.add(scopeRoot);
  }
  for (const element of scopeRoot.querySelectorAll(TRACK_BADGE_SCOPE_SELECTOR)) {
    scopes.add(element);
  }
  for (const element of scopes) {
    syncTrackBadgeWidth(element);
  }
}

export function renderFacts(
  container,
  facts = [],
  { itemClass = '', labelClass = '', valueClass = '', onLinkContextMenu = null } = {},
) {
  if (!container) return;
  container.innerHTML = '';
  for (const f of facts) {
    const item = document.createElement('div');
    item.className = `fact-item ${itemClass}`.trim();

    const label = document.createElement('div');
    label.className = `fact-label ${labelClass}`.trim();
    label.textContent = f.label;

    const href = typeof f.href === 'string' ? f.href.trim() : '';
    const hasLink = /^https?:\/\//i.test(href);
    const val = document.createElement(hasLink ? 'a' : 'div');
    val.className = `fact-value ${valueClass}`.trim();
    val.textContent = f.value;

    if (hasLink) {
      val.classList.add('fact-value-link');
      val.href = href;
      val.target = '_blank';
      val.rel = 'noopener noreferrer';
      if (typeof f.linkTitle === 'string' && f.linkTitle) {
        val.title = f.linkTitle;
      }
      val.addEventListener('click', (event) => {
        if (typeof window === 'undefined' || typeof window.tidal?.openExternal !== 'function') {
          return;
        }
        event.preventDefault();
        window.tidal.openExternal(href);
      });

      if (typeof onLinkContextMenu === 'function') {
        item.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          event.stopPropagation();
          onLinkContextMenu(event, {
            id: String(f.value ?? '').trim(),
            url: href,
            label: f.label,
          });
        });
      }
    }

    item.appendChild(label);
    item.appendChild(val);
    container.appendChild(item);
  }
}

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

// Mirror of src/main/security.js sanitizeFileName.
export function sanitizeFileName(name) {
  let result = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/:/g, '\uA789')
    .replace(/\//g, '\u2215')
    .replace(/\\/g, '\u2216')
    .replace(/\?/g, '\uFF1F')
    .replace(/\*/g, '\u2217')
    .replace(/</g, '\u2039')
    .replace(/>/g, '\u203A')
    .replace(/\|/g, '\u2223')
    .replace(/"/g, (_match, offset, str) => {
      const prev = offset > 0 ? str[offset - 1] : '';
      return !prev || /[\s([{]/.test(prev) ? '\u201C' : '\u201D';
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (result.endsWith('...')) {
    result = result.replace(/\.{3,}$/, '\u2026');
  }
  result = result.replace(/\.+$/, (dots) => '\u2024'.repeat(dots.length));

  if (WINDOWS_RESERVED_NAME_RE.test(result)) {
    result = result.replace(/^([^.]+)/, '$1_');
  }
  return result;
}

// Bounded LRU cache backed by Map insertion order.
export class LruCache {
  constructor(maxEntries = 50) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new TypeError('maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get(key) {
    if (!this.entries.has(key)) return undefined;
    const value = this.entries.get(key);
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  has(key) {
    return this.entries.has(key);
  }

  set(key, value) {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
    this.entries.set(key, value);
    return this;
  }

  clear() {
    this.entries.clear();
  }

  get size() {
    return this.entries.size;
  }
}

// Strips Electron's IPC wrapper prefix from rejected main-process errors.
export function extractIpcErrorMessage(err, fallback = 'Operation failed') {
  const raw = err && typeof err.message === 'string' ? err.message : '';
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim();
  return cleaned || fallback;
}

export const AUTH_ERROR_KEYS = Object.freeze({
  tidal: 'auth-error:tidal',
});

let toastTimeout = null;
let toastHideTimeout = null;
const shownErrorToasts = new Map();

export function showToast(message, durationMs = 2200, { isError = false } = {}) {
  if (typeof document === 'undefined') return;
  const effectiveMs =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : 2200;

  let toast = document.getElementById('toast-notification');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'toast-notification';
    toast.className = 'toast';
    toast.setAttribute?.('role', 'status');
    toast.setAttribute?.('aria-live', 'polite');
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.toggle('is-error', Boolean(isError));
  toast.classList.remove('hidden', 'show');

  // Force reflow so the enter transition replays.
  void toast.offsetWidth;

  toast.classList.add('show');

  if (toastTimeout) clearTimeout(toastTimeout);
  if (toastHideTimeout) clearTimeout(toastHideTimeout);
  toastTimeout = setTimeout(() => {
    toast.classList.remove('show');
    toastHideTimeout = setTimeout(() => {
      if (!toast.classList.contains('show')) {
        toast.classList.add('hidden');
      }
    }, 280);
  }, effectiveMs);
}

// Shows an error toast once per key/message pair.
export function showErrorToastOnce(key, message, durationMs = 4500) {
  const text = String(message || '').trim();
  if (!text) {
    shownErrorToasts.delete(key);
    return false;
  }
  if (shownErrorToasts.get(key) === text) {
    return false;
  }
  shownErrorToasts.set(key, text);
  showToast(text, durationMs, { isError: true });
  return true;
}
