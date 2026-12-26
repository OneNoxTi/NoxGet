// Groups duplicate TIDAL releases by display title.
// Priority: non-clean > explicit > quality > explicitTracks (when known) > trackCount > date > id.

import { composeTitleWithVersion, getReleaseSortTime } from './formatters.js';

const QUALITY_RANKS = new Map([
  ['HI_RES_LOSSLESS', 4],
  ['HIRES_LOSSLESS', 4],
  ['HI_RES', 4],
  ['MQA', 4],
  ['LOSSLESS', 3],
  ['HIGH', 2],
  ['LOW', 1],
]);

const HI_RES_TAGS = new Set(['HI_RES_LOSSLESS', 'HIRES_LOSSLESS', 'HI_RES', 'MQA']);

// Small explicit-track count deltas occur across masters of the same explicit release.
const CLEAN_EXPLICIT_TRACK_TOLERANCE = 2;

export function getReleaseDisplayTitle(release = {}) {
  const title = release.title ?? release.rawTitle ?? '';
  const version = release.version ?? release.rawVersion ?? '';
  return composeTitleWithVersion(title, version);
}

export function getReleaseTitleKey(release = {}) {
  return getReleaseDisplayTitle(release).toLowerCase().replace(/\s+/gu, ' ').trim();
}

// Audio quality rank of a release: 4 for Hi-Res, 3 for Lossless, 2 for High, 1 for Low and 0 when TIDAL states nothing.
function getReleaseQualityRank(release = {}) {
  const quality = String(release?.audioQuality ?? '').trim().toUpperCase();
  const qualityRank = QUALITY_RANKS.get(quality) ?? 0;

  const tags = Array.isArray(release?.mediaTags) ? release.mediaTags : [];
  const hasHiResTag = tags.some((tag) => HI_RES_TAGS.has(String(tag).trim().toUpperCase()));

  return hasHiResTag ? Math.max(qualityRank, 4) : qualityRank;
}

// Explicit rating of one release as its own tracks state it.
function getReleaseExplicitStats(release = {}) {
  const tracks = Array.isArray(release?.tracks) ? release.tracks : null;

  if (tracks && tracks.length > 0) {
    const totalTracks = tracks.length;
    const explicitTracks = tracks.reduce((sum, track) => (track?.explicit ? sum + 1 : sum), 0);
    return { explicitTracks, totalTracks, explicitTracksKnown: true };
  }

  const rawExplicit = release?.explicitTracks;
  const explicitTracks = Number(rawExplicit);
  const explicitTracksKnown =
    rawExplicit !== undefined &&
    rawExplicit !== null &&
    rawExplicit !== '' &&
    Number.isFinite(explicitTracks) &&
    explicitTracks >= 0;
  const totalTracks = Number(release?.numberOfTracks) || 0;

  return {
    explicitTracks: explicitTracksKnown ? explicitTracks : 0,
    totalTracks,
    explicitTracksKnown,
  };
}

// Number of tracks the release has, as stated by TIDAL or by its track list.
function getReleaseTrackCount(release = {}) {
  const tracks = Array.isArray(release?.tracks) ? release.tracks : [];
  return Number(release?.numberOfTracks) || tracks.length || 0;
}

// Whether the release counts as the explicit product.
function isExplicitRelease(release = {}) {
  return Boolean(release?.explicit) && !release?.cleanVersion;
}

// Marks the clean product inside one group of duplicate releases.
function applyCleanFlags(versions = []) {
  const list = (Array.isArray(versions) ? versions : []).filter(Boolean);
  if (list.length < 2) return list;

  const stats = list.map(getReleaseExplicitStats);
  const maxExplicitTracks = stats.reduce((max, item) => Math.max(max, item.explicitTracks), 0);
  const explicitTracksKnown = stats.some((item) => item.explicitTracksKnown);
  if (!explicitTracksKnown) return list;

  return list.map((release, index) => {
    const { explicitTracks, explicitTracksKnown: known } = stats[index];
    if (!known) return release;
    const cleanVersion =
      (explicitTracks === 0 && maxExplicitTracks > 0) ||
      explicitTracks < maxExplicitTracks - CLEAN_EXPLICIT_TRACK_TOLERANCE;

    return cleanVersion === Boolean(release.cleanVersion) ? release : { ...release, cleanVersion };
  });
}

function pickPrimaryRelease(versions = []) {
  const list = (Array.isArray(versions) ? versions : []).filter(Boolean);
  if (list.length === 0) return null;

  const rated = list.filter((release) => !release.cleanVersion);
  const candidates = rated.length > 0 ? rated : list;

  return candidates.reduce((best, candidate) =>
    compareReleasePriority(candidate, best) < 0 ? candidate : best,
  );
}

function compareReleasePriority(a, b) {
  const explicit = Number(isExplicitRelease(b)) - Number(isExplicitRelease(a));
  if (explicit !== 0) return explicit;

  const quality = getReleaseQualityRank(b) - getReleaseQualityRank(a);
  if (quality !== 0) return quality;

  const statsA = getReleaseExplicitStats(a);
  const statsB = getReleaseExplicitStats(b);
  const scoreA = statsA.explicitTracksKnown ? statsA.explicitTracks : getReleaseTrackCount(a);
  const scoreB = statsB.explicitTracksKnown ? statsB.explicitTracks : getReleaseTrackCount(b);
  if (scoreA !== scoreB) return scoreB - scoreA;

  const tracks = getReleaseTrackCount(b) - getReleaseTrackCount(a);
  if (tracks !== 0) return tracks;

  const dateA = getReleaseSortTime(a);
  const dateB = getReleaseSortTime(b);
  if (dateA !== dateB) return dateB - dateA;

  return String(a?.id ?? a?.albumId ?? '').localeCompare(String(b?.id ?? b?.albumId ?? ''), 'en', {
    numeric: true,
  });
}

export function groupReleasesByTitle(releases = []) {
  const order = [];
  const buckets = new Map();

  for (const release of Array.isArray(releases) ? releases : []) {
    if (!release) continue;
    const rawKey = getReleaseTitleKey(release);
    const key = rawKey || `__untitled_${String(release.id ?? release.albumId ?? order.length)}`;
    if (!buckets.has(key)) {
      buckets.set(key, []);
      order.push(key);
    }
    buckets.get(key).push(release);
  }

  return order.map((key) => ({ key, versions: buckets.get(key) }));
}

// Collapses duplicates into one card per title.
export function collapseReleaseGroups(releases = []) {
  const primaries = [];
  const versionsByAlbumId = new Map();

  for (const group of groupReleasesByTitle(releases)) {
    const versions = applyCleanFlags(group.versions);
    const primary = pickPrimaryRelease(versions);
    if (!primary) continue;

    primaries.push(primary);

    if (versions.length < 2) continue;

    for (const version of versions) {
      const albumId = String(version.id ?? version.albumId ?? '');
      if (!albumId) continue;
      versionsByAlbumId.set(albumId, {
        primary,
        versions: versions.filter((item) => item !== version),
        group: versions,
      });
    }
  }

  return { primaries, versionsByAlbumId };
}
