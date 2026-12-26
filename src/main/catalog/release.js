'use strict';

// Catalog payload helpers: release availability, artist ownership, formatting, sorting and artist extraction.

const DISCOGRAPHY_BUCKET_BY_TYPE = {
  ALBUM: 'albums',
  EP: 'eps',
  SINGLE: 'singles',
};

function normalizeReleaseType(value) {
  return String(value || '').trim().toUpperCase();
}

function resolveReleaseType(releaseType) {
  const type = normalizeReleaseType(releaseType);
  return {
    type: releaseType || null,
    rawType: type,
  };
}

function getReleaseDiscographyBucket(release) {
  const type = normalizeReleaseType(release?.type);
  return DISCOGRAPHY_BUCKET_BY_TYPE[type] || 'unclassified';
}

function partitionReleasesByType(releases = []) {
  const buckets = { albums: [], eps: [], singles: [], unclassified: [] };
  const seen = new Set();

  for (const release of Array.isArray(releases) ? releases : []) {
    const id = String(release?.id ?? release?.albumId ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    buckets[getReleaseDiscographyBucket(release)].push(release);
  }

  return buckets;
}

function getReleaseSortTime(rel) {
  if (!rel || typeof rel !== 'object') return null;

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
  return null;
}

function sortReleasesNewestFirst(list) {
  if (!Array.isArray(list)) return [];
  return [...list].sort((a, b) => {
    const timeA = getReleaseSortTime(a);
    const timeB = getReleaseSortTime(b);
    if (timeA === timeB) return 0;
    if (timeA === null) return 1;
    if (timeB === null) return -1;
    return timeB - timeA;
  });
}

function isArtistInReleaseAuthor(alb, targetArtist) {
  if (!alb || !targetArtist) return false;

  const targetId = String(targetArtist.id || '').trim();
  const targetName = String(targetArtist.rawName || targetArtist.name || '').trim().toLowerCase();

  const primaryArtId = String(alb.artist?.id || alb.artistId || '').trim();
  const primaryArtName = String(alb.artist?.name || alb.rawArtistName || alb.artistName || '').trim().toLowerCase();

  const genericAuthors = [
    'various artists', 'various', 'v/a', 'va', 'various performers',
    'soundtrack', 'original soundtrack', 'original score', 'ost',
  ];
  const isGeneric = genericAuthors.includes(primaryArtName);

  if (targetId && primaryArtId === targetId && !isGeneric) {
    return true;
  }
  const hasDifferentIds = Boolean(targetId && primaryArtId && primaryArtId !== targetId);
  if (targetName && primaryArtName === targetName && !isGeneric && !hasDifferentIds) {
    return true;
  }

  if (!isGeneric && targetName) {
    const escaped = escapeRegExp(targetName);
    const authorRegex = new RegExp(
      `(?:^|[,/&+]\\s*|\\s+(?:feat\\.?|ft\\.?|with|and)\\s+)${escaped}(?=$|[\\s,/&+])`,
      'iu',
    );
    if (authorRegex.test(primaryArtName) && (!hasDifferentIds || /[,/&+]|\b(?:feat\.?|ft\.?|with|and)\b/i.test(primaryArtName))) {
      return true;
    }
  }

  if (isGeneric) {
    return false;
  }

  if (Array.isArray(alb.artists) && alb.artists.length > 0 && alb.artists.length <= 4) {
    for (const a of alb.artists) {
      const aId = String(a.id || a.artistId || '').trim();
      const aName = String(a.name || a.rawName || '').trim().toLowerCase();
      if (targetId && aId === targetId) return true;
      if (targetName && aName === targetName && !(targetId && aId && aId !== targetId)) return true;
    }
  }

  return false;
}

function isReleaseAvailable(alb) {
  if (!alb) return false;
  if (alb.allowStreaming === false || alb.streamReady === false) {
    return false;
  }
  const rawModes = Array.isArray(alb.audioModes) ? alb.audioModes : [];
  const rawTags = Array.isArray(alb.mediaMetadata?.tags) ? alb.mediaMetadata.tags : [];
  const isOnlyAtmos =
    (alb.audioMode === 'DOLBY_ATMOS' && !rawModes.includes('STEREO')) ||
    (rawModes.length > 0 && !rawModes.includes('STEREO') && rawModes.every((m) => m === 'DOLBY_ATMOS' || m === 'SONY_360RA')) ||
    (rawTags.length > 0 && rawTags.every((t) => t === 'DOLBY_ATMOS'));
  if (isOnlyAtmos) {
    return false;
  }
  return true;
}

function getCoverUrl(coverId, size = '640x640') {
  if (!coverId || typeof coverId !== 'string') return null;
  const trimmed = coverId.trim();
  if (!trimmed) return null;
  return `https://resources.tidal.com/images/${trimmed.replace(/-/g, '/')}/${size}.jpg`;
}

function getArtistPictureUrl(pictureId, size = '750x750') {
  if (!pictureId || typeof pictureId !== 'string') return null;
  const trimmed = pictureId.trim();
  if (!trimmed) return null;
  return `https://resources.tidal.com/images/${trimmed.replace(/-/g, '/')}/${size}.jpg`;
}

function normalizeVersionName(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text || null;
}

// Strip bracketed "(Explicit)" / "(Clean)" markers since rating is shown as a separate badge.
const RATING_MARKER_RE = /\s*[([]\s*(?:explicit|clean)(?:\s+(?:version|edit))?\s*[)\]]/giu;
const RATING_ONLY_RE = /^(?:explicit|clean)(?:\s+(?:version|edit))?$/iu;

function escapeRegExp(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

// The title without TIDAL's "(Explicit)"/"(Clean)" markers.
function stripRatingMarkers(value) {
  if (value === undefined || value === null) return '';
  const text = String(value).trim();
  if (!text) return '';

  const withoutMarkers = text.replace(RATING_MARKER_RE, '');
  if (withoutMarkers === text) return text;

  const cleaned = withoutMarkers.replace(/[ \t]{2,}/gu, ' ').trim();
  return cleaned || text;
}

function composeTitleWithVersion(title, version) {
  const base = stripRatingMarkers(title);
  const rawExtra = String(version ?? '').trim();
  if (!rawExtra || RATING_ONLY_RE.test(rawExtra)) return base;
  const extra = stripRatingMarkers(rawExtra).trim();
  if (!extra || RATING_ONLY_RE.test(extra)) return base;
  if (!base) return extra;
  if (hasVersionSuffix(base, extra)) return base;
  return `${base} (${extra})`;
}

// Explicit-track count of one release.
function getExplicitTrackSummary(tracks = []) {
  const list = Array.isArray(tracks) ? tracks : [];
  const totalTracks = list.length;
  const explicitTracks = list.reduce((sum, track) => (track?.explicit ? sum + 1 : sum), 0);
  return { explicitTracks, totalTracks };
}

/* -------------------------------------------------------------------------- */
/* Artist extraction from TIDAL payloads                                      */
/* -------------------------------------------------------------------------- */

// `extract*` collects artists from every shape a TIDAL response can take.

function extractRawArtists(item, fallbackName = 'Unknown Artist') {
  let list = [];
  // TIDAL exposes the main artist in `artist`; `artists` may be ordered by
  // contribution, so the explicit id keeps folder names and artist links stable.
  const explicitPrimaryId = item?.artist?.id || null;
  if (Array.isArray(item?.artists) && item.artists.length > 0) {
    list = item.artists.map((a) => ({
      id: a?.id || null,
      name: (a?.name || '').trim(),
      rawName: (a?.rawName || a?.name || '').trim(),
      type: a?.type || null,
      picture: a?.picture || null,
    }));
  } else if (item?.artist) {
    list = [
      {
        id: item.artist.id || null,
        name: (item.artist.name || '').trim(),
        rawName: (item.artist.rawName || item.artist.name || '').trim(),
        type: 'MAIN',
        picture: item.artist.picture || null,
      },
    ];
  }

  const names = list.map((a) => a.name).filter(Boolean);
  const formattedName = names.length > 0 ? names.join(', ') : fallbackName;
  return {
    artists: list,
    artistName: formattedName,
    primaryArtistId: explicitPrimaryId || list[0]?.id || null,
  };
}

function formatArtistsList(artists = [], fallback = 'Unknown Artist') {
  if (!Array.isArray(artists) || artists.length === 0) return fallback;
  const names = artists.map((a) => a.name).filter(Boolean);
  return names.length > 0 ? names.join(', ') : fallback;
}

function extractAndResolveArtists(item, fallbackName = 'Unknown Artist') {
  const extracted = extractRawArtists(item, fallbackName);
  extracted.artistName = formatArtistsList(extracted.artists, fallbackName);
  extracted.rawArtistName = extracted.artistName;
  return extracted;
}

module.exports = {
  resolveReleaseType,
  getReleaseDiscographyBucket,
  partitionReleasesByType,
  getReleaseSortTime,
  sortReleasesNewestFirst,
  isArtistInReleaseAuthor,
  isReleaseAvailable,
  getCoverUrl,
  getArtistPictureUrl,
  normalizeVersionName,
  stripRatingMarkers,
  composeTitleWithVersion,
  getExplicitTrackSummary,
  extractAndResolveArtists,
};
