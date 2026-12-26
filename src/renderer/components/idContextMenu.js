import { showToast } from '../utils/helpers.js';

const COPY_ICON_SVG = `
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
  </svg>
`;

const LINK_ICON_SVG = `
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path>
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path>
  </svg>
`;

let activeMenuEl = null;
let cleanupListeners = null;

async function copyTextToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to execCommand fallback for file:// Electron contexts
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  let ok = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    ok = Boolean(document.execCommand?.('copy'));
  } catch {
    ok = false;
  } finally {
    textarea.remove();
  }

  return ok;
}

// Closes and removes the active ID context menu, if any.
function hideIdContextMenu() {
  if (typeof cleanupListeners === 'function') {
    cleanupListeners();
    cleanupListeners = null;
  }
  if (activeMenuEl) {
    activeMenuEl.remove();
    activeMenuEl = null;
  }
}

function positionMenuAtPoint(menuEl, clientX, clientY) {
  const margin = 8;
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
  const rect = menuEl.getBoundingClientRect();

  const xRaw = Number.isFinite(clientX) ? clientX : 0;
  const yRaw = Number.isFinite(clientY) ? clientY : 0;

  let left = xRaw;
  if (left + rect.width + margin > vw) {
    left = xRaw - rect.width;
  }
  left = Math.max(margin, Math.min(left, vw - rect.width - margin));

  let top = yRaw;
  if (top + rect.height + margin > vh) {
    top = yRaw - rect.height;
  }
  top = Math.max(margin, Math.min(top, vh - rect.height - margin));

  menuEl.style.left = `${Math.round(left)}px`;
  menuEl.style.top = `${Math.round(top)}px`;
}

// Displays a floating context menu for an ID fact with "Copy ID" and "Copy URL".
export function showIdContextMenu(event, { id = '', url = '', label = '' } = {}) {
  const idText = String(id ?? '').trim();
  const urlText = String(url ?? '').trim();
  if (typeof document === 'undefined' || !document.body || (!idText && !urlText)) {
    return;
  }

  hideIdContextMenu();

  const menuEl = document.createElement('div');
  menuEl.className = 'id-context-menu';
  menuEl.setAttribute('role', 'menu');
  menuEl.setAttribute('aria-label', label ? `${label} actions` : 'ID actions');

  const items = [];

  if (idText) {
    const copyIdBtn = document.createElement('button');
    copyIdBtn.type = 'button';
    copyIdBtn.className = 'id-context-menu-item';
    copyIdBtn.setAttribute('role', 'menuitem');
    copyIdBtn.innerHTML = `<span class="id-context-menu-icon">${COPY_ICON_SVG}</span><span>Copy ID</span>`;
    copyIdBtn.addEventListener('click', async () => {
      hideIdContextMenu();
      const copied = await copyTextToClipboard(idText);
      if (copied) {
        showToast(`Copied ${label || 'ID'}`);
      } else {
        showToast('Failed to copy to clipboard', 3000, { isError: true });
      }
    });
    menuEl.appendChild(copyIdBtn);
    items.push(copyIdBtn);
  }

  if (urlText) {
    const copyUrlBtn = document.createElement('button');
    copyUrlBtn.type = 'button';
    copyUrlBtn.className = 'id-context-menu-item';
    copyUrlBtn.setAttribute('role', 'menuitem');
    copyUrlBtn.innerHTML = `<span class="id-context-menu-icon">${LINK_ICON_SVG}</span><span>Copy URL</span>`;
    copyUrlBtn.addEventListener('click', async () => {
      hideIdContextMenu();
      const copied = await copyTextToClipboard(urlText);
      if (copied) {
        showToast('Copied URL');
      } else {
        showToast('Failed to copy to clipboard', 3000, { isError: true });
      }
    });
    menuEl.appendChild(copyUrlBtn);
    items.push(copyUrlBtn);
  }

  menuEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  document.body.appendChild(menuEl);
  activeMenuEl = menuEl;

  positionMenuAtPoint(menuEl, event?.clientX, event?.clientY);

  const onPointerDown = (e) => {
    if (!(e.target instanceof Node) || !menuEl.contains(e.target)) {
      hideIdContextMenu();
    }
  };
  const onDocumentContextMenu = (e) => {
    if (!(e.target instanceof Node) || !menuEl.contains(e.target)) {
      hideIdContextMenu();
    }
  };
  const onKeyDown = (e) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      hideIdContextMenu();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (items.length === 0) return;
      e.preventDefault();
      const activeIdx = items.indexOf(document.activeElement);
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const nextIdx =
        activeIdx === -1
          ? (delta > 0 ? 0 : items.length - 1)
          : (activeIdx + delta + items.length) % items.length;
      items[nextIdx].focus();
    }
  };
  const onViewportChange = () => hideIdContextMenu();

  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('contextmenu', onDocumentContextMenu, true);
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('scroll', onViewportChange, true);
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('blur', onViewportChange);

  cleanupListeners = () => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('contextmenu', onDocumentContextMenu, true);
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('blur', onViewportChange);
  };

  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (activeMenuEl === menuEl) {
        menuEl.classList.add('is-visible');
      }
    });
  } else {
    menuEl.classList.add('is-visible');
  }
}
