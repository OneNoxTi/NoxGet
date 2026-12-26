'use strict';

const auth = require('./auth');
const { createLogger } = require('./logger');

const logger = createLogger('api');
const { loadSavedSession } = auth;
const {
  getApiContext,
  requestTrackManifest,
  tidalApiRequest,
} = require('./tidal/apiClient');
const { formatArtistName, applyReleaseStreamQuality } = require('./downloads/metadata');
const {
  albumCache,
  artistCache,
  searchCache,
  loadWithCache,
} = require('./catalog/cache');
const {
  getCoverUrl,
  getArtistPictureUrl,
  resolveReleaseType,
  partitionReleasesByType,
  sortReleasesNewestFirst,
  isArtistInReleaseAuthor,
  isReleaseAvailable,
  normalizeVersionName,
  stripRatingMarkers,
  composeTitleWithVersion,
  getExplicitTrackSummary,
  extractAndResolveArtists,
} = require('./catalog/release');

const MAX_SIMILAR_ARTISTS = 25;
const ARTIST_ALBUMS_PAGE_LIMIT = 100;
const ARTIST_ALBUMS_MAX_PAGES = 10;
const ARTIST_ALBUMS_PAGE_DELAY_MS = 100;
const MAX_ALBUM_ITEM_PAGES = 50;

// Cache keys include the account and the country: the TIDAL catalog may differ between users and regions.
function getCatalogCacheScope(session) {
  if (!session) {
    return 'guest:US';
  }

  return `${session.userId ?? 'unknown'}:${session.countryCode || 'US'}`;
}

// Coalesces identical catalog loads.
const albumRequests = new Map();
const artistRequests = new Map();
const searchRequests = new Map();

async function fetchRawAlbumDetailsCached(albumId, scope) {
  const cacheKey = `${scope}:${albumId}`;
  return loadWithCache({
    cache: albumCache,
    requests: albumRequests,
    key: cacheKey,
    load: () => fetchAlbumDetails(albumId),
  });
}

// Loads one release exactly as TIDAL states it.
async function getAlbumDetails(albumIdInput) {
  if (!albumIdInput) {
    throw new Error('Album ID is required');
  }
  const albumId = String(albumIdInput).trim();
  if (!/^\d+$/.test(albumId)) {
    throw new Error('Invalid album ID');
  }

  const savedSession = await loadSavedSession();
  if (savedSession && savedSession.subscription === 'expired') {
    throw new Error('Your TIDAL subscription is inactive or expired. Please check your account');
  }

  const scope = getCatalogCacheScope(savedSession);
  return fetchRawAlbumDetailsCached(albumId, scope);
}

async function fetchAlbumDetails(albumId) {
  // Fetch album metadata and first track page concurrently; guard against unhandled rejection.
  const albumPromise = tidalApiRequest(`/albums/${albumId}`);
  const firstItemsPromise = tidalApiRequest(`/albums/${albumId}/items?limit=100&offset=0`);
  firstItemsPromise.catch(() => {});
  const album = await albumPromise;

  const tracks = [];
  let offset = 0;
  const limit = 100;
  let totalRawItems = 0;
  let totalAtmosOnlyItems = 0;

  for (let page = 0; page < MAX_ALBUM_ITEM_PAGES; page += 1) {
    const itemsData =
      offset === 0
        ? await firstItemsPromise
        : await tidalApiRequest(`/albums/${albumId}/items?limit=${limit}&offset=${offset}`);
    const rawItems = Array.isArray(itemsData?.items) ? itemsData.items : [];
    for (const entry of rawItems) {
      if (entry?.type && String(entry.type).toLowerCase() !== 'track') {
        continue;
      }
      totalRawItems += 1;
      const item = entry.item || entry;
      if (!item || !item.id) continue;

      const rawModes = Array.isArray(item.audioModes) ? item.audioModes : [];
      const rawTags = Array.isArray(item.mediaMetadata?.tags) ? item.mediaMetadata.tags : [];

      // Ignore tracks that only have Atmos available (no Stereo support)
      const isOnlyAtmos =
        (item.audioMode === 'DOLBY_ATMOS' && !rawModes.includes('STEREO')) ||
        (rawModes.length > 0 && !rawModes.includes('STEREO') && rawModes.includes('DOLBY_ATMOS')) ||
        (rawTags.includes('DOLBY_ATMOS') && rawModes.length > 0 && !rawModes.includes('STEREO'));

      if (isOnlyAtmos) {
        totalAtmosOnlyItems++;
        continue;
      }

      const audioModes = rawModes.filter((m) => m !== 'DOLBY_ATMOS');
      const mediaTags = rawTags.filter((t) => t !== 'DOLBY_ATMOS');

      const existingIdx =
        item.trackNumber == null
          ? tracks.findIndex((t) => t.id === item.id)
          : tracks.findIndex(
              (t) => t.trackNumber === item.trackNumber && t.volumeNumber === (item.volumeNumber || 1),
            );
      if (existingIdx !== -1) {
        continue;
      }

      const trackArtistsData = extractAndResolveArtists(item, album.artist?.name || '');

      tracks.push({
        id: item.id,
        trackId: item.id,
        albumId: album.id,
        trackNumber: item.trackNumber,
        volumeNumber: item.volumeNumber || 1,
        title: composeTitleWithVersion(item.title, normalizeVersionName(item.version)),
        rawTitle: item.title || '',
        version: null,
        rawVersion: item.version || null,
        duration: item.duration || 0,
        explicit: Boolean(item.explicit),
        genre: item.genre || album.genre || null,
        isrc: item.isrc || null,
        audioQuality: item.audioQuality || null,
        audioMode: 'STEREO',
        audioModes,
        mediaTags,
        replayGain: item.replayGain ?? null,
        peak: item.peak ?? null,
        streamReady: item.streamReady !== false,
        allowStreaming: item.allowStreaming !== false,
        streamStartDate: item.streamStartDate || null,
        artistId: trackArtistsData.primaryArtistId,
        artists: trackArtistsData.artists,
        artistName: trackArtistsData.artistName,
        rawArtistName: trackArtistsData.rawArtistName,
      });
    }

    offset += rawItems.length;
    const total = itemsData?.totalNumberOfItems ?? rawItems.length;
    if (rawItems.length === 0 || offset >= total) {
      break;
    }
  }

  if (tracks.length === 0) {
    if (totalRawItems > 0 && totalAtmosOnlyItems >= totalRawItems) {
      throw new Error('This release only contains Dolby Atmos spatial audio tracks (Stereo audio is not available).');
    }
    const session = await loadSavedSession();
    throw new Error(`No tracks found for this release in your region (${session?.countryCode || 'US'}).`);
  }

  const albumArtistsData = extractAndResolveArtists(album, 'Unknown Artist');
  const artistId = albumArtistsData.primaryArtistId;
  const rawPrimaryArtist = albumArtistsData.rawArtistName;
  const artistName = formatArtistName(albumArtistsData.artistName);

  const albumMediaTags = (album.mediaMetadata?.tags || []).filter((t) => t !== 'DOLBY_ATMOS');
  const albumAudioModes = (album.audioModes || []).filter((m) => m !== 'DOLBY_ATMOS');
  const albumHasHiRes =
    albumMediaTags.includes('HIRES_LOSSLESS') ||
    album.audioQuality === 'HI_RES_LOSSLESS' ||
    tracks.some((t) => t.mediaTags?.includes('HIRES_LOSSLESS') || t.audioQuality === 'HI_RES_LOSSLESS');

  // TIDAL may keep HIRES_LOSSLESS tags on a release while advertising LOSSLESS for the album.
  const { bitDepth, sampleRate } = applyReleaseStreamQuality(tracks, { albumHasHiRes });

  const effectiveQuality = albumHasHiRes ? 'HI_RES_LOSSLESS' : album.audioQuality || null;

  const { type: effectiveAlbumType, rawType: rawAlbumType } = resolveReleaseType(album.type);
  const rawAlbumTitle = album.title || '';
  const albumVersion = normalizeVersionName(album.version);

  // TIDAL states the rating once for the release.
  const explicitSummary = getExplicitTrackSummary(tracks);
  const releaseExplicit = Boolean(album.explicit);

  const result = {
    id: album.id,
    albumId: album.id,
    title: stripRatingMarkers(rawAlbumTitle),
    rawTitle: rawAlbumTitle,
    version: albumVersion,
    rawVersion: album.version || null,
    type: effectiveAlbumType,
    rawType: rawAlbumType,
    artistId,
    artistName,
    rawArtistName: rawPrimaryArtist,
    artists: albumArtistsData.artists,
    genre: album.genre || null,
    releaseDate: album.releaseDate || null,
    rawReleaseDate: album.releaseDate || null,
    duration: album.duration || 0,
    numberOfTracks: album.numberOfTracks || tracks.length,
    numberOfVideos: album.numberOfVideos || 0,
    numberOfVolumes: album.numberOfVolumes || 1,
    explicit: releaseExplicit,
    explicitTracks: explicitSummary.explicitTracks,
    audioQuality: effectiveQuality,
    bitDepth,
    sampleRate,
    qualityMeasured: false,
    audioModes: albumAudioModes,
    mediaTags: albumMediaTags,
    upc: album.upc || null,
    copyright: album.copyright || null,
    popularity: album.popularity ?? null,
    url: album.url || `https://tidal.com/browse/album/${album.id}`,
    coverId: album.cover || null,
    coverUrl: getCoverUrl(album.cover, '640x640'),
    coverUrlLarge: getCoverUrl(album.cover, '1280x1280'),
    vibrantColor: album.vibrantColor || null,
    allowStreaming: album.allowStreaming !== false,
    streamReady: album.streamReady !== false,
    streamStartDate: album.streamStartDate || null,
    tracks,
  };

  return result;
}

function sortArtistDiscographyCache(art) {
  if (!art) return art;
  for (const key of ['albums', 'eps', 'singles']) {
    if (Array.isArray(art[key])) {
      art[key] = sortReleasesNewestFirst(art[key]);
    }
  }
  return art;
}

async function getArtistDetails(artistIdInput) {
  if (!artistIdInput) {
    throw new Error('Artist ID is required');
  }
  const artistId = String(artistIdInput).trim();
  if (!/^\d+$/.test(artistId)) {
    throw new Error('Invalid artist ID');
  }
  const scope = getCatalogCacheScope(await loadSavedSession());
  const cacheKey = `${scope}:${artistId}`;

  return loadWithCache({
    cache: artistCache,
    requests: artistRequests,
    key: cacheKey,
    load: () => fetchArtistDetails(artistId),
    shouldCache: (value) => !value?._partialDiscography,
  });
}

async function fetchAllArtistAlbums(artistId, filter = null) {
  const allItems = [];
  let offset = 0;

  for (let page = 0; page < ARTIST_ALBUMS_MAX_PAGES; page += 1) {
    if (page > 0 && ARTIST_ALBUMS_PAGE_DELAY_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, ARTIST_ALBUMS_PAGE_DELAY_MS));
    }

    const queryPrefix = filter ? `filter=${encodeURIComponent(filter)}&` : '';
    const endpoint = `/artists/${artistId}/albums?${queryPrefix}limit=${ARTIST_ALBUMS_PAGE_LIMIT}&offset=${offset}`;

    let data;
    try {
      data = await tidalApiRequest(endpoint);
    } catch (err) {
      if (page === 0) throw err;
      logger.warn(
        `Failed to fetch artist albums page ${page + 1} (filter=${filter || 'none'}) for artist ${artistId}: ${err.message}`,
      );
      break;
    }

    const rawItems = Array.isArray(data?.items) ? data.items : [];
    allItems.push(...rawItems);
    offset += rawItems.length;

    const total = Number(data?.totalNumberOfItems);
    if (rawItems.length === 0) {
      break;
    }
    if (Number.isFinite(total) && total >= 0) {
      if (offset >= total) break;
    } else if (rawItems.length < ARTIST_ALBUMS_PAGE_LIMIT) {
      break;
    }
  }

  return allItems;
}

async function fetchArtistDetails(artistId) {
  // The artist header, the discography lists and the Fans Also Like list are independent requests.
  const [artistRes, albumsRes, epsSinglesRes, compRes, similarRes] = await Promise.allSettled([
    tidalApiRequest(`/artists/${artistId}`),
    fetchAllArtistAlbums(artistId, 'ALBUMS'),
    fetchAllArtistAlbums(artistId, 'EPSANDSINGLES'),
    fetchAllArtistAlbums(artistId, 'COMPILATIONS'),
    tidalApiRequest(`/artists/${artistId}/similar?limit=${MAX_SIMILAR_ARTISTS}`),
  ]);

  if (artistRes.status !== 'fulfilled' || !artistRes.value) {
    throw artistRes.reason || new Error('Requested resource not found on TIDAL');
  }

  const artist = artistRes.value;
  const rawArtistName = (artist.name || '').trim();

  const mapRelease = (alb) => {
    const relArtistsData = extractAndResolveArtists(alb, rawArtistName || 'Unknown Artist');
    const { type: effectiveType, rawType } = resolveReleaseType(alb.type);
    const rawTitle = alb.title || '';
    const rawVersion = alb.version || null;
    const relArtistId = alb.artist?.id || (Array.isArray(alb.artists) && alb.artists[0]?.id) || artist.id;
    const relMediaTags = (alb.mediaMetadata?.tags || []).filter((t) => t !== 'DOLBY_ATMOS');

    const item = {
      id: alb.id,
      albumId: alb.id,
      title: stripRatingMarkers(rawTitle),
      rawTitle,
      version: normalizeVersionName(rawVersion),
      rawVersion,
      type: effectiveType,
      rawType,
      category: effectiveType,
      artistName: relArtistsData.artistName,
      rawArtistName: relArtistsData.rawArtistName,
      artistId: relArtistId,
      artists: relArtistsData.artists,
      releaseDate: alb.releaseDate || null,
      rawReleaseDate: alb.releaseDate || null,
      duration: alb.duration || 0,
      numberOfTracks: alb.numberOfTracks || 0,
      upc: alb.upc || null,
      explicit: Boolean(alb.explicit),
      audioQuality: alb.audioQuality || null,
      audioModes: (alb.audioModes || []).filter((m) => m !== 'DOLBY_ATMOS'),
      mediaTags: relMediaTags,
      coverId: alb.cover || null,
      coverUrl: getCoverUrl(alb.cover, '320x320'),
      coverUrlLarge: getCoverUrl(alb.cover, '640x640'),
      url: alb.url || `https://tidal.com/browse/album/${alb.id}`,
      allowStreaming: alb.allowStreaming !== false,
      streamReady: alb.streamReady !== false,
      streamStartDate: alb.streamStartDate || null,
    };

    return item;
  };

  const mapSimilarArtist = (similar) => {
    const name = (similar?.name || '').trim();
    if (!similar?.id || !name) return null;
    return {
      id: similar.id,
      artistId: similar.id,
      name,
      rawName: name,
      pictureUrl: getArtistPictureUrl(similar.picture, '320x320'),
      popularity: similar.popularity ?? null,
      url: similar.url || `https://tidal.com/browse/artist/${similar.id}`,
    };
  };

  // TIDAL is the source of truth for release kinds.
  const albumsItems = [];
  const epsSinglesItems = [];
  let compilations = [];

  let similarArtists = [];

  try {
    if (albumsRes.status === 'fulfilled' && Array.isArray(albumsRes.value)) {
      const rawAlbums = albumsRes.value;
      albumsItems.push(...rawAlbums.filter(isReleaseAvailable).map(mapRelease));
    }

    if (epsSinglesRes.status === 'fulfilled' && Array.isArray(epsSinglesRes.value)) {
      const rawEpsSingles = epsSinglesRes.value;
      epsSinglesItems.push(...rawEpsSingles.filter(isReleaseAvailable).map(mapRelease));
    }

    if (compRes.status === 'fulfilled' && Array.isArray(compRes.value)) {
      const rawComp = compRes.value;
      const availableComp = rawComp.filter(isReleaseAvailable);

      // The COMPILATIONS filter is not a separate tab: it only catches releases (often singles) that TIDAL returns for this filter.
      const targetArtistObj = {
        id: artistId,
        name: rawArtistName || artist.name,
        rawName: rawArtistName || artist.name,
      };
      compilations = availableComp
        .filter((alb) => isArtistInReleaseAuthor(alb, targetArtistObj))
        .map(mapRelease);
    }

    if (similarRes.status === 'fulfilled' && similarRes.value) {
      const rawSimilar = Array.isArray(similarRes.value.items) ? similarRes.value.items : [];
      // The artist itself is occasionally returned; dedupe by id as well.
      const seenSimilarIds = new Set([String(artistId)]);

      for (const candidate of rawSimilar) {
        const mapped = mapSimilarArtist(candidate);
        const similarId = String(mapped?.id ?? '');
        if (!mapped || !similarId || seenSimilarIds.has(similarId)) continue;
        seenSimilarIds.add(similarId);
        similarArtists.push(mapped);
      }

      // Keep the tab compact even when TIDAL ignores the requested limit.
      similarArtists = similarArtists.slice(0, MAX_SIMILAR_ARTISTS);
    }
  } catch (err) {
    logger.error('Error fetching artist details', err);
  }

  const allFilteredFailed =
    albumsRes.status === 'rejected' &&
    epsSinglesRes.status === 'rejected' &&
    compRes.status === 'rejected';
  const partialFailure =
    albumsRes.status === 'rejected' || epsSinglesRes.status === 'rejected';
  if (partialFailure && !allFilteredFailed) {
    logger.warn('Partial artist discography fetch failure; skipping cache', {
      artistId,
      albumsError: albumsRes.status === 'rejected' ? albumsRes.reason?.message || String(albumsRes.reason) : null,
      epsSinglesError: epsSinglesRes.status === 'rejected' ? epsSinglesRes.reason?.message || String(epsSinglesRes.reason) : null,
    });
  }

  if (
    albumsItems.length === 0 &&
    epsSinglesItems.length === 0 &&
    compilations.length === 0
  ) {
    try {
      const rawItems = await fetchAllArtistAlbums(artistId, null);
      albumsItems.push(...rawItems.filter(isReleaseAvailable).map(mapRelease));
    } catch (err) {
      if (allFilteredFailed) {
        throw err || albumsRes.reason || new Error('Failed to load artist discography');
      }
    }
  }

  const partitioned = partitionReleasesByType([
    ...albumsItems,
    ...epsSinglesItems,
    ...compilations,
  ]);

  const albums = partitioned.albums;
  const eps = partitioned.eps;
  const singles = partitioned.singles;

  const result = {
    id: artist.id,
    name: rawArtistName,
    rawName: rawArtistName,
    pictureUrl: getArtistPictureUrl(artist.picture, '750x750'),
    pictureUrlSmall: getArtistPictureUrl(artist.picture, '320x320'),
    popularity: artist.popularity ?? null,
    url: artist.url || `https://tidal.com/browse/artist/${artist.id}`,
    albums,
    eps,
    singles,
    similarArtists,
  };

  if (partialFailure) {
    Object.defineProperty(result, '_partialDiscography', { value: true, enumerable: false });
  }

  return sortArtistDiscographyCache(result);
}

// Searches TIDAL catalog for artists, albums, and tracks
async function search(queryInput, limit = 5) {
  if (!queryInput || typeof queryInput !== 'string') {
    return { artists: [], albums: [], tracks: [], topHit: null };
  }
  const query = queryInput.trim();
  if (!query) {
    return { artists: [], albums: [], tracks: [], topHit: null };
  }

  const cacheKey = `${getCatalogCacheScope(await loadSavedSession())}#${query.toLowerCase()}#${limit}`;

  const result = await loadWithCache({
    cache: searchCache,
    requests: searchRequests,
    key: cacheKey,
    load: () => fetchSearchResults(query, limit),
  });
  return result;
}

async function fetchSearchResults(query, limit) {
  try {
    const encoded = encodeURIComponent(query);
    const data = await tidalApiRequest(`/search?query=${encoded}&limit=${limit}`);

    let topHit = null;
    if (data?.topHit?.value && data.topHit.type) {
      const th = data.topHit.value;
      const thType = data.topHit.type;
      if (thType === 'ARTISTS') {
        const artName = (th.name || '').trim();
        topHit = {
          type: 'artist',
          id: th.id,
          name: artName,
          rawName: artName,
          title: artName,
          pictureUrl: getArtistPictureUrl(th.picture, '160x160'),
        };
      } else if (thType === 'ALBUMS') {
        if (isReleaseAvailable(th)) {
          const albArtistsData = extractAndResolveArtists(th, 'Unknown Artist');
          const thTitle = th.title || '';
          const thVer = th.version || null;
          topHit = {
            type: 'album',
            id: th.id,
            albumId: th.id,
            title: stripRatingMarkers(thTitle),
            rawTitle: thTitle,
            version: normalizeVersionName(thVer),
            rawVersion: thVer,
            artistName: albArtistsData.artistName,
            rawArtistName: albArtistsData.rawArtistName,
            artistId: albArtistsData.primaryArtistId,
            artists: albArtistsData.artists,
            coverUrl: getCoverUrl(th.cover, '160x160'),
          };
        }
      } else if (thType === 'TRACKS') {
        const trkArtistsData = extractAndResolveArtists(th, 'Unknown Artist');
        const thTitle = th.title || '';
        topHit = {
          type: 'track',
          id: th.id,
          trackId: th.id,
          title: composeTitleWithVersion(thTitle, normalizeVersionName(th.version)),
          rawTitle: thTitle,
          version: null,
          rawVersion: th.version || null,
          albumId: th.album?.id || null,
          albumTitle: th.album?.title || '',
          artistName: trkArtistsData.artistName,
          rawArtistName: trkArtistsData.rawArtistName,
          artistId: trkArtistsData.primaryArtistId,
          artists: trkArtistsData.artists,
          coverUrl: getCoverUrl(th.album?.cover, '160x160'),
        };
      }
    }

    const artists = (data?.artists?.items || []).map((a) => {
      const artName = (a.name || 'Unknown Artist').trim();
      return {
        type: 'artist',
        id: a.id,
        artistId: a.id,
        name: artName,
        rawName: artName,
        pictureUrl: getArtistPictureUrl(a.picture, '160x160'),
        url: a.url || `https://tidal.com/browse/artist/${a.id}`,
      };
    });

    const albums = (data?.albums?.items || []).filter(isReleaseAvailable).map((alb) => {
      const albArtistsData = extractAndResolveArtists(alb, 'Unknown Artist');
      const effectiveType = alb.type || 'ALBUM';
      const rawTitle = alb.title || '';
      const rawVersion = alb.version || null;
      const albArtistId = albArtistsData.primaryArtistId;
      return {
        type: 'album',
        id: alb.id,
        albumId: alb.id,
        title: stripRatingMarkers(rawTitle),
        rawTitle,
        version: normalizeVersionName(rawVersion),
        rawVersion,
        typeCategory: effectiveType,
        artistName: albArtistsData.artistName,
        rawArtistName: albArtistsData.rawArtistName,
        artistId: albArtistId,
        artists: albArtistsData.artists,
        coverUrl: getCoverUrl(alb.cover, '160x160'),
        releaseDate: alb.releaseDate || null,
        rawReleaseDate: alb.releaseDate || null,
        year: alb.releaseDate ? String(alb.releaseDate).slice(0, 4) : '',
        url: alb.url || `https://tidal.com/browse/album/${alb.id}`,
      };
    });

    const tracks = (data?.tracks?.items || []).map((t) => {
      const trkArtistsData = extractAndResolveArtists(t, 'Unknown Artist');
      const trkTitle = t.title || '';
      return {
        type: 'track',
        id: t.id,
        trackId: t.id,
        title: composeTitleWithVersion(trkTitle, normalizeVersionName(t.version)),
        rawTitle: trkTitle,
        version: null,
        rawVersion: t.version || null,
        duration: t.duration || 0,
        explicit: Boolean(t.explicit),
        audioQuality: t.audioQuality || null,
        albumId: t.album?.id || null,
        albumTitle: t.album?.title || '',
        artistId: trkArtistsData.primaryArtistId,
        artists: trkArtistsData.artists,
        artistName: trkArtistsData.artistName,
        rawArtistName: trkArtistsData.rawArtistName,
        coverUrl: getCoverUrl(t.album?.cover, '160x160'),
      };
    });

    const result = {
      isDirectLink: false,
      topHit,
      artists,
      albums,
      tracks,
    };

    return result;
  } catch (err) {
    logger.error(`Search query error: ${err.message}`);
    // Do not disguise network errors and missing authorization as "nothing found":
    // the renderer shows a message that explains the actual reason.
    throw err;
  }
}

module.exports = {
  getApiContext,
  requestTrackManifest,
  getAlbumDetails,
  getArtistDetails,
  search,
};
