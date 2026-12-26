'use strict';

// In-memory TTL/LRU catalog cache.

const CATALOG_CACHE_TTL_MS = 15 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const ALBUM_CACHE_MAX_ITEMS = 100;
const ARTIST_CACHE_MAX_ITEMS = 100;
const SEARCH_CACHE_MAX_ITEMS = 100;

// Small TTL/LRU cache with a Map-compatible get/set/has/delete/clear API.
class TtlCache {
  constructor({ ttlMs, maxEntries, now = Date.now } = {}) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('ttlMs must be a positive number');
    }
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new TypeError('maxEntries must be a positive integer');
    }

    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.generation = 0;
  }

  isExpired(entry) {
    return this.now() >= entry.expiresAt;
  }

  get(key) {
    const entry = this.entries.get(key);

    if (!entry) {
      return undefined;
    }

    if (this.isExpired(entry)) {
      this.entries.delete(key);
      return undefined;
    }

    // Move the key to the end of the Map so it becomes the freshest LRU entry.
    this.entries.delete(key);
    this.entries.set(key, entry);

    return entry.value;
  }

  has(key) {
    const entry = this.entries.get(key);

    if (!entry) {
      return false;
    }

    if (this.isExpired(entry)) {
      this.entries.delete(key);
      return false;
    }

    return true;
  }

  // Returns a value even after its TTL elapsed, as long as it is not older than `maxAgeMs`.
  peek(key, { maxAgeMs = Infinity } = {}) {
    const entry = this.entries.get(key);

    if (!entry) {
      return undefined;
    }

    if (this.now() - entry.storedAt > maxAgeMs) {
      return undefined;
    }

    return entry.value;
  }

  set(key, value) {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }

    if (this.entries.size >= this.maxEntries) {
      this.pruneExpired();
    }

    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }

    const now = this.now();
    this.entries.set(key, {
      value,
      storedAt: now,
      expiresAt: now + this.ttlMs,
    });

    return this;
  }

  delete(key) {
    return this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
    this.generation += 1;
  }

  pruneExpired() {
    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry)) {
        this.entries.delete(key);
      }
    }
  }

  get size() {
    this.pruneExpired();
    return this.entries.size;
  }
}

// How long an expired cache entry may still be served while it refreshes in the background.
const DEFAULT_STALE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Cache-first loader with stale-while-revalidate.
function loadWithCache({
  cache,
  requests,
  key,
  load,
  staleWindowMs = DEFAULT_STALE_WINDOW_MS,
  shouldCache = null,
}) {
  // Check stale before fresh without deleting an expired-but-servable entry.
  const entry = cache.entries?.get(key);
  const now = typeof cache.now === 'function' ? cache.now() : Date.now();
  const isFresh = entry && now < entry.expiresAt;
  if (isFresh) {
    return cache.get(key);
  }

  const stale =
    entry && now - entry.storedAt <= staleWindowMs
      ? entry.value
      : cache.peek(key, { maxAgeMs: staleWindowMs });

  let pending = requests.get(key);
  if (!pending) {
    const startGen = cache.generation;
    pending = Promise.resolve()
      .then(load)
      .then((value) => {
        const allowCache = typeof shouldCache === 'function' ? shouldCache(value) : true;
        if (allowCache && value !== undefined && value !== null && cache.generation === startGen) {
          cache.set(key, value);
        }
        return value;
      })
      .finally(() => {
        if (requests.get(key) === pending) {
          requests.delete(key);
        }
      });
    requests.set(key, pending);
  }

  if (stale !== undefined) {
    // Prevent unhandled rejection when background refresh fails.
    pending.catch(() => {});
    return stale;
  }

  return pending;
}

const albumCache = new TtlCache({
  ttlMs: CATALOG_CACHE_TTL_MS,
  maxEntries: ALBUM_CACHE_MAX_ITEMS,
});
const artistCache = new TtlCache({
  ttlMs: CATALOG_CACHE_TTL_MS,
  maxEntries: ARTIST_CACHE_MAX_ITEMS,
});
const searchCache = new TtlCache({
  ttlMs: SEARCH_CACHE_TTL_MS,
  maxEntries: SEARCH_CACHE_MAX_ITEMS,
});

function clearAllCaches() {
  albumCache.clear();
  artistCache.clear();
  searchCache.clear();
}

module.exports = {
  loadWithCache,
  albumCache,
  artistCache,
  searchCache,
  clearAllCaches,
};
