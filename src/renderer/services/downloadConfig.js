import { sanitizeFileName } from '../utils/helpers.js';
import { getMainArtistName } from '../utils/artists.js';
import {
  composeTitleWithVersion,
  getAlbumQualityBadge,
  getTrackQualityBadge,
  MIXED_QUALITY_MARK,
} from '../utils/formatters.js';

const DOWNLOAD_DIR_KEY = 'tdl_download_directory';
const FOLDER_TEMPLATE_KEY = 'tdl_folder_structure_template';
const TRACK_TEMPLATE_KEY = 'tdl_track_structure_template';
const EMBED_COVER_SIZE_KEY = 'tdl_embed_cover_size';
const SAVE_COVER_SIZE_KEY = 'tdl_save_cover_size';
const EMBED_COVER_CUSTOM_SIZE_KEY = 'tdl_embed_cover_custom_size';
const SAVE_COVER_CUSTOM_SIZE_KEY = 'tdl_save_cover_custom_size';
const COVER_FILE_NAME_KEY = 'tdl_cover_file_name';
const EMBED_TAGS_KEY = 'tdl_embed_track_tags';
const ARTIST_SEPARATOR_KEY = 'tdl_artist_separator';
const EMBED_TAGS_STORAGE_VERSION = 3;

const DEFAULT_FOLDER_TEMPLATE = '%albumartist%\\%year% - %album%';
const DEFAULT_TRACK_TEMPLATE = '%tracknumber% - %title%';
const DEFAULT_EMBED_COVER_SIZE = 'custom';
const DEFAULT_SAVE_COVER_SIZE = 'custom';
const DEFAULT_COVER_CUSTOM_SIZE = 1280;
export const MIN_COVER_CUSTOM_SIZE = 16;
export const MAX_COVER_CUSTOM_SIZE = 8192;
export const DEFAULT_COVER_FILE_NAME = 'Cover';

export const COVER_ART_SIZE_OPTIONS = [
  { value: 'off', embedLabel: 'None', saveLabel: 'None' },
  { value: 'origin', embedLabel: 'Original', saveLabel: 'Original' },
  { value: 'custom', embedLabel: 'Custom', saveLabel: 'Custom' },
];

// Largest side of a cover dimension string (`1280` or the legacy `1280x1280`), clamped to the range main accepts.
function getCoverSizeMaxDimension(value) {
  if (!value || value === 'off' || value === 'origin' || value === 'custom') return null;
  const match = /^(\d+)(?:x(\d+))?$/i.exec(String(value).trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = match[2] ? Number(match[2]) : width;
  const max = Math.max(width, height);
  if (!Number.isFinite(max) || max <= 0) return null;
  return Math.min(Math.max(Math.round(max), MIN_COVER_CUSTOM_SIZE), MAX_COVER_CUSTOM_SIZE);
}

function normalizeCoverCustomSize(value, fallback = DEFAULT_COVER_CUSTOM_SIZE) {
  return getCoverSizeMaxDimension(value) ?? fallback;
}

function normalizeCoverSizeMode(value, fallback = DEFAULT_EMBED_COVER_SIZE) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (raw === 'off') return 'off';
  if (raw === 'origin') return 'origin';
  if (raw === 'custom' || /^\d+(?:x\d+)?$/i.test(raw)) return 'custom';
  return fallback;
}

function safeGetItem(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key, value) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveItem(key) {
  try {
    if (typeof localStorage === 'undefined') return false;
    localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function migrateLegacyCoverSize(storageKey, customKey) {
  const saved = safeGetItem(storageKey);
  const normalized = normalizeCoverSizeMode(saved);
  if (normalized !== 'custom' || !saved || String(saved).trim().toLowerCase() === 'custom') {
    return;
  }
  const dimension = getCoverSizeMaxDimension(saved);
  if (dimension && !safeGetItem(customKey)) {
    safeSetItem(customKey, String(dimension));
  }
  safeSetItem(storageKey, 'custom');
}

// FLAC tags selectable in Settings → Track tags.
export const EMBED_TAG_OPTIONS = [
  { key: 'album_artist', field: 'album_artist', label: 'Album artist', description: 'Release artist', example: 'Falling in Reverse', defaultOn: true },
  { key: 'album', field: 'album', label: 'Album title', description: 'Release title', example: 'Popular Monster', defaultOn: true },
  { key: 'copyright', field: 'copyright', label: 'Copyright', description: 'Release copyright line', example: '℗ 2024 Epitaph', defaultOn: true },
  { key: 'disc_number', field: 'disc', label: 'Disc number', description: 'Volume number of the track', example: '1', defaultOn: true },
  { key: 'disc_total', field: 'disctotal', label: 'Disc total', description: 'Number of volumes in the release', example: '1', defaultOn: false },
  { key: 'itunesadvisory', field: 'itunesadvisory', label: 'Explicit', description: '1 for explicit tracks, 0 for clean', example: '1', defaultOn: false },
  { key: 'isrc', field: 'isrc', label: 'ISRC', description: 'International Standard Recording Code', example: 'USEP42400001', defaultOn: true },
  { key: 'artist', field: 'artist', label: 'Track artist', description: 'Track artist(s)', example: 'Falling in Reverse', defaultOn: true },
  { key: 'track_number', field: 'track', label: 'Track number', description: 'Track position in the release', example: '01', defaultOn: true },
  { key: 'title', field: 'title', label: 'Track title', description: 'Track title', example: 'Prequel', defaultOn: true },
  { key: 'track_total', field: 'tracktotal', label: 'Track total', description: 'Number of tracks in the release', example: '12', defaultOn: false },
  { key: 'barcode', field: 'barcode', label: 'UPC', description: 'Release UPC stored as the BARCODE tag', example: '0045778791460', defaultOn: false },
  { key: 'url', field: 'url', label: 'URL', description: 'Link to the release on TIDAL', example: 'tidal.com/album/379717706', defaultOn: false },
  { key: 'date', field: 'date', label: 'Date', description: 'Full release date (YYYY-MM-DD)', example: '2024-08-16', defaultOn: false, excludes: 'year' },
  { key: 'year', field: 'date', label: 'Year', description: 'Release year (YYYY)', example: '2024', defaultOn: true, excludes: 'date' },
];

const DEFAULT_EMBED_TAG_KEYS = EMBED_TAG_OPTIONS
  .filter((tag) => tag.defaultOn)
  .map((tag) => tag.key);

export const ARTIST_SEPARATOR_OPTIONS = [
  { key: 'comma', label: ',', description: 'Comma', example: 'Falling in Reverse, Tech N9ne, Alex Terrible' },
  { key: 'semicolon', label: ';', description: 'Semicolon', example: 'Falling in Reverse; Tech N9ne; Alex Terrible' },
  { key: 'bullet', label: '•', description: 'Bullet', example: 'Falling in Reverse • Tech N9ne • Alex Terrible' },
  { key: 'pipe', label: '|', description: 'Pipe', example: 'Falling in Reverse | Tech N9ne | Alex Terrible' },
  {
    key: 'feat',
    label: 'feat',
    description: 'First artist feat. the guests',
    example: 'Falling in Reverse feat. Tech N9ne, Alex Terrible',
  },
];

export const DEFAULT_ARTIST_SEPARATOR = 'comma';

export const AVAILABLE_FOLDER_TAGS = [
  { key: 'albumartist', label: 'Album artist', example: 'Falling in Reverse', description: 'Main release artist' },
  { key: 'albumid', label: 'Album ID', example: '379717706', description: 'TIDAL Album ID' },
  { key: 'album', label: 'Album title', example: 'Popular Monster', description: 'Release title' },
  { key: 'date', label: 'Date', example: '2024-08-16', description: 'Full release date (YYYY-MM-DD)' },
  { key: 'explicit', label: 'Explicit', example: 'Explicit', description: 'Full explicit label (empty if not explicit)' },
  { key: 'e', label: 'Explicit (E)', example: 'E', description: 'Short explicit label (empty if not explicit)' },
  { key: 'quality', label: 'Quality', example: '24-44', description: 'Stream quality: bit depth and sample rate in kHz' },
  { key: 'upc', label: 'UPC', example: '0045778791460', description: 'Release UPC code' },
  { key: 'year', label: 'Year', example: '2024', description: 'Release year (YYYY)' },
];

export const AVAILABLE_TRACK_TAGS = [
  ...AVAILABLE_FOLDER_TAGS,
  { key: 'artist', label: 'Track artist', example: 'Falling in Reverse', description: 'Track artist(s)' },
  { key: 'tracknumber', label: 'Track number', example: '01', description: 'Zero-padded track number (01, 02...)' },
  { key: 'title', label: 'Track title', example: 'Prequel', description: 'Track title' },
].sort((a, b) => a.label.localeCompare(b.label, 'en', { sensitivity: 'base' }));

const LEGACY_TAG_KEY_MAP = Object.freeze({
  album_artist: 'albumartist',
  album_id: 'albumid',
  album_title: 'album',
  explicit_short: 'e',
  track_number: 'tracknumber',
  track_title: 'title',
  track_artist: 'artist',
});

function normalizeTagKey(rawKey) {
  const lower = String(rawKey ?? '').toLowerCase();
  return LEGACY_TAG_KEY_MAP[lower] || lower;
}

// Rewrites a stored template to the current tag keys: the brace syntax becomes `%tag%` and the aliases above map to their tag.
export function migrateLegacyTemplate(raw) {
  const str = String(raw ?? '');
  if (!str) return '';
  return str
    .replace(/\{([a-z0-9_]+)\}/gi, (_match, key) => `%${normalizeTagKey(key)}%`)
    .replace(/%([a-z0-9_]+)%/gi, (match, key) => {
      const normalized = normalizeTagKey(key);
      return normalized === String(key).toLowerCase() ? match : `%${normalized}%`;
    });
}

const EXAMPLE_TAG_MAP = Object.freeze(
  Object.fromEntries(AVAILABLE_TRACK_TAGS.map((tag) => [tag.key, tag.example])),
);

export function getDownloadDirectory() {
  return safeGetItem(DOWNLOAD_DIR_KEY) || '';
}

export function setDownloadDirectory(dir) {
  if (!dir) {
    safeRemoveItem(DOWNLOAD_DIR_KEY);
  } else {
    safeSetItem(DOWNLOAD_DIR_KEY, String(dir).trim());
  }
}

export function clearDownloadDirectory() {
  safeRemoveItem(DOWNLOAD_DIR_KEY);
}

export function getFolderTemplate() {
  const saved = safeGetItem(FOLDER_TEMPLATE_KEY);
  return saved !== null ? migrateLegacyTemplate(saved) : DEFAULT_FOLDER_TEMPLATE;
}

export function setFolderTemplate(template) {
  safeSetItem(FOLDER_TEMPLATE_KEY, String(template ?? ''));
}

export function resetFolderTemplate() {
  safeSetItem(FOLDER_TEMPLATE_KEY, DEFAULT_FOLDER_TEMPLATE);
  return DEFAULT_FOLDER_TEMPLATE;
}

export function getTrackTemplate() {
  const saved = safeGetItem(TRACK_TEMPLATE_KEY);
  return saved !== null ? migrateLegacyTemplate(saved) : DEFAULT_TRACK_TEMPLATE;
}

export function setTrackTemplate(template) {
  safeSetItem(TRACK_TEMPLATE_KEY, String(template ?? ''));
}

export function resetTrackTemplate() {
  safeSetItem(TRACK_TEMPLATE_KEY, DEFAULT_TRACK_TEMPLATE);
  return DEFAULT_TRACK_TEMPLATE;
}

export function getEmbedCoverSize() {
  if (typeof localStorage === 'undefined') return DEFAULT_EMBED_COVER_SIZE;
  migrateLegacyCoverSize(EMBED_COVER_SIZE_KEY, EMBED_COVER_CUSTOM_SIZE_KEY);
  return normalizeCoverSizeMode(safeGetItem(EMBED_COVER_SIZE_KEY));
}

export function setEmbedCoverSize(size) {
  safeSetItem(EMBED_COVER_SIZE_KEY, normalizeCoverSizeMode(size));
}

export function getEmbedCoverCustomSize() {
  if (typeof localStorage === 'undefined') return DEFAULT_COVER_CUSTOM_SIZE;
  return normalizeCoverCustomSize(safeGetItem(EMBED_COVER_CUSTOM_SIZE_KEY));
}

export function setEmbedCoverCustomSize(size) {
  safeSetItem(EMBED_COVER_CUSTOM_SIZE_KEY, String(normalizeCoverCustomSize(size)));
}

export function getSaveCoverSize() {
  if (typeof localStorage === 'undefined') return DEFAULT_SAVE_COVER_SIZE;
  migrateLegacyCoverSize(SAVE_COVER_SIZE_KEY, SAVE_COVER_CUSTOM_SIZE_KEY);
  return normalizeCoverSizeMode(safeGetItem(SAVE_COVER_SIZE_KEY));
}

export function setSaveCoverSize(size) {
  safeSetItem(SAVE_COVER_SIZE_KEY, normalizeCoverSizeMode(size));
}

export function getSaveCoverCustomSize() {
  if (typeof localStorage === 'undefined') return DEFAULT_COVER_CUSTOM_SIZE;
  return normalizeCoverCustomSize(safeGetItem(SAVE_COVER_CUSTOM_SIZE_KEY));
}

export function setSaveCoverCustomSize(size) {
  safeSetItem(SAVE_COVER_CUSTOM_SIZE_KEY, String(normalizeCoverCustomSize(size)));
}

export function getCoverFileName() {
  const saved = safeGetItem(COVER_FILE_NAME_KEY);
  return saved !== null && saved.trim() ? saved.trim() : DEFAULT_COVER_FILE_NAME;
}

export function setCoverFileName(name) {
  const cleaned = sanitizeFileName(String(name ?? '').trim()).replace(/\.jpe?g$/i, '');
  safeSetItem(COVER_FILE_NAME_KEY, cleaned || DEFAULT_COVER_FILE_NAME);
}

export function resetCoverFileName() {
  safeSetItem(COVER_FILE_NAME_KEY, DEFAULT_COVER_FILE_NAME);
  return DEFAULT_COVER_FILE_NAME;
}

function sanitizeEmbedTagKeys(entries) {
  const allowed = new Map(EMBED_TAG_OPTIONS.map((tag) => [tag.key, tag]));
  const selected = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== 'string') continue;
    const key = entry.trim();
    const definition = allowed.get(key);
    if (!definition || selected.includes(key)) continue;
    // Date and Year share the DATE comment, so the first one selected wins.
    if (definition.excludes && selected.includes(definition.excludes)) continue;
    selected.push(key);
  }
  return selected;
}

function persistEmbedTrackTags(keys) {
  const payload = { version: EMBED_TAGS_STORAGE_VERSION, tags: sanitizeEmbedTagKeys(keys) };
  safeSetItem(EMBED_TAGS_KEY, JSON.stringify(payload));
  return [...payload.tags];
}

export function getEmbedTrackTags() {
  const raw = safeGetItem(EMBED_TAGS_KEY);
  if (raw === null) return [...DEFAULT_EMBED_TAG_KEYS];

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [...DEFAULT_EMBED_TAG_KEYS];
  }

  const isLegacyArray = Array.isArray(parsed);
  const entries = isLegacyArray ? parsed : parsed?.tags;
  if (!Array.isArray(entries)) return [...DEFAULT_EMBED_TAG_KEYS];

  const selected = sanitizeEmbedTagKeys(entries);
  if (isLegacyArray && !selected.includes('title')) {
    selected.unshift('title');
  }
  return selected;
}

export function setEmbedTrackTags(keys) {
  persistEmbedTrackTags(keys);
}

export function getArtistSeparator() {
  const stored = safeGetItem(ARTIST_SEPARATOR_KEY);
  return ARTIST_SEPARATOR_OPTIONS.some((option) => option.key === stored)
    ? stored
    : DEFAULT_ARTIST_SEPARATOR;
}

export function setArtistSeparator(key) {
  const next = ARTIST_SEPARATOR_OPTIONS.some((option) => option.key === key)
    ? key
    : DEFAULT_ARTIST_SEPARATOR;
  safeSetItem(ARTIST_SEPARATOR_KEY, next);
}

export function getArtistSeparatorOption(key = getArtistSeparator()) {
  return (
    ARTIST_SEPARATOR_OPTIONS.find((option) => option.key === key) ||
    ARTIST_SEPARATOR_OPTIONS.find((option) => option.key === DEFAULT_ARTIST_SEPARATOR)
  );
}

// Resolves the cover URL for an enabled cover mode.
export function resolveCoverUrlForSize(album = null, track = null, size = 'origin') {
  if (!size || size === 'off') return null;

  const coverId =
    album?.coverId ||
    album?.cover ||
    track?.album?.coverId ||
    track?.album?.cover ||
    track?.coverId ||
    null;
  if (coverId && typeof coverId === 'string') {
    return `https://resources.tidal.com/images/${coverId.replace(/-/g, '/')}/origin.jpg`;
  }

  const rawUrl =
    album?.coverUrlLarge ||
    album?.coverUrl ||
    track?.coverUrlLarge ||
    track?.coverUrl ||
    track?.album?.coverUrlLarge ||
    track?.album?.coverUrl ||
    null;

  if (rawUrl && typeof rawUrl === 'string') {
    return rawUrl.replace(/\/(?:\d+x\d+|origin)\.jpg$/i, '/origin.jpg');
  }

  return null;
}

function formatSampleRateTag(sr) {
  const num = Number(sr);
  if (!num || num <= 0) return '44';
  return String(Math.floor(num / 1000));
}

// The display/file title of a track, with TIDAL's separate `version` folded in verbatim (`Song.
export function getTrackTitle(track) {
  if (!track) return 'Untitled';
  return (
    composeTitleWithVersion(
      track.title || track.rawTitle,
      track.version ?? track.rawVersion,
    ) || 'Untitled'
  );
}

function firstNonEmptyText(...values) {
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return '';
}

// The display title of a release, with its separate `version` folded in (`BEST OF (Volume 1)`) exactly like the release card shows it.
export function getAlbumTitle(album = {}, track = null, fallback = 'Album') {
  const title = firstNonEmptyText(
    album?.title,
    album?.rawTitle,
    track?.albumTitle,
    track?.album?.title,
    track?.album?.rawTitle,
  );
  const version = firstNonEmptyText(
    album?.version,
    album?.rawVersion,
    track?.album?.version,
    track?.album?.rawVersion,
  );
  return composeTitleWithVersion(title, version) || fallback;
}

// Value of `%albumid%`: TIDAL's numeric release id.
function resolveAlbumIdTag(album = {}, track = null) {
  const directId = album?.id ?? album?.albumId ?? track?.albumId ?? track?.album?.id;
  return directId ? String(directId) : '';
}

function buildTagValueMap(album = {}, track = null, trackIndex = 0, { isTrackTemplate = false } = {}) {
  const tags = Array.isArray(album.mediaTags) ? album.mediaTags : [];
  const trackTags = Array.isArray(track?.mediaTags) ? track.mediaTags : [];
  const isHiRes =
    tags.includes('HIRES_LOSSLESS') ||
    trackTags.includes('HIRES_LOSSLESS') ||
    album.audioQuality === 'HI_RES_LOSSLESS' ||
    track?.audioQuality === 'HI_RES_LOSSLESS' ||
    (album.bitDepth && album.bitDepth > 16) ||
    (track?.bitDepth && track.bitDepth > 16);

  const bitDepthNum = track?.bitDepth || album.bitDepth || (isHiRes ? 24 : 16);
  const sampleRateNum = track?.sampleRate || album.sampleRate || 44100;
  const rawReleaseDate = album.releaseDate || album.rawReleaseDate || track?.album?.releaseDate || '';
  const releaseDateStr = rawReleaseDate ? String(rawReleaseDate).trim().slice(0, 10) : '';
  const yearMatch = releaseDateStr.match(/^(\d{4})/);
  const yearStr = yearMatch ? yearMatch[1] : '';
  const isExplicit = isTrackTemplate && track?.explicit !== undefined
    ? Boolean(track.explicit)
    : Boolean(album.explicit || track?.explicit);
  const trackNumRaw = track?.trackNumber || (trackIndex + 1) || 1;
  const trackNumPadded = String(trackNumRaw).padStart(2, '0');

  return {
    tracknumber: trackNumPadded,
    artist: track?.artistName || album.artistName || 'Unknown Artist',
    title: getTrackTitle(track),
    albumartist: album.artistName || track?.artistName || 'Unknown Artist',
    album: getAlbumTitle(album, track),
    // The `%version%` tag is gone from the palette; the empty value keeps a
    // stored legacy template from leaving a literal token in a file name.
    version: '',
    date: releaseDateStr,
    year: yearStr,
    // The `%genre%` tag is gone from the palette (TIDAL does not report a genre for releases).
    genre: '',
    // `%quality%` defaults to TIDAL's claim; template resolvers override it with `options.quality` when measured.
    quality: `${bitDepthNum}-${formatSampleRateTag(sampleRateNum)}`,
    explicit: isExplicit ? 'Explicit' : '',
    e: isExplicit ? 'E' : '',
    upc: album.upc ? String(album.upc) : '',
    albumid: resolveAlbumIdTag(album, track),
  };
}

// Unwrap brackets that contain nothing but an empty placeholder slot.
const EMPTY_BRACKETED_SLOT = /\([\s\-–—_\u0000]*\u0000[\s\-–—_\u0000]*\)|\[[\s\-–—_\u0000]*\u0000[\s\-–—_\u0000]*\]|\{[\s\-–—_\u0000]*\u0000[\s\-–—_\u0000]*\}/g;

function cleanFolderSegment(segment) {
  const cleaned = segment
    .replace(/\u0000(?:\s*\u0000)+/g, '\u0000')
    .replace(EMPTY_BRACKETED_SLOT, '\u0000')
    .replace(/(?:\s*[-–—_]\s*)\u0000(?=\s*$|\s*[-–—_\\/\[\]()])/g, '')
    .replace(/(^|[\[(\{]\s*)\u0000(?:\s*[-–—_]\s*)/g, '$1')
    .replace(/\u0000+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitizeFileName(cleaned);
}

function interpolateTemplateSegments(rawTemplate, valueMap) {
  const rawSegments = rawTemplate.split(/[\\/]+/).filter((s) => s.trim().length > 0);
  const resolvedSegments = [];

  for (const rawSeg of rawSegments) {
    const interpolated = rawSeg.replace(/%([a-z0-9_]+)%|\{([a-z0-9_]+)\}/gi, (match, pctKey, braceKey) => {
      const normalizedKey = normalizeTagKey(pctKey || braceKey);
      if (Object.prototype.hasOwnProperty.call(valueMap, normalizedKey)) {
        const rawVal = String(valueMap[normalizedKey] ?? '')
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .replace(/\//g, '\u2215')
          .replace(/\\/g, '\u2216')
          .trim();
        return rawVal || '\u0000';
      }
      return match;
    });

    const cleaned = cleanFolderSegment(interpolated);
    if (cleaned) {
      resolvedSegments.push(cleaned);
    }
  }

  return resolvedSegments;
}

// The pair a finished download states in the `%quality%` slot of its folder and track names.
export function resolveFolderQualityValue(quality = {}) {
  const bitDepth = Number(quality?.bitDepth);
  const sampleRate = Number(quality?.sampleRate);
  if (!Number.isFinite(bitDepth) || bitDepth <= 0) return '';
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return '';
  const label = `${Math.round(bitDepth)}-${formatSampleRateTag(sampleRate)}`;
  const mixed = quality?.qualityMixed === true || quality?.mixed === true;
  return mixed ? `${label}${MIXED_QUALITY_MARK}` : label;
}

// Whether a track payload states anything about its quality.
function hasTrackQualityHint(track) {
  if (!track || typeof track !== 'object') return false;
  const tags = Array.isArray(track.mediaTags) ? track.mediaTags : [];
  return Boolean(
    tags.length ||
      String(track.audioQuality || '').trim() ||
      Number(track.bitDepth) > 0 ||
      Number(track.sampleRate) > 0 ||
      track.qualityMeasured === true,
  );
}

// The track whose quality names the release folder.
function resolveFolderQualityTrack(album, track) {
  const tracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const first = tracks.find((item) => item && typeof item === 'object');
  if (first) return first;
  return track && typeof track === 'object' ? track : null;
}

// The fallback value of the `%quality%` slot when no measured pair is known.
function resolveFolderQualityClaim(album, track) {
  const firstTrack = resolveFolderQualityTrack(album, track);
  const badge = hasTrackQualityHint(firstTrack) ? getTrackQualityBadge(firstTrack) : null;
  if (badge?.label && badge.cls !== 'quality-lossy') return badge.label;
  const hasAlbum = Boolean(
    album && typeof album === 'object' && (album.id || album.title || album.audioQuality || album.mediaTags),
  );
  const source = hasAlbum ? album : (firstTrack || {});
  return getAlbumQualityBadge(source).label || 'HIFI';
}

export function getPathSep(pathHint = '') {
  const hint = String(pathHint || '').trim();
  if (hint.startsWith('/')) return '/';
  if (/^[a-zA-Z]:[\\/]/.test(hint)) return '\\';
  if (typeof window !== 'undefined' && window.tidal?.platform) {
    return window.tidal.platform === 'win32' ? '\\' : '/';
  }
  return '\\';
}

export function resolveAlbumFolderPath(baseDir, relativeFolder) {
  const cleanBaseDir = String(baseDir || '').replace(/[\\/]+$/, '');
  const relSegments = String(relativeFolder || '').split(/[\\/]+/).filter(Boolean);
  if (relSegments.length === 0) {
    return cleanBaseDir;
  }
  const baseSegments = cleanBaseDir.split(/[\\/]+/).filter(Boolean);
  if (
    relSegments.length <= baseSegments.length &&
    relSegments.every(
      (seg, i) =>
        baseSegments[baseSegments.length - relSegments.length + i].toLowerCase() === seg.toLowerCase(),
    )
  ) {
    return cleanBaseDir;
  }
  const sep = getPathSep(cleanBaseDir);
  return `${cleanBaseDir}${sep}${relSegments.join(sep)}`;
}

function isArtistOnlyFolderSegment(rawSegment) {
  const seg = String(rawSegment || '').trim();
  if (!/%(?:albumartist|album_artist)%|\{(?:albumartist|album_artist)\}/i.test(seg)) return false;
  const remainder = seg.replace(/%(?:albumartist|album_artist)%|\{(?:albumartist|album_artist)\}/gi, '');
  return !/%[a-z0-9_]+%|\{[a-z0-9_]+\}/i.test(remainder) && !/[\p{L}\p{N}]/u.test(remainder);
}

export function resolveFolderTemplate(template, album = {}, track = null, trackIndex = 0, options = {}) {
  const sep = getPathSep();
  const rawTemplate = String(template ?? '').trim() || DEFAULT_FOLDER_TEMPLATE;
  const effectiveTemplate = options?.skipArtistFolder === true
    ? rawTemplate
        .split(/[\\/]+/)
        .filter((seg) => seg.trim().length > 0 && !isArtistOnlyFolderSegment(seg))
        .join(sep)
    : rawTemplate;

  const tagMap = buildTagValueMap(album, track, trackIndex);
  // Use the measured quality when provided; otherwise fall back to the claimed tier (`MAX` / `HIFI`).
  tagMap.quality =
    String(options?.quality ?? '').trim() || resolveFolderQualityClaim(album, track);
  const mainArtistName = getMainArtistName(album);
  if (mainArtistName) {
    tagMap.albumartist = mainArtistName;
  }

  const resolvedSegments = effectiveTemplate
    ? interpolateTemplateSegments(effectiveTemplate, tagMap)
    : [];

  if (resolvedSegments.length === 0) {
    const safeAlbum = sanitizeFileName(getAlbumTitle(album, track));
    if (options?.skipArtistFolder === true) {
      return safeAlbum;
    }
    const fallbackArtistName = mainArtistName || album.artistName || 'Unknown Artist';
    const safeArtist = sanitizeFileName(fallbackArtistName);
    return `${safeArtist} - ${safeAlbum}`;
  }

  return resolvedSegments.join(sep);
}

// Returns a disc subfolder name (`CD1`, `CD2`, ...) when the release spans multiple volumes, or an empty string for single-disc releases.
export function resolveDiscSubfolder(album = {}, track = null, tracks = null) {
  const albumTracks = Array.isArray(album?.tracks) ? album.tracks : [];
  const extraTracks = Array.isArray(tracks) ? tracks : [];
  const maxTrackVolume = [...albumTracks, ...extraTracks].reduce(
    (max, item) => Math.max(max, Number(item?.volumeNumber) || 1),
    1,
  );
  const trackVolume = Math.max(1, Math.round(Number(track?.volumeNumber) || 1));
  const totalVolumes = Math.max(
    Number(album?.numberOfVolumes) || 1,
    maxTrackVolume,
    trackVolume,
  );
  if (totalVolumes <= 1) return '';
  return `CD${trackVolume}`;
}

export function getFolderTemplatePreview(template, baseDir = '') {
  const sep = getPathSep(baseDir);
  const defaultRoot = sep === '/' ? '/Users/Music' : 'E:\\MUS';
  const root = (baseDir || defaultRoot).replace(/[\\/]+$/, '');
  const rawTemplate = String(template ?? '').trim() || DEFAULT_FOLDER_TEMPLATE;
  // The preview shows the folder as it sits on disk after the download.
  const resolvedSegments = interpolateTemplateSegments(rawTemplate, EXAMPLE_TAG_MAP);

  const relativePath = resolvedSegments.length > 0
    ? resolvedSegments.join(sep)
    : `Falling in Reverse${sep}2024 - Popular Monster`;

  return `${root}${sep}${relativePath}${sep}`;
}

export function resolveTrackTemplate(template, album = {}, track = null, trackIndex = 0, options = {}) {
  const sep = getPathSep();
  const rawTemplate = String(template ?? '').trim() || DEFAULT_TRACK_TEMPLATE;
  const tagMap = buildTagValueMap(album, track, trackIndex, { isTrackTemplate: true });
  const quality = String(options?.quality ?? '').trim();
  if (quality) tagMap.quality = quality;
  const mainArtistName = getMainArtistName(album);
  if (mainArtistName) {
    tagMap.albumartist = mainArtistName;
  }
  const resolvedSegments = interpolateTemplateSegments(rawTemplate, tagMap);

  if (resolvedSegments.length === 0) {
    const padNum = String(track?.trackNumber || (trackIndex + 1) || 1).padStart(2, '0');
    const safeTitle = sanitizeFileName(getTrackTitle(track));
    return `${padNum} - ${safeTitle}`;
  }

  return resolvedSegments.join(sep);
}

export function getTrackTemplatePreview(template) {
  const sep = getPathSep();
  const rawTemplate = String(template ?? '').trim() || DEFAULT_TRACK_TEMPLATE;
  const resolvedSegments = interpolateTemplateSegments(rawTemplate, EXAMPLE_TAG_MAP);

  const relativeFile = resolvedSegments.length > 0
    ? resolvedSegments.join(sep)
    : '01 - Prequel';

  return `${relativeFile}.flac`;
}
