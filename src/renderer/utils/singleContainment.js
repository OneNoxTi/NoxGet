import { composeTitleWithVersion, getReleaseSortTime, stripRatingMarkers } from './formatters.js';

const FEAT_BRACKET_RE = /\s*[([]\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]+[)\]]/giu;
const FEAT_BRACKET_CAPTURE_RE = /[([]\s*(?:feat\.?|ft\.?|featuring)\s+([^)\]]+)[)\]]/giu;
const FEAT_TRAILING_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+[^([]+(?=$|\s*[([])/giu;
const FEAT_TRAILING_CAPTURE_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+([^([]+?)(?=$|\s*[([])/iu;
const CREDIT_SPLIT_RE = /\s*(?:,|;|•|\|)\s*/u;
const FEAT_GUEST_SPLIT_RE = /\s*(?:,|;|&|\band\b|\bwith\b|•|\|)\s*/iu;
const COMBINING_MARKS_RE = /[\u0300-\u036f]/g;
const PUNCT_RE = /[^\p{L}\p{N}]+/gu;
const DURATION_TOLERANCE_SEC = 4;

const PARENT_TYPES = new Set(['ALBUM', 'EP']);

// Normalizes an ISRC into uppercase alphanumerics, or empty when too short to be valid.
export function normalizeIsrc(value) {
  const cleaned = String(value ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return cleaned.length >= 10 ? cleaned : '';
}

function normalizeTextKey(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(PUNCT_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function getTrackContainmentTitleRaw(track = {}) {
  const rawTitle = String(track?.title ?? track?.rawTitle ?? '').trim();
  const version = track?.version ?? track?.rawVersion ?? '';
  // Strip unbracketed trailing `feat.` from title before appending `(version)` so qualifiers like `(Acoustic)` remain intact.
  const titleWithoutTrailingFeat = rawTitle.replace(FEAT_TRAILING_RE, ' ').trim();
  return composeTitleWithVersion(titleWithoutTrailingFeat, version);
}

// Normalizes a track title for containment comparison using TIDAL fields.
export function normalizeTrackTitleForContainment(track = {}) {
  const composed = getTrackContainmentTitleRaw(track);
  const withoutFeat = composed
    .replace(FEAT_BRACKET_RE, ' ')
    .replace(FEAT_TRAILING_RE, ' ');

  return normalizeTextKey(withoutFeat);
}

// Collects normalized participating artist names for a track from TIDAL credits plus any featured guests stated in the track title.
export function extractTrackArtistsForContainment(track = {}) {
  const artists = new Set();

  const rawArtistsList = Array.isArray(track?.artists) && track.artists.length > 0
    ? track.artists
    : null;

  if (rawArtistsList) {
    for (const item of rawArtistsList) {
      const rawName = typeof item === 'object' ? (item?.rawName || item?.name || '') : item;
      const key = normalizeTextKey(rawName);
      if (key) artists.add(key);
    }
  } else {
    const fallbackName = String(track?.artistName || track?.rawArtistName || '').trim();
    if (fallbackName) {
      for (const piece of fallbackName.split(CREDIT_SPLIT_RE)) {
        const key = normalizeTextKey(piece);
        if (key) artists.add(key);
      }
    }
  }

  const rawTitle = String(track?.title ?? track?.rawTitle ?? '').trim();
  const composed = getTrackContainmentTitleRaw(track);
  const featSources = [composed, rawTitle].filter(Boolean);
  const featChunks = [];
  for (const source of featSources) {
    for (const match of source.matchAll(FEAT_BRACKET_CAPTURE_RE)) {
      if (match[1]) featChunks.push(match[1]);
    }
    const withoutBracketFeat = source.replace(FEAT_BRACKET_RE, ' ');
    const trailingMatch = withoutBracketFeat.match(FEAT_TRAILING_CAPTURE_RE);
    if (trailingMatch?.[1]) {
      featChunks.push(trailingMatch[1]);
    }
  }

  for (const chunk of featChunks) {
    const wholeKey = normalizeTextKey(chunk);
    if (!wholeKey || artists.has(wholeKey)) continue;
    for (const part of String(chunk).split(FEAT_GUEST_SPLIT_RE)) {
      const partKey = normalizeTextKey(part);
      if (partKey) artists.add(partKey);
    }
  }

  return artists;
}

function areTrackArtistsCompatible(aSet, bSet) {
  if (aSet.size !== bSet.size) return false;
  for (const name of aSet) {
    if (!bSet.has(name)) return false;
  }
  return true;
}

function getNormalizedReleaseType(release) {
  for (const candidate of [release?.type, release?.rawType]) {
    const type = String(candidate ?? '').trim().toUpperCase();
    if (type) return type;
  }
  return '';
}

function buildParentSummary(release) {
  const id = String(release?.id ?? release?.albumId ?? '').trim();
  return {
    id,
    title: stripRatingMarkers(release?.title ?? release?.rawTitle ?? '') || 'Untitled',
    rawTitle: release?.rawTitle ?? release?.title ?? '',
    version: release?.version ?? null,
    rawVersion: release?.rawVersion ?? null,
    type: getNormalizedReleaseType(release) || 'ALBUM',
    releaseDate: release?.releaseDate || release?.rawReleaseDate || null,
    rawReleaseDate: release?.rawReleaseDate || release?.releaseDate || null,
    coverUrl: release?.coverUrl || null,
  };
}

// Builds an index of loaded ALBUM/EP tracklists for fast single containment checks.
export function buildParentTrackIndex(parentReleases = []) {
  const index = [];
  const seenIds = new Set();

  for (const release of Array.isArray(parentReleases) ? parentReleases : []) {
    if (!release || typeof release !== 'object') continue;
    const type = getNormalizedReleaseType(release);
    if (!PARENT_TYPES.has(type)) continue;

    const tracks = Array.isArray(release.tracks) ? release.tracks : [];
    if (tracks.length === 0) continue;

    const id = String(release.id ?? release.albumId ?? '').trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const trackIds = new Set();
    const isrcs = new Set();
    const byTitle = new Map();

    for (const track of tracks) {
      if (!track || typeof track !== 'object') continue;
      const trackId = String(track.id ?? track.trackId ?? '').trim();
      if (trackId) trackIds.add(trackId);

      const isrc = normalizeIsrc(track.isrc);
      if (isrc) isrcs.add(isrc);

      const normTitle = normalizeTrackTitleForContainment(track);
      if (normTitle) {
        const entries = byTitle.get(normTitle) || [];
        entries.push({
          duration: Number(track.duration) || 0,
          artists: extractTrackArtistsForContainment(track),
        });
        byTitle.set(normTitle, entries);
      }
    }

    index.push({
      summary: buildParentSummary(release),
      trackIds,
      isrcs,
      byTitle,
    });
  }

  return index;
}

// Returns `true` when `track` appears in the indexed parent release by TIDAL track ID, ISRC.
function isTrackInParentEntry(track, parentEntry) {
  if (!track || !parentEntry) return false;

  const trackId = String(track.id ?? track.trackId ?? '').trim();
  if (trackId && parentEntry.trackIds.has(trackId)) {
    return true;
  }

  const isrc = normalizeIsrc(track.isrc);
  if (isrc && parentEntry.isrcs.has(isrc)) {
    return true;
  }

  const normTitle = normalizeTrackTitleForContainment(track);
  if (!normTitle) return false;

  const candidates = parentEntry.byTitle.get(normTitle);
  if (!candidates || candidates.length === 0) return false;

  const trackArtists = extractTrackArtistsForContainment(track);
  const trackDuration = Number(track.duration) || 0;

  return candidates.some((candidate) => {
    if (!areTrackArtistsCompatible(trackArtists, candidate.artists)) {
      return false;
    }
    if (trackDuration <= 0 || candidate.duration <= 0) {
      return true;
    }
    return Math.abs(trackDuration - candidate.duration) <= DURATION_TOLERANCE_SEC;
  });
}

// Returns parent releases (`ALBUM` / `EP`) that contain EVERY track of `singleRelease`.
export function findContainingReleases(singleRelease, parentIndex = []) {
  if (!singleRelease || typeof singleRelease !== 'object') return [];
  const tracks = Array.isArray(singleRelease.tracks) ? singleRelease.tracks : [];
  if (tracks.length === 0 || !Array.isArray(parentIndex) || parentIndex.length === 0) {
    return [];
  }

  const singleId = String(singleRelease.id ?? singleRelease.albumId ?? '').trim();
  const matches = [];

  for (const parentEntry of parentIndex) {
    if (!parentEntry?.summary?.id || parentEntry.summary.id === singleId) continue;
    const allContained = tracks.every((track) => isTrackInParentEntry(track, parentEntry));
    if (allContained) {
      matches.push(parentEntry.summary);
    }
  }

  matches.sort((a, b) => {
    const aIsAlbum = a.type === 'ALBUM' ? 0 : 1;
    const bIsAlbum = b.type === 'ALBUM' ? 0 : 1;
    if (aIsAlbum !== bIsAlbum) return aIsAlbum - bIsAlbum;

    const timeDiff = getReleaseSortTime(b) - getReleaseSortTime(a);
    if (timeDiff !== 0) return timeDiff;

    const titleA = composeTitleWithVersion(a.title, a.version ?? a.rawVersion);
    const titleB = composeTitleWithVersion(b.title, b.version ?? b.rawVersion);
    return titleA.localeCompare(titleB, 'en', { sensitivity: 'base' });
  });

  return matches;
}
