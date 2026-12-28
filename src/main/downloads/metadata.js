const fs = require('node:fs');

const { createLogger } = require('../logger');
const { composeTitleWithVersion } = require('../catalog/release');
const { TIDAL_USER_AGENT } = require('../tidal/http');

const logger = createLogger('cover');

const ALLOWED_COVER_HOSTS = new Set(['resources.tidal.com']);

function isAllowedCoverHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return ALLOWED_COVER_HOSTS.has(host) || host.endsWith('.tidal.com');
}

// Cover URLs come from renderer payloads before being fetched by main.
function isAllowedCoverUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  return parsed.protocol === 'https:' && isAllowedCoverHost(parsed.hostname);
}

// -----------------------------------------------------------------------------

// The name a tag should carry: the name TIDAL states, trimmed.
function formatArtistName(nameInput) {
  return typeof nameInput === 'string' ? nameInput.trim() : '';
}

// Multi-artist separators offered in Settings → Track tags.
const ARTIST_SEPARATOR_DEFINITIONS = Object.freeze([
  { key: 'comma', label: ',', separator: ', ', example: 'Falling in Reverse, Tech N9ne, Alex Terrible' },
  { key: 'semicolon', label: ';', separator: '; ', example: 'Falling in Reverse; Tech N9ne; Alex Terrible' },
  { key: 'bullet', label: '•', separator: ' • ', example: 'Falling in Reverse • Tech N9ne • Alex Terrible' },
  { key: 'pipe', label: '|', separator: ' | ', example: 'Falling in Reverse | Tech N9ne | Alex Terrible' },
  {
    key: 'feat',
    label: 'feat',
    separator: ' feat. ',
    restSeparator: ', ',
    example: 'Falling in Reverse feat. Tech N9ne, Alex Terrible',
  },
]);

const DEFAULT_ARTIST_SEPARATOR = 'comma';
const ARTIST_SEPARATOR_MAP = new Map(
  ARTIST_SEPARATOR_DEFINITIONS.map((definition) => [definition.key, definition]),
);
const MAX_ARTIST_NAMES = 50;

// Keeps only known separator keys so renderer input can never inject arbitrary text into the ARTIST / ALBUMARTIST comments.
function normalizeArtistSeparator(value) {
  const key = sanitizeTagValue(value, 32);
  return ARTIST_SEPARATOR_MAP.has(key) ? key : DEFAULT_ARTIST_SEPARATOR;
}

// Cleans the renderer-provided artist list.
function normalizeArtistNames(value) {
  if (!Array.isArray(value)) return [];

  const names = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    // Each name is trimmed and deduplicated on its own, so one empty entry never
    // drops the others of the same credit list.
    const name = sanitizeTagValue(formatArtistName(entry));
    if (!name || names.includes(name)) continue;
    names.push(name);
    if (names.length >= MAX_ARTIST_NAMES) break;
  }
  return names;
}

// Formats an artist list with the separator selected in Settings → Track tags.
function formatArtistNamesWithSeparator(names, separatorKey = DEFAULT_ARTIST_SEPARATOR) {
  const list = normalizeArtistNames(names);
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];

  const definition = ARTIST_SEPARATOR_MAP.get(normalizeArtistSeparator(separatorKey));
  const restSeparator = definition.restSeparator ?? definition.separator;
  return `${list[0]}${definition.separator}${list.slice(1).join(restSeparator)}`;
}

// -----------------------------------------------------------------------------

// Vorbis comment fields that can be embedded into downloaded FLAC files.
const EMBED_TAG_DEFINITIONS = Object.freeze([
  { key: 'album_artist', field: 'album_artist', label: 'Album artist', description: 'Release artist', defaultOn: true },
  { key: 'album', field: 'album', label: 'Album title', description: 'Release title', defaultOn: true },
  { key: 'copyright', field: 'copyright', label: 'Copyright', description: 'Release copyright line', defaultOn: true },
  { key: 'disc_number', field: 'disc', label: 'Disc number', description: 'Volume number of the track', defaultOn: true },
  { key: 'disc_total', field: 'disctotal', label: 'Disc total', description: 'Number of volumes in the release', defaultOn: false },
  { key: 'itunesadvisory', field: 'itunesadvisory', label: 'Explicit', description: '1 for explicit tracks, 0 for clean', defaultOn: false },
  { key: 'isrc', field: 'isrc', label: 'ISRC', description: 'International Standard Recording Code', defaultOn: true },
  { key: 'artist', field: 'artist', label: 'Track artist', description: 'Track artist(s)', defaultOn: true },
  { key: 'track_number', field: 'track', label: 'Track number', description: 'Track position in the release', defaultOn: true },
  { key: 'title', field: 'title', label: 'Track title', description: 'Track title', defaultOn: true },
  { key: 'track_total', field: 'tracktotal', label: 'Track total', description: 'Number of tracks in the release', defaultOn: false },
  { key: 'barcode', field: 'barcode', label: 'UPC', description: 'Release UPC stored as the BARCODE tag', defaultOn: false },
  { key: 'url', field: 'url', label: 'URL', description: 'Link to the release on TIDAL', defaultOn: false },
  { key: 'date', field: 'date', label: 'Date', description: 'Full release date (YYYY-MM-DD)', defaultOn: false, excludes: 'year' },
  { key: 'year', field: 'date', label: 'Year', description: 'Release year (YYYY)', defaultOn: true, excludes: 'date' },
]);

const EMBED_TAG_MAP = new Map(EMBED_TAG_DEFINITIONS.map((tag) => [tag.key, tag]));

// Tag keys embedded when the renderer does not send an explicit selection.
const DEFAULT_EMBED_TAGS = Object.freeze(
  EMBED_TAG_DEFINITIONS.filter((tag) => tag.defaultOn).map((tag) => tag.key),
);

const MAX_TAG_VALUE_LENGTH = 300;

// Keeps only known tag keys, removes duplicates and drops non-string entries.
function normalizeEmbedTags(value) {
  if (!Array.isArray(value)) {
    return [...DEFAULT_EMBED_TAGS];
  }

  const selected = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const key = entry.trim();
    const definition = EMBED_TAG_MAP.get(key);
    if (!definition || selected.includes(key)) continue;
    // Date and Year share the DATE comment, so the first one selected wins.
    if (definition.excludes && selected.includes(definition.excludes)) continue;
    selected.push(key);
  }
  return selected;
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

// Sanitizes a tag value so control characters never reach the FLAC comment block.
function sanitizeTagValue(value, maxLength = MAX_TAG_VALUE_LENGTH) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

// Builds a canonical TIDAL link for the URL comment.
function buildTidalReleaseUrl(albumId, trackId) {
  const album = toFiniteNumber(albumId);
  if (album !== null && Number.isInteger(album) && album > 0) {
    return `https://tidal.com/album/${album}`;
  }

  const track = toFiniteNumber(trackId);
  if (track !== null && Number.isInteger(track) && track > 0) {
    return `https://tidal.com/track/${track}`;
  }

  return '';
}

// Extracts the four-digit release year (YYYY) from an ISO release date.
function formatReleaseYear(value) {
  const text = value ? String(value).trim() : '';
  const match = /^(\d{4})(?:-\d{2}(?:-\d{2})?)?(?:[T\s].*)?$/.exec(text);
  return match ? match[1] : '';
}

function formatReleaseDate(value) {
  const text = value ? String(value).trim() : '';
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:[T\s].*)?$/.exec(text);
  if (!match) return '';
  const [, year, month, day] = match;
  if (!month) return year;
  if (!day) return `${year}-${month}`;
  return `${year}-${month}-${day}`;
}

const HI_RES_QUALITY_FLAGS = new Set([
  'HI_RES_LOSSLESS',
  'HI_RES',
  'HIRES_LOSSLESS',
  'MQA',
]);
// TIDAL also advertises HIGH/LOW for lossy fallbacks.
const NON_HI_RES_QUALITY_FLAGS = new Set(['LOSSLESS', 'HIGH', 'LOW']);

function collectQualityFlags(audioQuality, mediaTags) {
  const flags = [];
  const add = (value) => {
    if (Array.isArray(value)) {
      for (const entry of value) add(entry);
      return;
    }
    if (typeof value !== 'string') return;
    const flag = value.trim().toUpperCase();
    if (flag) flags.push(flag);
  };

  add(audioQuality);
  add(mediaTags);
  return flags;
}

// Decides whether TIDAL reports a Hi-Res release.
function isHiResQuality({ audioQuality, bitDepth, sampleRate, mediaTags } = {}) {
  const qualityFlags = collectQualityFlags(audioQuality);
  const tagFlags = collectQualityFlags(mediaTags);
  if (
    qualityFlags.some((flag) => HI_RES_QUALITY_FLAGS.has(flag)) ||
    tagFlags.some((flag) => HI_RES_QUALITY_FLAGS.has(flag))
  ) {
    return true;
  }
  if (
    qualityFlags.some((flag) => NON_HI_RES_QUALITY_FLAGS.has(flag)) ||
    tagFlags.some((flag) => NON_HI_RES_QUALITY_FLAGS.has(flag))
  ) {
    return false;
  }

  const depth = toFiniteNumber(bitDepth);
  const rate = toFiniteNumber(sampleRate);
  return (depth !== null && depth > 16) || (rate !== null && rate > 48000);
}

// The pair a MAX claim stands for until the release is measured.
const HI_RES_CLAIM_BIT_DEPTH = 24;
const HI_RES_CLAIM_SAMPLE_RATE = 44100;

// The CD lossless tier: 16-bit/44.1 kHz by definition.
const CD_BIT_DEPTH = 16;
const CD_SAMPLE_RATE = 44100;

// Populates track bitDepth/sampleRate from explicit dimensions or tier baselines (24/44.1 Hi-Res, 16/44.1 CD).
function applyReleaseStreamQuality(
  tracks,
  { albumHasHiRes = false, bitDepth = null, sampleRate = null } = {},
) {
  const measuredBitDepth = toFiniteNumber(bitDepth);
  const measuredSampleRate = toFiniteNumber(sampleRate);
  const isMeasured = Boolean(measuredBitDepth && measuredSampleRate);
  const defaultBitDepth = albumHasHiRes
    ? measuredBitDepth || HI_RES_CLAIM_BIT_DEPTH
    : CD_BIT_DEPTH;
  const defaultSampleRate = albumHasHiRes
    ? measuredSampleRate || HI_RES_CLAIM_SAMPLE_RATE
    : CD_SAMPLE_RATE;

  for (const track of Array.isArray(tracks) ? tracks : []) {
    if (!track || typeof track !== 'object') continue;

    const qualityUpper = String(track.audioQuality || '').trim().toUpperCase();
    const isTrackHiRes = isHiResQuality({ audioQuality: track.audioQuality, mediaTags: track.mediaTags });
    const hasLosslessTag =
      isTrackHiRes ||
      (Array.isArray(track.mediaTags) && track.mediaTags.includes('LOSSLESS')) ||
      qualityUpper === 'LOSSLESS';
    const isLossyOnly =
      !hasLosslessTag && (qualityUpper === 'HIGH' || qualityUpper === 'LOW');

    if (isLossyOnly) {
      track.bitDepth = null;
      track.sampleRate = null;
      track.qualityMeasured = false;
      continue;
    }

    track.bitDepth = isTrackHiRes ? defaultBitDepth : CD_BIT_DEPTH;
    track.sampleRate = isTrackHiRes ? defaultSampleRate : CD_SAMPLE_RATE;
    track.qualityMeasured = isMeasured;
  }

  return { bitDepth: defaultBitDepth, sampleRate: defaultSampleRate };
}

function getEmbedTagValues(tags = {}) {
  return {
    title: tags.title,
    artist: tags.artist,
    album: tags.album,
    album_artist: tags.albumArtist,
    track_number: tags.trackNumber,
    track_total: tags.trackTotal,
    disc_number: tags.discNumber,
    disc_total: tags.discTotal,
    date: tags.date,
    year: tags.year,
    isrc: tags.isrc,
    copyright: tags.copyright,
    barcode: tags.upc,
    itunesadvisory: tags.explicit ? '1' : '0',
    url: tags.url,
  };
}

// Builds `-metadata` pairs for ffmpeg.
function buildFlacMetadataFields(tags = {}) {
  const selected = new Set(normalizeEmbedTags(tags.embedTags));
  const values = getEmbedTagValues(tags);
  const fields = [];

  for (const def of EMBED_TAG_DEFINITIONS) {
    if (!selected.has(def.key)) continue;
    const value = sanitizeTagValue(values[def.key]);
    if (value) {
      fields.push([def.field, value]);
    }
  }

  return fields;
}

function buildTrackTags({
  title,
  version,
  artist,
  album,
  albumArtist,
  trackNumber,
  trackTotal,
  discNumber,
  discTotal,
  date,
  isrc,
  copyright,
  upc,
  explicit,
  albumId,
  trackId,
  bitDepth,
  sampleRate,
  embedTags,
  artistNames,
  albumArtistNames,
  artistSeparator,
}) {
  const separatorKey = normalizeArtistSeparator(artistSeparator);
  const formattedArtist =
    formatArtistNamesWithSeparator(artistNames, separatorKey) || formatArtistName(artist);
  const formattedAlbumArtist =
    formatArtistNamesWithSeparator(albumArtistNames, separatorKey) ||
    (albumArtist ? formatArtistName(albumArtist) : formattedArtist);

  const cleanTitle = composeTitleWithVersion(title, version);

  return {
    title: cleanTitle,
    artist: formattedArtist,
    album: album ? String(album).trim() : '',
    albumArtist: formattedAlbumArtist,
    trackNumber: trackNumber ? String(trackNumber) : '',
    trackTotal: trackTotal ? String(trackTotal) : '',
    discNumber: discNumber ? String(discNumber) : '1',
    discTotal: discTotal ? String(discTotal) : '',
    date: formatReleaseDate(date),
    year: formatReleaseYear(date),
    isrc: isrc ? String(isrc).trim() : '',
    copyright: copyright ? String(copyright).trim() : '',
    upc: upc ? String(upc).trim() : '',
    explicit: Boolean(explicit),
    url: buildTidalReleaseUrl(albumId, trackId),
    bitDepth: bitDepth || null,
    sampleRate: sampleRate || null,
    embedTags: normalizeEmbedTags(embedTags),
  };
}

// -----------------------------------------------------------------------------

const coverBufferCache = new Map();
const MAX_COVER_CACHE_ITEMS = 20;
const MAX_COVER_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_COVER_BYTES = 0xFFFF00;
const COVER_REQUEST_HEADERS = Object.freeze({
  Accept: 'image/jpeg,image/*;q=0.8',
  'User-Agent': TIDAL_USER_AGENT,
});
const COVER_SIZE_FALLBACKS = ['1280x1280', '640x640', '320x320'];
const MAX_COVER_DIMENSION_LIMIT = 8192;
let coverCacheBytes = 0;

function addCoverUrlCandidate(candidates, value) {
  if (typeof value !== 'string') return;
  const url = value.trim();
  if (url && !candidates.includes(url)) {
    candidates.push(url);
  }
}

function getCoverHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function appendDerivedCoverCandidates(candidates, sourceUrl) {
  if (typeof sourceUrl !== 'string') return;
  const host = getCoverHost(sourceUrl);

  if (!(host === 'tidal.com' || host.endsWith('.tidal.com'))) return;

  const match = sourceUrl.match(/\/([^/]+)\.jpg$/i);
  if (!match) return;

  const currentSize = match[1].toLowerCase();
  let firstFallbackIndex = 0;
  if (currentSize !== 'origin') {
    const currentIndex = COVER_SIZE_FALLBACKS.indexOf(currentSize);
    firstFallbackIndex = currentIndex === -1 ? 0 : currentIndex + 1;
  }

  for (let index = firstFallbackIndex; index < COVER_SIZE_FALLBACKS.length; index += 1) {
    addCoverUrlCandidate(
      candidates,
      sourceUrl.replace(/\/[^/]+\.jpg$/i, `/${COVER_SIZE_FALLBACKS[index]}.jpg`),
    );
  }
}

// Builds the ordered list of cover URLs to try.
function buildCoverUrlCandidates(primaryUrl, fallbackUrl = null) {
  const candidates = [];
  addCoverUrlCandidate(candidates, primaryUrl);
  appendDerivedCoverCandidates(candidates, primaryUrl);
  addCoverUrlCandidate(candidates, fallbackUrl);
  appendDerivedCoverCandidates(candidates, fallbackUrl);
  return candidates;
}

function isJpegBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (buf[0] !== 0xFF || buf[1] !== 0xD8) return false;
  let end = buf.length;
  while (end > 2 && buf[end - 1] === 0x00) {
    end -= 1;
  }
  const eoiIdx = buf.lastIndexOf(Buffer.from([0xFF, 0xD9]), Math.max(0, end - 2));
  return eoiIdx !== -1 && eoiIdx >= end - 8;
}

function rememberCoverBuffer(key, buf) {
  if (!key || !Buffer.isBuffer(buf) || buf.length === 0) {
    return;
  }

  const existing = coverBufferCache.get(key);
  if (existing) {
    coverCacheBytes -= existing.length;
    coverBufferCache.delete(key);
  }

  while (
    coverBufferCache.size >= MAX_COVER_CACHE_ITEMS ||
    (coverCacheBytes + buf.length > MAX_COVER_CACHE_BYTES && coverBufferCache.size > 0)
  ) {
    const oldestKey = coverBufferCache.keys().next().value;
    const oldestBuf = coverBufferCache.get(oldestKey);
    coverBufferCache.delete(oldestKey);
    coverCacheBytes -= oldestBuf?.length || 0;
  }

  coverBufferCache.set(key, buf);
  coverCacheBytes += buf.length;
}

function normalizeCoverMaxDimension(value) {
  const numeric = Math.floor(Number(value) || 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return Math.min(Math.max(numeric, 16), MAX_COVER_DIMENSION_LIMIT);
}

// Covers are always fetched at original quality.
function resizeCoverBufferToMaxDimension(buf, maxDimension) {
  const limit = normalizeCoverMaxDimension(maxDimension);
  if (!limit || !isJpegBuffer(buf)) return buf;

  const { width, height } = getJpegDimensions(buf);
  if (!width || !height || (width <= limit && height <= limit)) return buf;

  let nativeImage = null;
  try {
    nativeImage = require('electron')?.nativeImage || null;
  } catch {
    nativeImage = null;
  }
  if (!nativeImage || typeof nativeImage.createFromBuffer !== 'function') {
    return buf;
  }

  try {
    const image = nativeImage.createFromBuffer(buf);
    if (!image || (typeof image.isEmpty === 'function' && image.isEmpty())) return buf;

    const size = typeof image.getSize === 'function' ? image.getSize() : { width, height };
    const sourceWidth = Number(size?.width) || width;
    const sourceHeight = Number(size?.height) || height;
    if (sourceWidth <= limit && sourceHeight <= limit) return buf;

    const scale = Math.min(limit / sourceWidth, limit / sourceHeight);
    const targetWidth = Math.max(1, Math.round(sourceWidth * scale));
    const targetHeight = Math.max(1, Math.round(sourceHeight * scale));
    const resized = image.resize({
      width: targetWidth,
      height: targetHeight,
      quality: 'best',
    });
    if (!resized || (typeof resized.isEmpty === 'function' && resized.isEmpty())) return buf;

    const output = resized.toJPEG(90);
    if (!isJpegBuffer(output)) return buf;
    const outputSize = getJpegDimensions(output);
    if (outputSize.width > limit || outputSize.height > limit) return buf;
    return output;
  } catch (error) {
    logger.warn(`Could not resize cover art to ${limit}px: ${error?.message || String(error)}`);
    return buf;
  }
}

function discardResponseBody(res) {
  try {
    Promise.resolve(res?.body?.cancel?.()).catch(() => {});
  } catch {}
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function renameSyncWithRetry(fromPath, toPath, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (error) {
      if (error && error.code === 'EXDEV') {
        fs.copyFileSync(fromPath, toPath);
        try {
          fs.unlinkSync(fromPath);
        } catch {}
        return;
      }
      lastError = error;
      if (!TRANSIENT_FS_CODES.has(error?.code) || i === attempts - 1) {
        throw error;
      }
      const waitUntil = Date.now() + 40 * (i + 1);
      while (Date.now() < waitUntil) {
        // Brief pause for transient Windows file locks.
      }
    }
  }
  throw lastError;
}

async function fetchCoverImageBuffer(primaryUrl, fallbackUrl = null, options = {}) {
  const maxDimension = normalizeCoverMaxDimension(
    typeof options === 'number' ? options : options?.maxDimension,
  );
  const callerSignal = typeof options === 'object' && options?.signal ? options.signal : null;
  const urlsToTry = buildCoverUrlCandidates(primaryUrl, fallbackUrl);
  let lastError = null;

  for (const url of urlsToTry) {
    if (callerSignal?.aborted) {
      throw new Error('Download cancelled');
    }
    if (!isAllowedCoverUrl(url)) {
      continue;
    }

    if (coverBufferCache.has(url)) {
      const cached = coverBufferCache.get(url);
      coverBufferCache.delete(url);
      coverBufferCache.set(url, cached);
      return resizeCoverBufferToMaxDimension(cached, maxDimension);
    }

    try {
      const makeSignal = () =>
        callerSignal
          ? AbortSignal.any([AbortSignal.timeout(15_000), callerSignal])
          : AbortSignal.timeout(15_000);

      let currentUrl = url;
      let res = null;
      for (let hop = 0; hop <= 5; hop += 1) {
        if (!isAllowedCoverUrl(currentUrl)) {
          lastError = 'disallowed redirect target';
          res = null;
          break;
        }
        res = await fetch(currentUrl, {
          headers: COVER_REQUEST_HEADERS,
          redirect: 'manual',
          signal: makeSignal(),
        });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers?.get?.('location');
          discardResponseBody(res);
          if (!location || hop === 5) {
            lastError = `HTTP ${res.status}`;
            res = null;
            break;
          }
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        break;
      }

      if (!res) continue;
      if (!res.ok) {
        discardResponseBody(res);
        lastError = `HTTP ${res.status}`;
        continue;
      }

      const contentLength = Number(res.headers.get('content-length') || 0);
      if (contentLength > MAX_COVER_BYTES) {
        discardResponseBody(res);
        lastError = `image is too large (${contentLength} bytes)`;
        continue;
      }

      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_COVER_BYTES) {
        lastError = `invalid image size (${buf.length} bytes)`;
        continue;
      }
      if (!isJpegBuffer(buf)) {
        lastError = 'response is not a valid JPEG';
        continue;
      }

      rememberCoverBuffer(url, buf);
      if (currentUrl && currentUrl !== url && isAllowedCoverUrl(currentUrl)) {
        rememberCoverBuffer(currentUrl, buf);
      }
      return resizeCoverBufferToMaxDimension(buf, maxDimension);
    } catch (error) {
      if (callerSignal?.aborted) {
        throw new Error('Download cancelled');
      }
      lastError = error?.message || String(error);
    }
  }

  if (urlsToTry.length > 0) {
    logger.warn(`Cover image could not be downloaded: ${lastError || 'no candidate URL'}`, {
      primaryUrl,
      fallbackUrl,
    });
  }
  return null;
}

function isJpegSofMarker(marker) {
  return (
    marker >= 0xC0 &&
    marker <= 0xCF &&
    marker !== 0xC4 &&
    marker !== 0xC8 &&
    marker !== 0xCC
  );
}

function getJpegDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10 || buf[0] !== 0xFF || buf[1] !== 0xD8) {
    return { width: 0, height: 0 };
  }
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xFF) {
      offset += 1;
      continue;
    }
    const marker = buf[offset + 1];
    if (marker === 0xFF) {
      offset += 1;
      continue;
    }
    if (marker === 0xD8 || marker === 0xD9 || (marker >= 0xD0 && marker <= 0xD7)) {
      offset += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(offset + 2);
    if (segLen < 2 || offset + 2 + segLen > buf.length) break;
    if (isJpegSofMarker(marker)) {
      if (offset + 9 > buf.length) break;
      const height = buf.readUInt16BE(offset + 5);
      const width = buf.readUInt16BE(offset + 7);
      return { width, height };
    }
    offset += 2 + segLen;
  }
  return { width: 0, height: 0 };
}

function readFlacPictureType(flacBuf, block) {
  if (block.type !== 6 || block.end - block.start < 8) return null;
  return flacBuf.readUInt32BE(block.start + 4);
}

function buildFlacPictureBlock(imageBuffer, width, height, isLast) {
  const mimeBuf = Buffer.from('image/jpeg', 'ascii');
  const payloadLen = 32 + mimeBuf.length + imageBuffer.length;
  const block = Buffer.alloc(4 + payloadLen);

  // METADATA_BLOCK_HEADER: optional isLast bit | block type 6 (PICTURE).
  block[0] = 6 | (isLast ? 0x80 : 0);
  block[1] = (payloadLen >> 16) & 0xFF;
  block[2] = (payloadLen >> 8) & 0xFF;
  block[3] = payloadLen & 0xFF;

  let p = 4;
  block.writeUInt32BE(3, p); // Picture type 3: Cover (front)
  p += 4;
  block.writeUInt32BE(mimeBuf.length, p);
  p += 4;
  mimeBuf.copy(block, p);
  p += mimeBuf.length;
  block.writeUInt32BE(0, p); // Description length = 0
  p += 4;
  block.writeUInt32BE(width, p);
  p += 4;
  block.writeUInt32BE(height, p);
  p += 4;
  block.writeUInt32BE(24, p); // Color depth = 24-bit
  p += 4;
  block.writeUInt32BE(0, p); // Indexed colors = 0
  p += 4;
  block.writeUInt32BE(imageBuffer.length, p);
  p += 4;
  imageBuffer.copy(block, p);

  return block;
}

// Embeds a JPEG buffer as a Front Cover METADATA_BLOCK_PICTURE (type 6) into a FLAC file.
function embedFlacCoverArt(flacPath, imageBuffer) {
  if (!flacPath || !isJpegBuffer(imageBuffer)) return false;

  try {
    const flacBuf = fs.readFileSync(flacPath);
    if (flacBuf.length < 42 || flacBuf.slice(0, 4).toString('ascii') !== 'fLaC') {
      return false;
    }

    const { width, height } = getJpegDimensions(imageBuffer);
    if (!width || !height) {
      return false;
    }

    // FLAC stores the metadata block length in 24 bits.
    if (32 + Buffer.byteLength('image/jpeg') + imageBuffer.length > 0xFFFFFF) {
      return false;
    }

    const blocks = [];
    let offset = 4;
    let audioStart = null;
    while (offset + 4 <= flacBuf.length) {
      const headerByte = flacBuf[offset];
      const isLast = (headerByte & 0x80) !== 0;
      const type = headerByte & 0x7F;
      const blockLen = (flacBuf[offset + 1] << 16) | (flacBuf[offset + 2] << 8) | flacBuf[offset + 3];
      const nextOffset = offset + 4 + blockLen;
      if (nextOffset > flacBuf.length) {
        return false;
      }

      blocks.push({
        start: offset,
        end: nextOffset,
        type,
        isLast,
      });

      offset = nextOffset;
      if (isLast) {
        audioStart = offset;
        break;
      }
    }

    if (audioStart === null || blocks.length === 0 || blocks[0].type !== 0) {
      return false;
    }

    const keptBlocks = blocks.filter(
      (block) => !(block.type === 6 && readFlacPictureType(flacBuf, block) === 3),
    );
    const paddingIndex = keptBlocks.findIndex((block) => block.type === 1);
    const insertIndex = paddingIndex === -1 ? keptBlocks.length : paddingIndex;
    const outputBlocks = [...keptBlocks];
    outputBlocks.splice(insertIndex, 0, { picture: true });

    const outParts = [flacBuf.subarray(0, 4)];
    for (let index = 0; index < outputBlocks.length; index += 1) {
      const outputBlock = outputBlocks[index];
      const isLast = index === outputBlocks.length - 1;

      if (outputBlock.picture) {
        outParts.push(buildFlacPictureBlock(imageBuffer, width, height, isLast));
        continue;
      }

      const header = Buffer.alloc(4);
      header[0] = outputBlock.type | (isLast ? 0x80 : 0);
      header[1] = flacBuf[outputBlock.start + 1];
      header[2] = flacBuf[outputBlock.start + 2];
      header[3] = flacBuf[outputBlock.start + 3];
      outParts.push(header, flacBuf.subarray(outputBlock.start + 4, outputBlock.end));
    }
    outParts.push(flacBuf.subarray(audioStart));

    const tempPath = `${flacPath}.cover-${process.pid}-${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tempPath, Buffer.concat(outParts));
      renameSyncWithRetry(tempPath, flacPath);
      return true;
    } catch (writeErr) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {}
      throw writeErr;
    }
  } catch (error) {
    logger.warn(`Could not embed cover art: ${error?.message || String(error)}`, { flacPath });
    return false;
  }
}

module.exports = {
  buildTrackTags,
  formatArtistName,
  isHiResQuality,
  applyReleaseStreamQuality,
  EMBED_TAG_DEFINITIONS,
  DEFAULT_EMBED_TAGS,
  normalizeEmbedTags,
  buildFlacMetadataFields,
  normalizeArtistSeparator,
  normalizeArtistNames,
  fetchCoverImageBuffer,
  embedFlacCoverArt,
};
