export const QUALITY_NAMES = {
  LOW: 'Low (96 kbps)',
  HIGH: 'High (320 kbps)',
  LOSSLESS: 'Lossless (16-bit, 44 kHz)',
  HI_RES: 'Max (MQA)',
  HI_RES_LOSSLESS: 'Max (up to 24-bit, 192 kHz)',
  HIRES_LOSSLESS: 'Max (up to 24-bit, 192 kHz)',
};

export function formatDate(value, withTime = false) {
  if (!value) return '—';
  if (!withTime) {
    const isoDateMatch = String(value)
      .trim()
      .match(/^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00(?:\.0+)?(?:Z|[+-]00:?00))?$/i);
    if (isoDateMatch) {
      return `${isoDateMatch[3]}.${isoDateMatch[2]}.${isoDateMatch[1]}`;
    }
  }
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  if (!withTime) {
    return `${dd}.${mm}.${yyyy}`;
  }
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy}, ${hh}:${min}`;
}

export function formatReleaseYear(value) {
  if (!value) return '';
  const isoMatch = String(value).match(/^(\d{4})/);
  if (isoMatch) return isoMatch[1];
  const d = new Date(value);
  if (!Number.isNaN(d.getTime())) return String(d.getFullYear());
  return String(value);
}

function escapeRegExp(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The version without a trailing "Edition"/"Version" word.
function versionCore(version) {
  return String(version ?? '').replace(/\s+(edition|version)$/i, '').trim() || String(version ?? '');
}

function hasVersionSuffix(title, version) {
  const titleLower = title.toLowerCase();
  const extraLower = version.toLowerCase();
  if (titleLower.includes(`(${extraLower})`) || titleLower.includes(`[${extraLower}]`)) {
    return true;
  }

  const core = versionCore(version);
  const escapedExtra = escapeRegExp(version);
  const escapedCore = escapeRegExp(core);
  const alternation = escapedCore && escapedCore !== escapedExtra
    ? `${escapedExtra}|${escapedCore}`
    : escapedExtra;

  const bracketedRe = new RegExp(
    `[(\\[]` +
      `(?:[^()\\[\\]]*[^\\p{L}\\p{N}])?` +
      `(?:${alternation})` +
      `(?:[^\\p{L}\\p{N}][^()\\[\\]]*)?` +
      `[)\\]]`,
    'iu',
  );
  if (bracketedRe.test(title)) {
    return true;
  }

  const dashSuffixRe = new RegExp(
    `\\s[-–—]\\s*(?:${alternation})(?:\\s+(?:edition|version))?\\s*$`,
    'iu',
  );
  return dashSuffixRe.test(title);
}

// Drop bracketed "(Explicit)" / "(Clean)" markers since rating is shown as a separate badge.
const RATING_MARKER_RE = /\s*[([]\s*(?:explicit|clean)(?:\s+(?:version|edit))?\s*[)\]]/giu;
const RATING_ONLY_RE = /^[([]?\s*(?:explicit|clean)(?:\s+(?:version|edit))?\s*[)\]]?$/iu;

export function stripRatingMarkers(text) {
  const value = String(text ?? '').trim();
  if (!value) return '';

  const withoutMarkers = value.replace(RATING_MARKER_RE, '');
  if (withoutMarkers === value) return value;

  const cleaned = withoutMarkers.replace(/[ \t]{2,}/gu, ' ').trim();
  return cleaned || value;
}

export function composeTitleWithVersion(title, version) {
  const base = stripRatingMarkers(title);
  const rawExtra = String(version ?? '').trim();
  if (!rawExtra || RATING_ONLY_RE.test(rawExtra)) return base;
  const extra = stripRatingMarkers(rawExtra).trim();
  if (!extra || RATING_ONLY_RE.test(extra)) return base;
  if (!base) return extra;
  if (hasVersionSuffix(base, extra)) return base;
  return `${base} (${extra})`;
}

export function getReleaseSortTime(rel) {
  if (!rel || typeof rel !== 'object') return 0;

  const candidates = [rel.releaseDate, rel.rawReleaseDate, rel.streamStartDate, rel.releaseYear];
  for (const value of candidates) {
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (Number.isInteger(value) && value >= 1000 && value <= 9999) {
        return Date.UTC(value, 0, 1);
      }
      return value;
    }
    const str = String(value).trim();
    if (!str) continue;
    if (/^\d{4}$/.test(str)) return Date.UTC(Number(str), 0, 1);
    const parsed = Date.parse(str);
    if (!Number.isNaN(parsed)) return parsed;
  }

  const year = Number(rel.year);
  if (Number.isInteger(year) && year >= 1000 && year <= 9999) return Date.UTC(year, 0, 1);
  return 0;
}

export function formatTrackDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatAlbumDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function isMeasuredHiRes(item) {
  return Number(item?.bitDepth) > 16 || Number(item?.sampleRate) > 48000;
}

// A sample rate in kHz exactly as the badges show it: `44.1`, `48`, `96`.
function formatSampleRateKhz(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0) return '';
  const khz = rate / 1000;
  return Number.isInteger(khz) ? String(khz) : String(Number(khz.toFixed(1)));
}

// Whether an item carries measured stream dimensions at all.
function hasMeasuredDimensions(item) {
  return Number(item?.bitDepth) > 0 || Number(item?.sampleRate) > 0;
}

// The measured dimensions in words, for dialogs and tooltips: `16-bit / 48 kHz`.
export function formatStreamDimensions(item = {}) {
  const bitDepth = Number(item?.bitDepth) || 0;
  const sampleRate = Number(item?.sampleRate) || 0;

  const parts = [];
  if (bitDepth > 0) parts.push(`${bitDepth}-bit`);
  const khz = sampleRate > 0 ? formatSampleRateKhz(sampleRate) : '';
  if (khz) parts.push(`${khz} kHz`);
  return parts.join(' / ');
}

const HI_RES_QUALITY_FLAGS = new Set([
  'HI_RES_LOSSLESS',
  'HI_RES',
  'HIRES_LOSSLESS',
  'MQA',
]);
function hasHiResTag(tags) {
  return tags.some((tag) => HI_RES_QUALITY_FLAGS.has(String(tag).trim().toUpperCase()));
}

// List endpoints may report `audioQuality: 'LOSSLESS'` alongside `mediaTags: ['HIRES_LOSSLESS']`.
function hasHiResFallback(tags, fallbackQuality) {
  if (HI_RES_QUALITY_FLAGS.has(fallbackQuality)) return true;
  return hasHiResTag(tags);
}

export const MIXED_QUALITY_MARK = '#';

// Truncates kHz (44100 -> 44) and appends `#` when tracks have mixed stream qualities.
export function formatMeasuredQualityLabel(item = {}) {
  const bitDepth = Number(item?.bitDepth);
  const sampleRate = Number(item?.sampleRate);
  if (!Number.isFinite(bitDepth) || bitDepth <= 0) return '';
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return '';
  const label = `${Math.round(bitDepth)}-${Math.floor(sampleRate / 1000)}`;
  const mixed = item?.qualityMixed === true || item?.mixed === true;
  return mixed ? `${label}${MIXED_QUALITY_MARK}` : label;
}

export function getAlbumQualityBadge(album = {}) {
  if (album?.qualityMeasured === true && hasMeasuredDimensions(album)) {
    const isHiRes = isMeasuredHiRes(album);
    const measuredLabel = formatMeasuredQualityLabel(album);
    return {
      label: measuredLabel || (isHiRes ? 'MAX' : 'HIFI'),
      cls: isHiRes ? 'quality-max' : 'quality-lossless',
    };
  }

  const tags = Array.isArray(album.mediaTags) ? album.mediaTags : [];
  const fallbackQuality = String(album.audioQuality || '').trim().toUpperCase();
  const tracks = Array.isArray(album.tracks) ? album.tracks : [];

  const measuredTrackCount = tracks.filter((t) => t?.qualityMeasured === true).length;
  const expectedTrackCount = Math.max(
    tracks.length,
    Number(album.totalTracks) || Number(album.numberOfTracks) || 0,
  );
  const isPartialMeasurement = measuredTrackCount > 0 && measuredTrackCount < expectedTrackCount;

  const hasDimensions = isPartialMeasurement
    ? hasMeasuredDimensions(album)
    : (hasMeasuredDimensions(album) || tracks.some(hasMeasuredDimensions));
  const isHiRes = hasDimensions
    ? (isPartialMeasurement
      ? isMeasuredHiRes(album)
      : (isMeasuredHiRes(album) || tracks.some(isMeasuredHiRes)))
    : hasHiResFallback(tags, fallbackQuality);

  if (isHiRes) {
    return { label: 'MAX', cls: 'quality-max' };
  }

  return { label: 'HIFI', cls: 'quality-lossless' };
}

export function getTrackQualityBadge(item = {}) {
  const tags = Array.isArray(item.mediaTags) ? item.mediaTags : [];
  const fallbackQuality = String(item.audioQuality || '').trim().toUpperCase();

  const bitDepth = Number(item?.bitDepth) || null;
  const sampleRate = Number(item?.sampleRate) || null;

  const hasDimensions = Boolean(bitDepth || sampleRate);
  const isLossyTier = fallbackQuality === 'HIGH' || fallbackQuality === 'LOW';

  if (item?.qualityMeasured === true && !hasDimensions && isLossyTier) {
    return {
      label: fallbackQuality === 'HIGH' ? '320k' : '96k',
      cls: 'quality-lossy',
    };
  }

  const isHiRes = hasDimensions
    ? isMeasuredHiRes(item)
    : hasHiResFallback(tags, fallbackQuality);

  if (item?.qualityMeasured === true && hasDimensions) {
    const measuredLabel = formatMeasuredQualityLabel(item);
    if (measuredLabel) {
      return {
        label: measuredLabel,
        cls: isHiRes ? 'quality-max' : 'quality-lossless',
      };
    }
  }

  const isLossy = !hasDimensions && !isHiRes && isLossyTier;

  if (isHiRes) {
    return { label: 'MAX', cls: 'quality-max' };
  }

  if (isLossy) {
    return {
      label: fallbackQuality === 'HIGH' ? '320k' : '96k',
      cls: 'quality-lossy',
    };
  }

  return { label: 'HIFI', cls: 'quality-lossless' };
}

// Active progress caps at 99% so 100% is reserved for completed jobs.
const MAX_ACTIVE_DOWNLOAD_PERCENT = 99;

export function normalizeDownloadPercent(value, { complete = false } = {}) {
  if (complete) return 100;

  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;

  return Math.min(
    MAX_ACTIVE_DOWNLOAD_PERCENT,
    Math.max(0, Math.round(numeric)),
  );
}

export function formatDownloadPercent(value, options = {}) {
  return `${normalizeDownloadPercent(value, options)}%`;
}

