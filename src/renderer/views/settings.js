import { formatDate, QUALITY_NAMES } from '../utils/formatters.js';
import {
  extractIpcErrorMessage,
  showToast,
  showErrorToastOnce,
  AUTH_ERROR_KEYS,
} from '../utils/helpers.js';
import {
  getDownloadDirectory,
  setDownloadDirectory,
  clearDownloadDirectory,
  AVAILABLE_FOLDER_TAGS,
  AVAILABLE_TRACK_TAGS,
  getFolderTemplate,
  setFolderTemplate,
  resetFolderTemplate,
  getFolderTemplatePreview,
  getTrackTemplate,
  setTrackTemplate,
  resetTrackTemplate,
  getTrackTemplatePreview,
  COVER_ART_SIZE_OPTIONS,
  MIN_COVER_CUSTOM_SIZE,
  MAX_COVER_CUSTOM_SIZE,
  getEmbedCoverSize,
  setEmbedCoverSize,
  getEmbedCoverCustomSize,
  setEmbedCoverCustomSize,
  getSaveCoverSize,
  setSaveCoverSize,
  getSaveCoverCustomSize,
  setSaveCoverCustomSize,
  getCoverFileName,
  setCoverFileName,
  resetCoverFileName,
  EMBED_TAG_OPTIONS,
  getEmbedTrackTags,
  setEmbedTrackTags,
  ARTIST_SEPARATOR_OPTIONS,
  getArtistSeparator,
  setArtistSeparator,
  getArtistSeparatorOption,
} from '../services/downloadManager.js';
import { initTemplateBuilders } from '../components/templateBuilder.js';

let loginBtn = null;
let logoutBtn = null;
let onLoginSuccessCb = null;
let onLogoutCb = null;
let settingsInitialized = false;
let loginInProgress = false;
let choosingDir = false;

function setLoginButtonBusy(button, busy) {
  if (!button) return;

  const idleLabel = button.dataset.idleLabel || 'Log In';
  const busyLabel = button.dataset.busyLabel || 'Waiting for TIDAL...';
  button.disabled = busy;
  button.classList.toggle('is-loading', busy);
  button.title = busy ? busyLabel : idleLabel;
  button.setAttribute('aria-label', busy ? busyLabel : idleLabel);

  const labelEl = button.querySelector('[data-login-label]');
  if (labelEl) {
    labelEl.textContent = busy
      ? button.dataset.busyText || busyLabel
      : button.dataset.idleText || idleLabel;
  }
}

// Shared TIDAL authorization flow for the Settings and welcome screens.
export async function loginWithTidal({ button = null, onSuccess = null } = {}) {
  if (!window.tidal || loginInProgress) return null;

  loginInProgress = true;
  const welcomeBtn = document.getElementById('btn-welcome-login');
  const buttons = new Set([button, loginBtn, welcomeBtn].filter(Boolean));
  for (const btn of buttons) setLoginButtonBusy(btn, true);
  showErrorToastOnce(AUTH_ERROR_KEYS.tidal, '');

  try {
    const state = await window.tidal.login();

    if (state?.loggedIn) {
      showErrorToastOnce(AUTH_ERROR_KEYS.tidal, '');
      if (typeof onSuccess === 'function') {
        onSuccess(state);
      }
    } else if (state?.reason) {
      showErrorToastOnce(AUTH_ERROR_KEYS.tidal, state.reason);
    }

    return state;
  } catch (err) {
    showErrorToastOnce(AUTH_ERROR_KEYS.tidal, extractIpcErrorMessage(err, 'Authorization failed'));
    return null;
  } finally {
    loginInProgress = false;
    for (const btn of buttons) setLoginButtonBusy(btn, false);
  }
}

export function initSettingsView({
  btnLogin,
  btnLogout,
  onLoginSuccess,
  onLogout,
}) {
  loginBtn = btnLogin;
  logoutBtn = btnLogout;
  onLoginSuccessCb = onLoginSuccess;
  onLogoutCb = onLogout;
  if (settingsInitialized) return;
  settingsInitialized = true;

  if (loginBtn) {
    loginBtn.addEventListener('click', async () => {
      await loginWithTidal({
        button: loginBtn,
        onSuccess: (state) => {
          updateSettingsAuthUI(state);
          if (typeof onLoginSuccessCb === 'function') {
            onLoginSuccessCb(state);
          }
        },
      });
    });
  }

  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      try {
        if (window.tidal) {
          await window.tidal.logout();
        }
        showErrorToastOnce(AUTH_ERROR_KEYS.tidal, '');
        updateSettingsAuthUI(null);
        if (typeof onLogoutCb === 'function') {
          onLogoutCb();
        }
      } catch (err) {
        showToast(extractIpcErrorMessage(err, 'Failed to log out'), 3500, { isError: true });
      }
    });
  }

  // Download directory controls
  const dirWrap = document.getElementById('download-dir-wrap');
  const dirDisplay = document.getElementById('download-dir-display');
  const btnClearDir = document.getElementById('btn-clear-dir');

  const { folderBuilder, trackBuilder } = initTemplateBuilders({
    folderConfig: {
      builderTrackEl: document.getElementById('folder-builder-track'),
      resetButtonEl: document.getElementById('btn-reset-folder-template'),
      pathPreviewEl: document.getElementById('folder-path-preview'),
      availableTags: AVAILABLE_FOLDER_TAGS,
      getTemplate: getFolderTemplate,
      setTemplate: setFolderTemplate,
      resetTemplateToDefault: resetFolderTemplate,
      computePreview: (serialized) => getFolderTemplatePreview(serialized, getDownloadDirectory()),
    },
    trackConfig: {
      builderTrackEl: document.getElementById('track-builder-track'),
      resetButtonEl: document.getElementById('btn-reset-track-template'),
      pathPreviewEl: document.getElementById('track-path-preview'),
      availableTags: AVAILABLE_TRACK_TAGS,
      getTemplate: getTrackTemplate,
      setTemplate: setTrackTemplate,
      resetTemplateToDefault: resetTrackTemplate,
      computePreview: (serialized) => getTrackTemplatePreview(serialized),
    },
    sharedTagsGridEl: document.getElementById('folder-tags-grid'),
  });

  // Embedded track tags (Settings → Track tags): clickable rows in the same list
  // layout as the Download naming palette.
  const embedTagsGridEl = document.getElementById('embed-tags-grid');

  function syncEmbedTagStates() {
    if (!embedTagsGridEl) return;
    const selected = new Set(getEmbedTrackTags());
    for (const btn of embedTagsGridEl.querySelectorAll('.embed-tag-item')) {
      const active = selected.has(btn.dataset.tagKey);
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function renderEmbedTagsUI() {
    if (!embedTagsGridEl) return;
    if (embedTagsGridEl.querySelector('.folder-tag-list')) {
      syncEmbedTagStates();
      return;
    }

    const selected = new Set(getEmbedTrackTags());
    embedTagsGridEl.innerHTML = '';

    const sortedTags = [...EMBED_TAG_OPTIONS].sort((a, b) =>
      a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }),
    );

    const listEl = document.createElement('div');
    listEl.className = 'folder-tag-list';
    listEl.style.setProperty('--tag-list-rows', String(Math.ceil(sortedTags.length / 2)));

    for (const tag of sortedTags) {
      const isSelected = selected.has(tag.key);

      const item = document.createElement('button');
      item.type = 'button';
      item.className = `folder-tag-list-item embed-tag-item${isSelected ? ' is-selected' : ''}`;
      item.dataset.tagKey = tag.key;
      item.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

      const badge = document.createElement('span');
      badge.className = 'folder-tag-list-badge';
      badge.textContent = tag.label;

      const desc = document.createElement('span');
      desc.className = 'folder-tag-list-desc';
      desc.textContent = tag.description || '';

      const example = document.createElement('span');
      example.className = 'folder-tag-list-example';
      example.textContent = tag.example || '';

      item.append(badge, desc, example);
      item.addEventListener('click', () => {
        const next = new Set(getEmbedTrackTags());
        if (next.has(tag.key)) {
          next.delete(tag.key);
        } else {
          next.add(tag.key);
          // Date and Year share the DATE comment, so picking one drops the other.
          if (tag.excludes) next.delete(tag.excludes);
        }
        setEmbedTrackTags([...next]);
        syncEmbedTagStates();
      });

      listEl.appendChild(item);
    }

    embedTagsGridEl.appendChild(listEl);
  }

  renderEmbedTagsUI();

  // Artist separator applied to both ARTIST and ALBUMARTIST tags.
  const artistSeparatorSelectEl = document.getElementById('artist-separator-select');
  const artistSeparatorPreviewEl = document.getElementById('artist-separator-preview');

  function renderArtistSeparatorUI() {
    if (!artistSeparatorSelectEl) return;

    const current = getArtistSeparator();
    artistSeparatorSelectEl.innerHTML = '';

    for (const option of ARTIST_SEPARATOR_OPTIONS) {
      const item = document.createElement('option');
      item.value = option.key;
      item.textContent = option.label;
      item.title = option.description;
      artistSeparatorSelectEl.appendChild(item);
    }

    artistSeparatorSelectEl.value = current;

    // Live ARTIST/ALBUMARTIST preview shown to the right of the picker.
    if (artistSeparatorPreviewEl) {
      const example = getArtistSeparatorOption(current).example;
      artistSeparatorPreviewEl.textContent = example;
      artistSeparatorPreviewEl.title = example;
    }
  }

  if (artistSeparatorSelectEl) {
    artistSeparatorSelectEl.addEventListener('change', () => {
      setArtistSeparator(artistSeparatorSelectEl.value);
      renderArtistSeparatorUI();
    });
  }

  renderArtistSeparatorUI();

  // Album art controls
  const embedCoverSelectEl = document.getElementById('embed-cover-size-select');
  const saveCoverSelectEl = document.getElementById('save-cover-size-select');
  const embedCoverControlEl = document.getElementById('embed-cover-size-control');
  const saveCoverControlEl = document.getElementById('save-cover-size-control');
  const embedCoverCustomInputEl = document.getElementById('embed-cover-custom-size-input');
  const saveCoverCustomInputEl = document.getElementById('save-cover-custom-size-input');
  const coverFilenameGroupEl = document.getElementById('cover-filename-group');
  const coverFilenameInputEl = document.getElementById('cover-filename-input');
  const btnResetCoverFilenameEl = document.getElementById('btn-reset-cover-filename');

  function fillCoverSizeSelect(selectEl, current, labelKey) {
    if (!selectEl) return;

    selectEl.innerHTML = '';
    for (const opt of COVER_ART_SIZE_OPTIONS) {
      const item = document.createElement('option');
      item.value = opt.value;
      item.textContent = opt[labelKey];
      selectEl.appendChild(item);
    }
    selectEl.value = current;
  }

  function bindCustomCoverSizeInput(inputEl, getSize, setSize) {
    if (!inputEl) return;

    inputEl.min = String(MIN_COVER_CUSTOM_SIZE);
    inputEl.max = String(MAX_COVER_CUSTOM_SIZE);

    inputEl.addEventListener('input', () => {
      const value = Number(inputEl.value);
      if (Number.isFinite(value) && value > 0) {
        setSize(value);
      }
    });
    inputEl.addEventListener('blur', () => {
      const clean = getSize();
      inputEl.value = String(clean);
    });
    inputEl.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        inputEl.blur();
      }
    });
  }

  function renderCoverArtSettingsUI() {
    const currentEmbed = getEmbedCoverSize();
    const currentSave = getSaveCoverSize();

    fillCoverSizeSelect(embedCoverSelectEl, currentEmbed, 'embedLabel');
    fillCoverSizeSelect(saveCoverSelectEl, currentSave, 'saveLabel');

    if (embedCoverControlEl) {
      embedCoverControlEl.classList.toggle('is-custom', currentEmbed === 'custom');
    }
    if (saveCoverControlEl) {
      saveCoverControlEl.classList.toggle('is-custom', currentSave === 'custom');
    }
    if (embedCoverCustomInputEl) {
      embedCoverCustomInputEl.value = String(getEmbedCoverCustomSize());
    }
    if (saveCoverCustomInputEl) {
      saveCoverCustomInputEl.value = String(getSaveCoverCustomSize());
    }

    if (coverFilenameGroupEl) {
      coverFilenameGroupEl.classList.toggle('hidden', currentSave === 'off');
    }
  }

  bindCustomCoverSizeInput(embedCoverCustomInputEl, getEmbedCoverCustomSize, setEmbedCoverCustomSize);
  bindCustomCoverSizeInput(saveCoverCustomInputEl, getSaveCoverCustomSize, setSaveCoverCustomSize);

  function focusCustomCoverSizeInput(inputEl) {
    if (!inputEl) return;

    requestAnimationFrame(() => {
      inputEl.focus();
      try {
        inputEl.select();
      } catch {
        // Number inputs may not support select(); focus alone still allows typing.
      }
    });
  }

  if (embedCoverSelectEl) {
    embedCoverSelectEl.addEventListener('change', () => {
      setEmbedCoverSize(embedCoverSelectEl.value);
      renderCoverArtSettingsUI();
      if (embedCoverSelectEl.value === 'custom') {
        focusCustomCoverSizeInput(embedCoverCustomInputEl);
      }
    });
  }

  if (saveCoverSelectEl) {
    saveCoverSelectEl.addEventListener('change', () => {
      setSaveCoverSize(saveCoverSelectEl.value);
      renderCoverArtSettingsUI();
      if (saveCoverSelectEl.value === 'custom') {
        focusCustomCoverSizeInput(saveCoverCustomInputEl);
      }
    });
  }

  if (coverFilenameInputEl) {
    coverFilenameInputEl.value = getCoverFileName();
    coverFilenameInputEl.addEventListener('input', () => {
      setCoverFileName(coverFilenameInputEl.value);
    });
    coverFilenameInputEl.addEventListener('blur', () => {
      const clean = getCoverFileName();
      coverFilenameInputEl.value = clean;
    });
  }

  if (btnResetCoverFilenameEl) {
    btnResetCoverFilenameEl.addEventListener('click', () => {
      const defaultName = resetCoverFileName();
      if (coverFilenameInputEl) {
        coverFilenameInputEl.value = defaultName;
        coverFilenameInputEl.focus();
      }
    });
  }

  renderCoverArtSettingsUI();

  function renderDownloadDirUI() {
    const currentDir = getDownloadDirectory();
    if (dirDisplay) {
      if (currentDir) {
        dirDisplay.textContent = currentDir;
        dirDisplay.title = `${currentDir} • Click to change download directory`;
        dirDisplay.classList.remove('empty');
      } else {
        dirDisplay.textContent = 'Not set (prompt each time)';
        dirDisplay.title = 'Click to choose download directory';
        dirDisplay.classList.add('empty');
      }
    }
    if (btnClearDir) {
      btnClearDir.disabled = !currentDir;
    }
    folderBuilder.syncPreview();
    trackBuilder.syncPreview();
  }

  renderDownloadDirUI();

  if (dirWrap) {
    const chooseDefaultDir = async () => {
      if (!window.tidal?.chooseFolder || choosingDir) return;
      choosingDir = true;
      try {
        const currentDir = getDownloadDirectory();
        const chosen = await window.tidal.chooseFolder({
          title: 'Select Default Download Directory',
          defaultPath: currentDir || undefined,
        });
        if (chosen) {
          setDownloadDirectory(chosen);
          renderDownloadDirUI();
        }
      } catch (err) {
        showToast(extractIpcErrorMessage(err, 'Failed to select folder'), 3500, { isError: true });
      } finally {
        choosingDir = false;
      }
    };

    dirWrap.addEventListener('click', async (event) => {
      if (event.target.closest?.('#btn-clear-dir')) return;
      await chooseDefaultDir();
    });
    dirWrap.addEventListener('keydown', async (event) => {
      if (event.target !== dirWrap) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        await chooseDefaultDir();
      }
    });
  }

  if (btnClearDir) {
    btnClearDir.addEventListener('click', (event) => {
      event.stopPropagation();
      clearDownloadDirectory();
      renderDownloadDirUI();
    });
  }
}

export function updateSettingsAuthUI(state) {
  const accountInfo = document.getElementById('account-info');
  const accountSignedOut = document.getElementById('account-signed-out');
  const accountName = document.getElementById('account-name');
  const accountQuality = document.getElementById('account-quality');
  const accountCountry = document.getElementById('account-country');
  const accountUserId = document.getElementById('account-user-id');
  const accountValidUntil = document.getElementById('account-valid-until');
  const accountRefreshed = document.getElementById('account-refreshed');

  if (!state || !state.loggedIn || !state.login) {
    if (accountSignedOut) accountSignedOut.classList.remove('hidden');
    if (accountInfo) accountInfo.classList.add('hidden');
    if (loginBtn) loginBtn.classList.remove('hidden');
    if (logoutBtn) logoutBtn.classList.add('hidden');

    if (accountName) accountName.textContent = '';
    if (accountQuality) accountQuality.textContent = '—';
    if (accountCountry) accountCountry.textContent = '—';
    if (accountUserId) accountUserId.textContent = '—';
    if (accountValidUntil) accountValidUntil.textContent = '—';
    if (accountRefreshed) accountRefreshed.textContent = '—';
    return;
  }

  const displayName = state.fullName || state.username || state.login;
  if (accountName) accountName.textContent = displayName;

  if (accountQuality) {
    accountQuality.textContent =
      QUALITY_NAMES[state.highestSoundQuality] || state.highestSoundQuality || '—';
  }
  if (accountCountry) accountCountry.textContent = state.countryCode || '—';
  if (accountUserId) accountUserId.textContent = state.userId ? String(state.userId) : '—';

  if (accountValidUntil) accountValidUntil.textContent = formatDate(state.validUntil);
  if (accountRefreshed) accountRefreshed.textContent = formatDate(state.lastRefreshedAt, true);

  if (accountSignedOut) accountSignedOut.classList.add('hidden');
  if (accountInfo) accountInfo.classList.remove('hidden');
  if (loginBtn) loginBtn.classList.add('hidden');
  if (logoutBtn) logoutBtn.classList.remove('hidden');
}

