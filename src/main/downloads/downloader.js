const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseStringPromise } = require('xml2js');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const auth = require('../auth');
const { createLogger } = require('../logger');
const { TIDAL_API_URL, TIDAL_FALLBACK_API_URL, buildTidalHeaders } = require('../tidal/http');
const {
  getApiCooldownUntil,
  noteApiRateLimit,
  getPlaybackCooldownUntil,
  waitForPlaybackSlot,
  notePlaybackRateLimit,
  notePlaybackSuccess,
} = require('../tidal/rateGate');
const {
  buildTrackTags,
  buildFlacMetadataFields,
  embedFlacCoverArt,
  fetchCoverImageBuffer,
  isHiResQuality,
} = require('./metadata');

const logger = createLogger('download');

// Remaps an `app.asar` binary path to `app.asar.unpacked` for packaged builds.
function resolveUnpackedBinaryPath(bundledPath, { exists = fs.existsSync } = {}) {
  if (typeof bundledPath !== 'string' || bundledPath.length === 0) {
    return bundledPath;
  }

  const normalized = bundledPath.replace(/[\\/]+/g, path.sep);
  const marker = `${path.sep}app.asar${path.sep}`;
  const markerIndex = normalized.lastIndexOf(marker);

  if (markerIndex === -1) {
    return bundledPath;
  }

  const unpackedPath =
    normalized.slice(0, markerIndex) +
    `${path.sep}app.asar.unpacked` +
    normalized.slice(markerIndex + marker.length - 1);

  return exists(unpackedPath) ? unpackedPath : bundledPath;
}

const FFMPEG_BINARY_PATH = resolveUnpackedBinaryPath(ffmpegInstaller.path);
ffmpeg.setFfmpegPath(FFMPEG_BINARY_PATH);

const MASTER_KEY_B64 = 'UIlTTEMmmLfGowo/UC60x2H45W6MdGgTRfo/umg4754=';

const NETWORK_HEADER_TIMEOUT_MS = 30 * 1000;
const NETWORK_IDLE_TIMEOUT_MS = 45 * 1000;
const DASH_MANIFEST_TIMEOUT_MS = 6000;

// Parallel DASH segment pool: adaptive concurrency with shared cooldown on 429/503.
const DASH_SEGMENT_CONCURRENCY_MIN = 2;
const DASH_SEGMENT_CONCURRENCY_START = 4;
const DASH_SEGMENT_CONCURRENCY_MAX = 6;
const DASH_SEGMENT_GROWTH_INTERVAL = 8;
// After a throttle the pool re-learns its ceiling slowly: every strike doubles this interval.
const DASH_SEGMENT_GROWTH_STRIKE_STEPS = 2;
// Segments that must succeed before one growth strike is forgiven.
const DASH_SEGMENT_FORGIVE_INTERVAL = 16;
const DASH_SEGMENT_IDLE_RESET_MS = 45000;
const DASH_SEGMENT_RATE_LIMIT_BASE_DELAY_MS = 2000;
const DASH_SEGMENT_RATE_LIMIT_MAX_DELAY_MS = 30 * 1000;
const DASH_SEGMENT_MAX_RETRIES = 5;
const DASH_SEGMENT_NETWORK_RETRY_BASE_DELAY_MS = 500;
const DASH_SEGMENT_NETWORK_RETRY_MAX_DELAY_MS = 8000;

// Transport failures worth a retry: a flaky VPN drops sockets that a second
// attempt recovers, while a 4xx answer stays final.
const DASH_SEGMENT_RETRIABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

// Downloads must never fall back to a lossy stream while a FLAC asset exists,
// so only lossless formats are requested from the v2 manifest service.
const DOWNLOAD_MANIFEST_FORMATS = 'FLAC_HIRES,FLAC';

function isFlacFormat(format) {
  const value = String(format || '').trim().toUpperCase();
  return value === 'FLAC' || value === 'FLAC_HIRES' || value === 'HIRES_LOSSLESS';
}

function delayMs(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(new Error('Download cancelled'));
  }
  if (!(ms > 0)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Download cancelled'));
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// Reads a `Retry-After` header, either delta-seconds or an HTTP date, and returns the requested wait in milliseconds.
function parseRetryAfterMs(value) {
  if (value === null || value === undefined) {
    return 0;
  }
  const raw = String(value).trim();
  if (raw.length === 0) {
    return 0;
  }
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) {
    return seconds > 0 ? Math.round(seconds * 1000) : 0;
  }
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) {
    return 0;
  }
  const wait = timestamp - Date.now();
  return wait > 0 ? wait : 0;
}

// Releases the body of an answer that is not going to be read.
function discardResponseBody(res) {
  try {
    Promise.resolve(res?.body?.cancel?.()).catch(() => {});
  } catch {}
}

// Tells a transport failure apart from an answer that will not change on a retry.
function isRetriableSegmentError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.throttled) return false;

  const name = String(error.name || '');
  const message = String(error.message || '');
  if (name === 'AbortError' || /Download cancelled/i.test(message)) return false;
  if (message.startsWith('Network timeout') || message.startsWith('Download stalled')) {
    return true;
  }
  if (/fetch failed/i.test(message)) return true;

  const codes = [error.code, error.cause?.code]
    .filter((code) => code !== null && code !== undefined)
    .map(String);
  if (codes.some((code) => DASH_SEGMENT_RETRIABLE_CODES.has(code))) return true;

  // undici wraps socket failures in a TypeError whose message says little.
  return name === 'TypeError' && Boolean(error.cause);
}

// Adaptive DASH pool shared by every track download in the process: the
// connections and the cooldown are one budget, so parallel tracks never open
// more CDN requests together than a single track is allowed to.
const dashSegmentPool = {
  limit: DASH_SEGMENT_CONCURRENCY_START,
  active: 0,
  slotWaiters: [],
  cooldownUntil: 0,
  throttleStrikes: 0,
  successStreak: 0,
  growthStrikes: 0,
  lastActivityAt: 0,
};

// Throttled CDN answers seen since the process started; the queue reads deltas
// per track to widen its pacing after a 429 that recovered on retry.
let segmentThrottleEvents = 0;

function getSegmentThrottleCount() {
  return segmentThrottleEvents;
}

function releaseSegmentSlotWaiters(wakeAll = false) {
  if (wakeAll) {
    for (const wake of dashSegmentPool.slotWaiters.splice(0)) {
      try {
        wake();
      } catch {}
    }
    return;
  }
  const available = Math.max(1, dashSegmentPool.limit - dashSegmentPool.active);
  const toWake = dashSegmentPool.slotWaiters.splice(0, available);
  for (const wake of toWake) {
    try {
      wake();
    } catch {}
  }
}

// Forgets the learned DASH concurrency and any running cooldown.
function resetDashSegmentLimiter() {
  dashSegmentPool.limit = DASH_SEGMENT_CONCURRENCY_START;
  dashSegmentPool.cooldownUntil = 0;
  dashSegmentPool.throttleStrikes = 0;
  dashSegmentPool.successStreak = 0;
  dashSegmentPool.growthStrikes = 0;
  dashSegmentPool.lastActivityAt = 0;
}

// Lossy streams (AAC / Hi-AAC) are never written to disk, not even as a fallback.
function lossyStreamError(trackId, source = 'stream manifest') {
  logger.warn(
    `Refused a lossy stream for track ${trackId} (${source}): lossy downloads are disabled, the track was skipped.`,
  );
  const error = new Error(
    `TIDAL only serves a lossy (AAC) stream for track ${trackId}. Lossy downloads are disabled, so the track was skipped.`,
  );
  error.code = 'LOSSY_STREAM_DISABLED';
  return error;
}

function previewOnlyError(trackId) {
  const error = new Error(
    `TIDAL only serves a 30-second preview for track ${trackId}. The full track is not available for download.`,
  );
  error.code = 'PREVIEW_ONLY';
  return error;
}

// Decrypts an AES-128-CTR encrypted TIDAL audio buffer using the track's security token.
function decryptAudioBuffer(buffer, encryptionKeyB64) {
  if (!encryptionKeyB64 || !Buffer.isBuffer(buffer)) return buffer;

  const masterKey = Buffer.from(MASTER_KEY_B64, 'base64');
  const securityToken = Buffer.from(encryptionKeyB64, 'base64');

  const iv = securityToken.subarray(0, 16);
  const encryptedSt = securityToken.subarray(16);

  const decipherSt = crypto.createDecipheriv('aes-128-cbc', masterKey, iv);
  const decryptedSt = Buffer.concat([decipherSt.update(encryptedSt), decipherSt.final()]);

  const key = decryptedSt.subarray(0, 16);
  const nonce = decryptedSt.subarray(16, 24);

  const counter = Buffer.alloc(16);
  nonce.copy(counter, 0);
  counter.writeBigUInt64BE(0n, 8);

  const decipherAudio = crypto.createDecipheriv('aes-128-ctr', key, counter);
  return Buffer.concat([decipherAudio.update(buffer), decipherAudio.final()]);
}

// Decrypts an audio file on disk encrypted with TIDAL AES-128-CTR.
async function decryptAudioFile(filePath, encryptionKeyB64) {
  if (!encryptionKeyB64) return;
  const fileData = fs.readFileSync(filePath);
  const decryptedAudio = decryptAudioBuffer(fileData, encryptionKeyB64);
  fs.writeFileSync(filePath, decryptedAudio);
}

// Parses STREAMINFO block of FLAC (native FLAC or ISO BMFF / fMP4).
function parseFlacStreamInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 42) return null;

  if (buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) {
    const s = 8;
    const sampleRate = (buf[s + 10] << 12) | (buf[s + 11] << 4) | (buf[s + 12] >> 4);
    const bitDepth = (((buf[s + 12] & 0x01) << 4) | (buf[s + 13] >> 4)) + 1;
    if (sampleRate >= 8000 && sampleRate <= 384000 && bitDepth >= 8 && bitDepth <= 32) {
      return { bitDepth, sampleRate };
    }
  }

  const dflaIdx = buf.indexOf('dfLa');
  if (dflaIdx !== -1 && dflaIdx + 26 <= buf.length) {
    const s = dflaIdx + 12;
    const sampleRate = (buf[s + 10] << 12) | (buf[s + 11] << 4) | (buf[s + 12] >> 4);
    const bitDepth = (((buf[s + 12] & 0x01) << 4) | (buf[s + 13] >> 4)) + 1;
    if (sampleRate >= 8000 && sampleRate <= 384000 && bitDepth >= 8 && bitDepth <= 32) {
      return { bitDepth, sampleRate };
    }
  }

  return null;
}

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function renameWithRetry(fromPath, toPath, attempts = 4) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(fromPath, toPath);
      return;
    } catch (error) {
      if (error && error.code === 'EXDEV') {
        fs.copyFileSync(fromPath, toPath);
        unlinkQuietly(fromPath);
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

function readFlacFileStreamInfo(filePath, maxBytes = 64) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 42) return null;
    return parseFlacStreamInfo(buf.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isAacHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  if (buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0) return true;
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    if (buf.indexOf('mp4a') !== -1) return true;
  }
  return false;
}

// Verifies the decrypted stream actually contains a FLAC header (`fLaC` or fMP4 `dfLa`)
// before invoking ffmpeg, preventing AAC bytes from ever being transcoded into `.flac`.
function verifyDownloadedFlacHeader(filePath, trackId) {
  let fd;
  let buf = Buffer.alloc(0);
  try {
    fd = fs.openSync(filePath, 'r');
    const probe = Buffer.alloc(16384);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    buf = probe.subarray(0, bytesRead);
  } catch (error) {
    throw new Error(`Could not inspect downloaded stream for track ${trackId}: ${error?.message || String(error)}`);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }

  const streamInfo = parseFlacStreamInfo(buf);
  if (streamInfo) return streamInfo;

  if (isAacHeader(buf)) {
    throw lossyStreamError(trackId, 'binary stream header');
  }
  throw new Error(`Downloaded stream for track ${trackId} is not a valid FLAC file`);
}

async function probeFlacHeaderFromUrl(streamUrl, encryptionKeyB64 = null, signal = null) {
  if (!streamUrl || signal?.aborted) return null;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(streamUrl, {
      headers: { Range: 'bytes=0-4095' },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      discardResponseBody(res);
      return null;
    }

    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (total < 4096) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
    try {
      await reader.cancel();
    } catch {}
    controller.abort();

    let buf = Buffer.concat(chunks);
    if (encryptionKeyB64 && buf.length >= 42) {
      buf = decryptAudioBuffer(buf.subarray(0, 4096), encryptionKeyB64);
    }

    return parseFlacStreamInfo(buf);
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    if (signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}

// Reads stream quality from a DASH MPD (e.g. `FLAC,44100,16`, `FLAC_HIRES,96000,24`).
function parseDashStreamQuality(manifestXml) {
  if (typeof manifestXml !== 'string' || !manifestXml.includes('<MPD')) return null;

  const rawMatches = [
    ...manifestXml.matchAll(/<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi),
  ];
  if (rawMatches.length === 0) return null;

  const fallbackInitUrl = (manifestXml.match(/initialization="([^"]+)"/i) || [])[1] || null;
  const fallbackRateMatch = manifestXml.match(/audioSamplingRate="(\d+)"/i);

  const parsed = rawMatches.map((match) => {
    const attrs = match[1] || '';
    const body = match[2] || '';
    const representationId = (attrs.match(/\bid="([^"]+)"/i) || [])[1] || '';
    const idParts = representationId.split(',').map((part) => part.trim());
    const codecs = (attrs.match(/\bcodecs="([^"]+)"/i) || [])[1] || '';
    const formatName = (idParts[0] || '').toUpperCase();
    const isFlac = /flac/i.test(codecs) || formatName.startsWith('FLAC');
    const isHiResTag = formatName === 'FLAC_HIRES' || formatName === 'HIRES_LOSSLESS';

    const rateMatch =
      attrs.match(/audioSamplingRate="(\d+)"/i) ||
      body.match(/audioSamplingRate="(\d+)"/i) ||
      (rawMatches.length === 1 ? fallbackRateMatch : null);
    const idRate = Number(idParts[1]);
    const rawSampleRate = rateMatch ? Number(rateMatch[1]) : (idRate > 0 ? idRate : null);
    const sampleRate = rawSampleRate && rawSampleRate >= 8000 ? rawSampleRate : null;
    const idBitDepth = Number(idParts[2]);
    const bitDepth = isFlac && idBitDepth > 0 && idBitDepth <= 32 ? idBitDepth : null;
    const repInitMatch = body.match(/initialization="([^"]+)"/i);
    const initializationUrl = (repInitMatch && repInitMatch[1]) || fallbackInitUrl || null;

    return {
      isFlac,
      bitDepth,
      sampleRate,
      initializationUrl,
      isHiResTag,
    };
  });

  const flacReps = parsed.filter((rep) => rep.isFlac);
  let chosen = parsed[0];
  if (flacReps.length > 0) {
    chosen = flacReps.reduce((best, cur) => {
      const bestDepth = best.bitDepth || (best.isHiResTag ? 24 : 0);
      const curDepth = cur.bitDepth || (cur.isHiResTag ? 24 : 0);
      if (curDepth !== bestDepth) return curDepth > bestDepth ? cur : best;

      const bestRate = best.sampleRate || 0;
      const curRate = cur.sampleRate || 0;
      if (curRate !== bestRate) return curRate > bestRate ? cur : best;

      if (cur.isHiResTag !== best.isHiResTag) return cur.isHiResTag ? cur : best;
      return best;
    });
  }

  return {
    isFlac: chosen.isFlac,
    bitDepth: chosen.bitDepth,
    sampleRate: chosen.sampleRate,
    initializationUrl: chosen.initializationUrl,
  };
}

async function fetchDashManifestXml(manifestUrl, signal = null) {
  if (typeof manifestUrl !== 'string' || manifestUrl.length === 0 || signal?.aborted) return null;

  if (/^data:/i.test(manifestUrl)) {
    const commaIdx = manifestUrl.indexOf(',');
    if (commaIdx === -1) return null;
    const prefix = manifestUrl.slice(0, commaIdx);
    const body = manifestUrl.slice(commaIdx + 1);
    try {
      const xml = /;base64/i.test(prefix)
        ? Buffer.from(body, 'base64').toString('utf8')
        : decodeURIComponent(body);
      return xml.includes('<MPD') ? xml : null;
    } catch {
      return null;
    }
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), DASH_MANIFEST_TIMEOUT_MS);
  try {
    const res = await fetch(manifestUrl, { signal: controller.signal });
    if (!res.ok) {
      discardResponseBody(res);
      return null;
    }
    const xml = await res.text();
    return xml.includes('<MPD') ? xml : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    if (signal) {
      signal.removeEventListener('abort', onParentAbort);
    }
  }
}

// Removes a file if it exists, swallowing transient Windows file-lock errors.
function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {}
}

// Destroys an open WriteStream and waits briefly for its OS handle to close so subsequent unlink calls on Windows do not hit EBUSY/EPERM.
function destroyWriterAndWait(writer, timeoutMs = 500) {
  if (!writer) return Promise.resolve();
  if (writer.closed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    writer.once('close', done);
    try {
      if (!writer.destroyed) {
        writer.destroy();
      }
    } catch {
      done();
    }
  });
}

// Remuxes audio stream into a standard FLAC container with Vorbis tags without re-encoding (-c:a copy).
function normalizeToFlac(inputPath, outputPath, trackMeta = {}, options = {}) {
  const { signal = null, onCommand = null } = options;
  if (signal?.aborted) {
    return Promise.resolve(false);
  }

  const tempFlacPath = outputPath.replace(/\.flac$/i, '') + '.tmp.flac';

  const trackTitle = trackMeta.title ? String(trackMeta.title).trim() : '';
  const metadataFields = buildFlacMetadataFields({ ...trackMeta, title: trackTitle });

  function runFfmpeg(useStreamCopy) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }

      let finished = false;
      const command = ffmpeg(inputPath)
        .audioCodec(useStreamCopy ? 'copy' : 'flac')
        .format('flac')
        .outputOption('-map_metadata', '-1');

      if (!useStreamCopy) {
        if (trackMeta.bitDepth === 16) {
          command.outputOption('-sample_fmt', 's16');
        } else if (trackMeta.bitDepth && trackMeta.bitDepth > 16) {
          command.outputOption('-sample_fmt', 's32');
          if (trackMeta.bitDepth === 24) {
            command.outputOption('-bits_per_raw_sample', '24');
          }
        }
      }

      for (const [key, val] of metadataFields) {
        if (val) {
          command.outputOption('-metadata', `${key}=${val}`);
        }
      }

      const onAbort = () => {
        try {
          command.kill('SIGKILL');
        } catch {}
      };

      const cleanupSignal = () => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof onCommand === 'function') {
        onCommand(command);
      }

      command
        .output(tempFlacPath)
        .on('start', () => {
          if (signal?.aborted) {
            try {
              command.kill('SIGKILL');
            } catch {}
          }
        })
        .on('end', () => {
          if (finished) return;
          finished = true;
          cleanupSignal();
          if (signal?.aborted) {
            unlinkQuietly(tempFlacPath);
            resolve(false);
            return;
          }
          try {
            if (fs.existsSync(tempFlacPath)) {
              renameWithRetry(tempFlacPath, outputPath);
              resolve(true);
            } else {
              resolve(false);
            }
          } catch (error) {
            logger.warn(`Failed to finalize FLAC output: ${error?.message || String(error)}`);
            unlinkQuietly(tempFlacPath);
            resolve(false);
          }
        })
        .on('error', (error) => {
          if (finished) return;
          finished = true;
          cleanupSignal();
          if (!signal?.aborted) {
            logger.warn(
              `ffmpeg ${useStreamCopy ? 'remux' : 'encode'} failed: ${error?.message || String(error)}`,
            );
          }
          unlinkQuietly(tempFlacPath);
          resolve(false);
        })
        .run();
    });
  }

  return runFfmpeg(true).then((ok) => {
    if (ok || signal?.aborted) return ok;
    return runFfmpeg(false);
  });
}

async function fetchWithHeaderTimeout(
  url,
  options = {},
  timeoutMs = NETWORK_HEADER_TIMEOUT_MS,
) {
  const externalSignal = options.signal || null;
  const controller = new AbortController();
  let timedOut = false;

  const forwardAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      forwardAbort();
    } else {
      externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
  }

  const headerTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(headerTimer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', forwardAbort);
    }
  };

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(headerTimer);
    return { response, cleanup };
  } catch (error) {
    cleanup();
    if (externalSignal?.aborted) {
      throw new Error('Download cancelled');
    }
    if (timedOut) {
      throw new Error('Network timeout: the server did not respond');
    }
    throw error;
  }
}

function readChunkWithIdleTimeout(reader, abortController, timeoutMs = NETWORK_IDLE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      try {
        abortController.abort();
      } catch {}
      reject(new Error(`Download stalled: no data received for ${Math.round(timeoutMs / 1000)} seconds`));
    }, timeoutMs);

    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function streamResponseToWriter(response, writeChunk, onChunk, abortController) {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    await writeChunk(buffer);
    if (onChunk) onChunk(buffer.length);
    return;
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      if (abortController.signal.aborted) {
        throw new Error('Download cancelled');
      }
      const { done, value } = await readChunkWithIdleTimeout(reader, abortController);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const buffer = Buffer.from(value);
      await writeChunk(buffer);
      if (onChunk) onChunk(buffer.length);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {}
    throw error;
  }
}

function pickBestDashRepresentation(adaptationSet) {
  const reps = Array.isArray(adaptationSet?.Representation) ? adaptationSet.Representation : [];
  if (reps.length === 0) return null;

  const scored = reps.map((rep) => {
    const attrs = rep?.$ || {};
    const repId = String(attrs.id || '');
    const idParts = repId.split(',').map((part) => part.trim());
    const codecs = String(attrs.codecs || '');
    const formatName = (idParts[0] || '').toUpperCase();
    const isFlac = /flac/i.test(codecs) || formatName.startsWith('FLAC');
    const isHiResTag = formatName === 'FLAC_HIRES' || formatName === 'HIRES_LOSSLESS';
    const bitDepth = isFlac && Number(idParts[2]) > 0 && Number(idParts[2]) <= 32 ? Number(idParts[2]) : 0;
    const sampleRate = Number(attrs.audioSamplingRate) || Number(idParts[1]) || 0;
    return { rep, repId, isFlac, isHiResTag, bitDepth, sampleRate };
  });

  const flac = scored.filter((item) => item.isFlac);
  const pool = flac.length > 0 ? flac : scored;
  return pool.reduce((best, cur) => {
    const bestDepth = best.bitDepth || (best.isHiResTag ? 24 : 0);
    const curDepth = cur.bitDepth || (cur.isHiResTag ? 24 : 0);
    if (curDepth !== bestDepth) return curDepth > bestDepth ? cur : best;
    if (cur.sampleRate !== best.sampleRate) return cur.sampleRate > best.sampleRate ? cur : best;
    if (cur.isHiResTag !== best.isHiResTag) return cur.isHiResTag ? cur : best;
    return best;
  });
}

async function parseManifestAndExtractSegments(manifestXml) {
  const parsedXml = await parseStringPromise(manifestXml);

  const adaptationSet = parsedXml?.MPD?.Period?.[0]?.AdaptationSet?.[0];
  const chosen = pickBestDashRepresentation(adaptationSet);
  const representation = chosen?.rep;
  if (!representation) {
    throw new Error('Could not find Representation element in XML manifest.');
  }

  const segmentTemplate = representation.SegmentTemplate?.[0] || adaptationSet?.SegmentTemplate?.[0];
  if (!segmentTemplate) {
    throw new Error('Could not find SegmentTemplate element in XML manifest.');
  }

  const repId = chosen?.repId || '';
  const applyTokens = (template, number) => {
    let out = String(template).replace(/\$RepresentationID\$/g, repId);
    if (number !== undefined) {
      out = out.replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, width) =>
        width ? String(number).padStart(Number(width), '0') : String(number),
      );
    }
    return out;
  };

  const initializationUrlPath = segmentTemplate.$?.initialization
    ? applyTokens(segmentTemplate.$.initialization)
    : '';
  const mediaUrlTemplate = segmentTemplate.$?.media;
  const startNumberRaw = segmentTemplate.$?.startNumber;
  const parsedStart = startNumberRaw !== undefined && startNumberRaw !== '' ? parseInt(startNumberRaw, 10) : 1;

  if (!initializationUrlPath || !mediaUrlTemplate || !Number.isFinite(parsedStart)) {
    throw new Error('Manifest SegmentTemplate is missing critical attributes.');
  }

  const segmentTimelineSlices = segmentTemplate.SegmentTimeline?.[0]?.S;
  if (!segmentTimelineSlices || !Array.isArray(segmentTimelineSlices) || segmentTimelineSlices.length === 0) {
    throw new Error('Manifest SegmentTimeline S array is missing or empty.');
  }

  const segmentUrls = [initializationUrlPath];

  let currentSegmentNumber = parsedStart;
  segmentTimelineSlices.forEach((segment) => {
    const repeatCount = segment.$ && segment.$.r ? parseInt(segment.$.r, 10) : 0;
    if (!Number.isFinite(repeatCount) || repeatCount < 0) {
      return;
    }
    for (let i = 0; i <= repeatCount; i++) {
      segmentUrls.push(applyTokens(mediaUrlTemplate, currentSegmentNumber));
      currentSegmentNumber++;
    }
  });

  return { segmentUrls };
}

// Provides the v2 manifest requester.
function resolveManifestRequester(requestManifest) {
  if (typeof requestManifest === 'function') return requestManifest;
  try {
    return require('../tidal/apiClient').requestTrackManifest;
  } catch {
    return null;
  }
}

// Resolves a download through the v2 manifest service.
async function resolveManifestDownload(trackId, requestManifest, trackMeta = {}, signal = null, { maxAttempts } = {}) {
  const unavailable = { status: 'unavailable' };
  if (typeof requestManifest !== 'function') return unavailable;

  let manifest = null;
  try {
    manifest = await requestManifest(trackId, {
      formats: DOWNLOAD_MANIFEST_FORMATS,
      signal,
      ...(maxAttempts ? { maxAttempts } : {}),
    });
  } catch (error) {
    if (signal?.aborted) {
      throw new Error('Download cancelled');
    }
    const status = Number(error?.status ?? 0);
    // A manifest service that refuses the request with a client error.
    if (status === 403 || status === 451) {
      logger.warn(
        `Manifest lookup refused for track ${trackId} (HTTP ${status}), using the legacy stream route: ${error?.message || String(error)}`,
      );
      return unavailable;
    }
    throw error;
  }

  if (!manifest || typeof manifest !== 'object') return unavailable;
  if (String(manifest.trackPresentation || '').trim().toUpperCase() === 'PREVIEW') {
    // Previews are rejected by the legacy route as well, which also knows how to
    // report them, so the answer is treated as "not from this service".
    return unavailable;
  }

  const formats = (Array.isArray(manifest.formats) ? manifest.formats : [])
    .map((format) => String(format || '').trim().toUpperCase())
    .filter(Boolean);
  if (formats.length === 0) return unavailable;
  // The account can only stream AAC/Hi-AAC for this track: no lossless asset
  // exists, and lossy downloads are disabled.
  if (!formats.some(isFlacFormat)) return { status: 'lossy' };

  // The MPD itself comes from the CDN.
  let manifestXml = await fetchDashManifestXml(manifest.uri, signal);
  for (const retryDelayMs of [400, 1200]) {
    if (manifestXml) break;
    if (signal?.aborted) throw new Error('Download cancelled');
    await delayMs(retryDelayMs, signal);
    manifestXml = await fetchDashManifestXml(manifest.uri, signal);
  }
  if (!manifestXml) {
    const error = new Error(
      `Could not fetch the DASH manifest for track ${trackId}: the CDN did not answer. Try again in a minute.`,
    );
    error.code = 'MANIFEST_FETCH_FAILED';
    logger.warn(`Manifest XML for track ${trackId} could not be fetched; the track was not downloaded.`);
    throw error;
  }

  // Encrypted manifests need an encryption key that only the legacy route
  // exposes, so they are downloaded through that route instead.
  if (/<ContentProtection\b/i.test(manifestXml)) return unavailable;

  const quality = parseDashStreamQuality(manifestXml);
  if (!quality || !quality.isFlac) return unavailable;

  let bitDepth = quality.bitDepth;
  let sampleRate = quality.sampleRate;
  if ((!bitDepth || !sampleRate) && quality.initializationUrl) {
    const header = await probeFlacHeaderFromUrl(quality.initializationUrl.replace(/&amp;/g, '&'), null, signal);
    if (header) {
      if (!bitDepth && header.bitDepth) bitDepth = header.bitDepth;
      if (!sampleRate && header.sampleRate) sampleRate = header.sampleRate;
    }
  }

  let segments;
  try {
    segments = await parseManifestAndExtractSegments(manifestXml);
  } catch (error) {
    logger.warn(
      `Manifest for track ${trackId} is unusable, using the legacy stream route: ${error?.message || String(error)}`,
    );
    return unavailable;
  }

  const isHiResStream = Number(bitDepth) > 16 || Number(sampleRate) > 48000;

  return {
    status: 'lossless',
    download: {
      isDash: true,
      segmentUrls: segments.segmentUrls,
      encryptionKey: null,
      audioQuality: isHiResStream ? 'HI_RES_LOSSLESS' : 'LOSSLESS',
      sampleRate: sampleRate || Number(trackMeta.sampleRate) || null,
      bitDepth: bitDepth || Number(trackMeta.bitDepth) || null,
    },
  };
}

// A release folder is named before its first byte is fetched.
const MANIFEST_CACHE_TTL_MS = 2 * 60 * 1000;
const manifestCache = new Map();
// Remembered per session when the legacy v1 playback route downgrades CD releases to AAC.
let legacyDowngradesCd = false;

function clearManifestCache() {
  manifestCache.clear();
  legacyDowngradesCd = false;
}

function takeCachedManifestResult(trackId) {
  const key = String(trackId);
  const entry = manifestCache.get(key);
  if (!entry) return null;
  manifestCache.delete(key);
  if (Date.now() - entry.cachedAt > MANIFEST_CACHE_TTL_MS) return null;
  return entry.result;
}

function cacheManifestResult(trackId, result) {
  if (manifestCache.size > 128) manifestCache.clear();
  manifestCache.set(String(trackId), { cachedAt: Date.now(), result });
}

// Resolves a lossless download through the native v1 playback route with its own rate gate.
async function resolveLegacyDownload(
  trackId,
  getApiContext,
  trackMeta = {},
  signal = null,
  { retries = 2 } = {},
) {
  if (signal?.aborted) {
    throw new Error('Download cancelled');
  }
  if (typeof getApiContext !== 'function') {
    return { status: 'unavailable', error: null };
  }

  let ctx;
  try {
    ctx = await getApiContext(false);
  } catch (error) {
    if (signal?.aborted) throw new Error('Download cancelled');
    return { status: 'unavailable', error };
  }
  if (signal?.aborted) {
    throw new Error('Download cancelled');
  }
  if (!ctx.isUserToken) {
    return {
      status: 'unavailable',
      error: new Error('Please sign in to your TIDAL account to download tracks.'),
    };
  }

  let requestedQuality = 'HI_RES_LOSSLESS';
  const buildParams = (countryCode, quality) =>
    new URLSearchParams({
      audioquality: quality,
      playbackmode: 'STREAM',
      assetpresentation: 'FULL',
      countryCode: countryCode || 'US',
      audiomode: 'STEREO',
    });

  const headers = buildTidalHeaders(ctx.accessToken, { clientId: auth.CLIENT_ID });
  const createFetchSignal = () => (
    signal
      ? AbortSignal.any([AbortSignal.timeout(NETWORK_HEADER_TIMEOUT_MS), signal])
      : AbortSignal.timeout(NETWORK_HEADER_TIMEOUT_MS)
  );

  const fetchPlayback = async (baseUrl, route, quality) => {
    if (!(await waitForPlaybackSlot(signal))) {
      throw new Error('Download cancelled');
    }
    const params = buildParams(ctx.countryCode, quality);
    const targetUrl = `${baseUrl}/tracks/${trackId}/${route}?${params.toString()}`;
    try {
      return await fetch(targetUrl, {
        headers,
        signal: createFetchSignal(),
      });
    } catch {
      if (signal?.aborted) {
        throw new Error('Download cancelled');
      }
      throw new Error('Network error: unable to reach TIDAL stream. Please check your connection.');
    }
  };

  let lastError = null;
  let triedQualityDowngrade = false;
  const maxAttempts = Math.max(1, Number(retries) + 1);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let res = null;
    try {
      res = await fetchPlayback(TIDAL_API_URL, 'playbackinfopostpaywall', requestedQuality);
    } catch (error) {
      if (signal?.aborted) throw new Error('Download cancelled');
      lastError = error;
      continue;
    }

    if (res.status === 401) {
      discardResponseBody(res);
      try {
        ctx = await getApiContext(true);
      } catch (error) {
        if (signal?.aborted) throw new Error('Download cancelled');
        return { status: 'unavailable', error };
      }
      if (signal?.aborted) throw new Error('Download cancelled');
      if (!ctx.isUserToken) {
        return {
          status: 'unavailable',
          error: new Error('Please sign in to your TIDAL account to download tracks.'),
        };
      }
      headers.Authorization = `Bearer ${ctx.accessToken}`;
      try {
        res = await fetchPlayback(TIDAL_API_URL, 'playbackinfopostpaywall', requestedQuality);
      } catch (error) {
        if (signal?.aborted) throw new Error('Download cancelled');
        lastError = error;
        continue;
      }
    }

    // Immediate failover to listen.tidal.com/v1 before cooling down the playback gate.
    if (res.status === 429) {
      const firstRetryAfter = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      discardResponseBody(res);
      try {
        const fallbackRes = await fetchPlayback(TIDAL_FALLBACK_API_URL, 'playbackinfopostpaywall', requestedQuality);
        res = fallbackRes;
      } catch (error) {
        if (signal?.aborted) throw new Error('Download cancelled');
        notePlaybackRateLimit({ retryAfterMs: firstRetryAfter });
        lastError = error;
        continue;
      }
    }

    if (!res.ok && res.status !== 429) {
      const status = res.status;
      discardResponseBody(res);
      if ((status === 400 || status === 404) && !triedQualityDowngrade && requestedQuality === 'HI_RES_LOSSLESS') {
        triedQualityDowngrade = true;
        requestedQuality = 'LOSSLESS';
        try {
          res = await fetchPlayback(TIDAL_API_URL, 'playbackinfopostpaywall', requestedQuality);
        } catch (error) {
          if (signal?.aborted) throw new Error('Download cancelled');
          lastError = error;
          continue;
        }
      } else {
        try {
          res = await fetchPlayback(TIDAL_API_URL, 'playbackinfo', requestedQuality);
        } catch (error) {
          if (signal?.aborted) throw new Error('Download cancelled');
          lastError = error;
          continue;
        }
      }
    }

    if (res.status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after'));
      discardResponseBody(res);
      const cooldownMs = notePlaybackRateLimit({ retryAfterMs });
      const rateErr = new Error('Tidal API rate limit exceeded (429 Rate Limit). Please wait before trying again.');
      rateErr.status = 429;
      lastError = rateErr;
      logger.warn(
        `TIDAL playback info rate-limited (429) for track ${trackId}: cooling down ` +
          `${Math.round(cooldownMs / 1000)}s (attempt ${attempt}/${maxAttempts}).`,
      );
      continue;
    }

    const textResponse = await res.text();
    if (!res.ok || textResponse.trim().startsWith('<')) {
      if (res.status === 403 || res.status === 451) {
        const blockedErr = new Error(`TIDAL stream request blocked (HTTP ${res.status}). Please check your connection.`);
        blockedErr.status = res.status;
        return { status: 'unavailable', error: blockedErr };
      }
      const err = new Error(`Tidal API rejected request (${res.status}): ${textResponse.slice(0, 100)}`);
      err.status = res.status;
      return { status: 'unavailable', error: err };
    }

    notePlaybackSuccess();

    let playbackData;
    try {
      playbackData = JSON.parse(textResponse);
    } catch (error) {
      return { status: 'unavailable', error: new Error(`Invalid playback response JSON: ${error.message}`) };
    }
    if (playbackData.userMessage || !playbackData.manifest) {
      return {
        status: 'unavailable',
        error: new Error(playbackData.userMessage || 'Playback manifest missing from server response.'),
      };
    }

    const assetPresentation = String(
      playbackData.assetPresentation || playbackData.assetpresentation || '',
    )
      .trim()
      .toUpperCase();
    if (assetPresentation === 'PREVIEW') return { status: 'preview' };

    const manifestXml = Buffer.from(playbackData.manifest, 'base64').toString('utf8');
    const isDashManifest = manifestXml.trim().startsWith('<?xml') || manifestXml.includes('<MPD');

    const playbackAudioQuality = String(
      playbackData.audioQuality || playbackData.audioquality || requestedQuality,
    ).trim().toUpperCase();
    const playbackBitDepth = Number(playbackData.bitDepth) || null;
    let playbackSampleRate = Number(playbackData.sampleRate) || null;

    if (!playbackSampleRate && isDashManifest) {
      const sampleRateMatch = manifestXml.match(/audioSamplingRate="(\d+)"/i);
      if (sampleRateMatch) playbackSampleRate = Number(sampleRateMatch[1]);
    }

    const isPlaybackHiRes = isHiResQuality({
      audioQuality: playbackAudioQuality,
      bitDepth: playbackBitDepth,
      sampleRate: playbackSampleRate,
      mediaTags: trackMeta.mediaTags,
    });

    if (isDashManifest) {
      const dashQuality = parseDashStreamQuality(manifestXml);
      if (!dashQuality || !dashQuality.isFlac) return { status: 'lossy' };

      let segmentUrls;
      try {
        ({ segmentUrls } = await parseManifestAndExtractSegments(manifestXml));
      } catch (error) {
        return { status: 'unavailable', error };
      }

      let dashSampleRate = playbackSampleRate || dashQuality.sampleRate || null;
      let dashBitDepth = playbackBitDepth || dashQuality.bitDepth || null;
      if ((!dashBitDepth || !dashSampleRate) && dashQuality.initializationUrl && !playbackData.encryptionKey) {
        const header = await probeFlacHeaderFromUrl(
          dashQuality.initializationUrl.replace(/&amp;/g, '&'),
          null,
          signal,
        );
        if (header) {
          if (!dashBitDepth && header.bitDepth) dashBitDepth = header.bitDepth;
          if (!dashSampleRate && header.sampleRate) dashSampleRate = header.sampleRate;
        }
      }
      if (!dashBitDepth) dashBitDepth = isPlaybackHiRes ? 24 : 16;

      const dashIsHiRes =
        Number(dashBitDepth) > 16 ||
        Number(dashSampleRate) > 48000 ||
        playbackAudioQuality === 'HI_RES_LOSSLESS';

      return {
        status: 'lossless',
        download: {
          isDash: true,
          segmentUrls,
          encryptionKey: playbackData.encryptionKey || null,
          audioQuality: dashIsHiRes ? 'HI_RES_LOSSLESS' : 'LOSSLESS',
          sampleRate: dashSampleRate,
          bitDepth: dashBitDepth,
        },
      };
    }

    let manifest;
    try {
      manifest = JSON.parse(manifestXml);
    } catch (error) {
      return { status: 'unavailable', error: new Error(`Invalid playback manifest JSON: ${error.message}`) };
    }
    if (!manifest.urls || manifest.urls.length === 0) {
      return { status: 'unavailable', error: new Error('No stream URLs found in manifest.') };
    }

    const manifestAudioQuality = String(
      manifest.audioQuality || manifest.audioquality || '',
    ).trim().toUpperCase();
    const effectiveAudioQuality = manifestAudioQuality || playbackAudioQuality;
    let effectiveBitDepth = Number(manifest.bitDepth) || playbackBitDepth;
    let effectiveSampleRate = Number(manifest.sampleRate) || playbackSampleRate;
    const isEffectiveHiRes = isHiResQuality({
      audioQuality: effectiveAudioQuality,
      bitDepth: effectiveBitDepth,
      sampleRate: effectiveSampleRate,
      mediaTags: trackMeta.mediaTags,
    });

    const manifestCodecs = String(manifest.codecs || '').trim();
    const qualityReportsLossless =
      effectiveAudioQuality === 'LOSSLESS' || effectiveAudioQuality === 'HI_RES_LOSSLESS';
    const isLosslessStream = manifestCodecs ? /flac/i.test(manifestCodecs) : qualityReportsLossless;
    if (!isLosslessStream) return { status: 'lossy' };

    const encryptionKey = manifest.keyId || playbackData.encryptionKey || playbackData.keyId || null;
    if ((!effectiveBitDepth || !effectiveSampleRate) && manifest.urls[0]) {
      const header = await probeFlacHeaderFromUrl(manifest.urls[0], encryptionKey, signal);
      if (header) {
        if (!effectiveBitDepth && header.bitDepth) effectiveBitDepth = header.bitDepth;
        if (!effectiveSampleRate && header.sampleRate) effectiveSampleRate = header.sampleRate;
      }
    }

    return {
      status: 'lossless',
      download: {
        isDash: false,
        urls: manifest.urls,
        encryptionKey,
        audioQuality: qualityReportsLossless
          ? effectiveAudioQuality
          : isEffectiveHiRes
            ? 'HI_RES_LOSSLESS'
            : 'LOSSLESS',
        sampleRate: effectiveSampleRate,
        bitDepth: effectiveBitDepth || (isEffectiveHiRes ? 24 : 16),
      },
    };
  }

  return { status: 'unavailable', error: lastError };
}

// Asks the playback/manifest services what stream a track carries, without downloading it.
async function probeTrackQuality(
  trackId,
  requestManifest = null,
  {
    signal = null,
    waitThroughCooldown = false,
    maxAttempts = 1,
    getApiContext = null,
    trackMeta = {},
  } = {},
) {
  const unavailable = {
    status: 'unavailable',
    bitDepth: null,
    sampleRate: null,
    audioQuality: null,
  };
  const key = String(trackId);
  const trackIsHiRes = isHiResQuality(trackMeta);
  const openApiCooling = getApiCooldownUntil() > Date.now();
  const playbackCooling = getPlaybackCooldownUntil() > Date.now();
  const canTryLegacy = typeof getApiContext === 'function';
  const tryLegacyFirst =
    canTryLegacy &&
    (!playbackCooling || waitThroughCooldown) &&
    (trackIsHiRes || !legacyDowngradesCd || openApiCooling);

  const finalize = (result) => {
    if (result?.status === 'lossless' && result.download) {
      cacheManifestResult(key, result);
      return {
        status: 'lossless',
        bitDepth: Number(result.download.bitDepth) || null,
        sampleRate: Number(result.download.sampleRate) || null,
        audioQuality: result.download.audioQuality || null,
      };
    }
    return {
      ...unavailable,
      status: result?.status === 'lossy' ? 'lossy' : 'unavailable',
    };
  };

  let sawLossyFromLegacy = false;
  if (tryLegacyFirst) {
    try {
      const legacy = await resolveLegacyDownload(key, getApiContext, trackMeta, signal, {
        retries: waitThroughCooldown ? 1 : 0,
      });
      if (legacy.status === 'lossless') return finalize(legacy);
      if (legacy.status === 'preview') return unavailable;
      if (legacy.status === 'lossy') {
        sawLossyFromLegacy = true;
        if (!trackIsHiRes) legacyDowngradesCd = true;
      }
    } catch {
      if (signal?.aborted) return unavailable;
    }
  }

  if (waitThroughCooldown || getApiCooldownUntil() <= Date.now()) {
    try {
      const manifestResult = await resolveManifestDownload(
        key,
        resolveManifestRequester(requestManifest),
        trackMeta,
        signal,
        { maxAttempts },
      );
      if (manifestResult?.status === 'lossless' || manifestResult?.status === 'lossy') {
        return finalize(manifestResult);
      }
    } catch {
      if (signal?.aborted) return unavailable;
    }
  }

  if (!tryLegacyFirst && canTryLegacy && (waitThroughCooldown || getPlaybackCooldownUntil() <= Date.now())) {
    try {
      const legacy = await resolveLegacyDownload(key, getApiContext, trackMeta, signal, {
        retries: 0,
      });
      if (legacy.status === 'lossless') return finalize(legacy);
      if (legacy.status === 'lossy') sawLossyFromLegacy = true;
    } catch {
      if (signal?.aborted) return unavailable;
    }
  }

  return sawLossyFromLegacy ? { ...unavailable, status: 'lossy' } : unavailable;
}

async function getTrackDownloadUrl(
  trackId,
  getApiContext,
  trackMeta = {},
  retries = 4,
  requestManifest = null,
  signal = null,
  { skipManifest = false } = {},
) {
  if (signal?.aborted) {
    throw new Error('Download cancelled');
  }

  const cached = !skipManifest ? takeCachedManifestResult(trackId) : null;
  if (cached?.status === 'lossless' && cached.download) {
    return cached.download;
  }

  const trackIsHiRes = isHiResQuality(trackMeta);
  const openApiCooling = getApiCooldownUntil() > Date.now();
  const playbackCooling = getPlaybackCooldownUntil() > Date.now();
  const canTryLegacy = typeof getApiContext === 'function';
  const tryLegacyFirst =
    canTryLegacy &&
    !playbackCooling &&
    (trackIsHiRes || !legacyDowngradesCd || openApiCooling || skipManifest);
  const legacyRetries = Math.max(0, Math.min(2, Number(retries) || 2));

  if (tryLegacyFirst) {
    const legacyResult = await resolveLegacyDownload(trackId, getApiContext, trackMeta, signal, {
      retries: legacyRetries,
    });
    if (signal?.aborted) {
      throw new Error('Download cancelled');
    }
    if (legacyResult.status === 'lossless') return legacyResult.download;
    if (legacyResult.status === 'preview') throw previewOnlyError(trackId);
    if (legacyResult.status === 'lossy') {
      if (!trackIsHiRes) legacyDowngradesCd = true;
      if (skipManifest) throw lossyStreamError(trackId, 'legacy playback manifest');
    }

    if (!skipManifest) {
      let manifestResult = null;
      try {
        manifestResult = await resolveManifestDownload(
          trackId,
          resolveManifestRequester(requestManifest),
          trackMeta,
          signal,
        );
      } catch (error) {
        if (signal?.aborted) throw new Error('Download cancelled');
        throw error;
      }
      if (signal?.aborted) throw new Error('Download cancelled');
      if (manifestResult.status === 'lossless') return manifestResult.download;
      if (manifestResult.status === 'lossy') throw lossyStreamError(trackId, 'manifest service formats');
    }

    if (legacyResult.status === 'lossy') {
      throw lossyStreamError(trackId, 'legacy playback manifest');
    }
    throw legacyResult.error || new Error('Playback manifest missing from server response.');
  }

  let manifestError = null;
  if (!skipManifest) {
    try {
      const manifestResult = await resolveManifestDownload(
        trackId,
        resolveManifestRequester(requestManifest),
        trackMeta,
        signal,
      );
      if (signal?.aborted) throw new Error('Download cancelled');
      if (manifestResult.status === 'lossless') return manifestResult.download;
      if (manifestResult.status === 'lossy') throw lossyStreamError(trackId, 'manifest service formats');
    } catch (error) {
      if (signal?.aborted) throw new Error('Download cancelled');
      if (error?.code === 'LOSSY_STREAM_DISABLED') throw error;
      manifestError = error;
    }
  }

  if (canTryLegacy) {
    const legacyResult = await resolveLegacyDownload(trackId, getApiContext, trackMeta, signal, {
      retries: manifestError ? 1 : legacyRetries,
    });
    if (signal?.aborted) throw new Error('Download cancelled');
    if (legacyResult.status === 'lossless') return legacyResult.download;
    if (legacyResult.status === 'preview') throw previewOnlyError(trackId);
    if (legacyResult.status === 'lossy') {
      if (manifestError) throw manifestError;
      throw lossyStreamError(trackId, 'legacy playback manifest');
    }
    throw manifestError || legacyResult.error || new Error('Playback manifest missing from server response.');
  }

  throw manifestError || new Error('Playback manifest missing from server response.');
}

// Downloads the DASH segments of one track through an adaptive worker pool and writes them to the file in segment order.
async function downloadDashSegments(segmentUrls, writeChunk, onProgress, abortController) {
  const totalSegments = Array.isArray(segmentUrls) ? segmentUrls.length : 0;
  if (totalSegments === 0) return;

  const startNow = Date.now();
  if (
    dashSegmentPool.lastActivityAt > 0 &&
    startNow - dashSegmentPool.lastActivityAt >= DASH_SEGMENT_IDLE_RESET_MS &&
    startNow >= dashSegmentPool.cooldownUntil
  ) {
    dashSegmentPool.limit = Math.max(dashSegmentPool.limit, DASH_SEGMENT_CONCURRENCY_START);
    dashSegmentPool.throttleStrikes = 0;
    dashSegmentPool.growthStrikes = 0;
    dashSegmentPool.successStreak = 0;
  }

  const estTotal = totalSegments * 512 * 1024;
  const maxConcurrency = Math.max(1, Math.min(DASH_SEGMENT_CONCURRENCY_MAX, totalSegments));
  const windowSize = maxConcurrency;

  const segmentAbort = new AbortController();
  const segmentSignal = AbortSignal.any([abortController.signal, segmentAbort.signal]);

  // Segments already in memory waiting for their turn to be written, keyed by
  // index, plus the progress of the ones still downloading.
  const ready = new Map();
  const inFlight = new Map();
  const windowWaiters = [];
  let nextFetchIndex = 0;
  let nextWriteIndex = 0;
  let completedSegments = 0;
  let downloadedBytes = 0;
  let lastPercent = 0;
  let writeError = null;
  let segmentError = null;
  let writeChain = Promise.resolve();

  const reportProgress = () => {
    if (typeof onProgress !== 'function') return;
    let done = completedSegments;
    for (const fraction of inFlight.values()) {
      done += Math.min(1, Math.max(0, Number(fraction) || 0));
    }
    // A retried segment drops its partial fraction, so the reported bar is
    // clamped to what was already shown and never slides backwards.
    const percent = Math.min(
      92,
      Math.round((Math.min(totalSegments, done) / totalSegments) * 92),
    );
    lastPercent = Math.max(lastPercent, percent);
    onProgress(downloadedBytes, estTotal, lastPercent);
  };

  const releaseWindowWaiters = () => {
    for (const wake of windowWaiters.splice(0)) wake();
  };

  // Pool slots are process-wide: every other track downloads under the same budget.
  const releaseSlotWaiters = (wakeAll = false) => releaseSegmentSlotWaiters(wakeAll);

  // Writes every segment that is ready and comes next in line. Chained so two
  // workers finishing together never write out of order.
  const flushReadySegments = () => {
    writeChain = writeChain
      .then(async () => {
        while (!writeError && ready.has(nextWriteIndex)) {
          const buffer = ready.get(nextWriteIndex);
          ready.delete(nextWriteIndex);
          await writeChunk(buffer);
          inFlight.delete(nextWriteIndex);
          completedSegments += 1;
          nextWriteIndex += 1;
          releaseWindowWaiters();
          reportProgress();
        }
      })
      .catch((error) => {
        writeError = writeError || error;
        segmentAbort.abort();
        releaseWindowWaiters();
        releaseSlotWaiters(true);
      });
    return writeChain;
  };

  // A worker parked on the window or waiting for a pool slot has to notice that the download.
  const checkStop = () => {
    if (abortController.signal.aborted) {
      throw new Error('Download cancelled');
    }
    if (writeError) throw writeError;
    if (segmentError) throw segmentError;
  };

  const waitForWindow = () =>
    new Promise((resolve) => {
      windowWaiters.push(resolve);
    });

  // Acquire both cooldown clearance and a process-wide concurrency slot before returning.
  const acquireSlot = async () => {
    for (;;) {
      checkStop();
      const remaining = dashSegmentPool.cooldownUntil - Date.now();
      if (remaining > 0) {
        await delayMs(remaining, segmentSignal);
        continue;
      }
      if (dashSegmentPool.active >= dashSegmentPool.limit) {
        await new Promise((resolve) => {
          dashSegmentPool.slotWaiters.push(resolve);
        });
        continue;
      }
      dashSegmentPool.active += 1;
      dashSegmentPool.lastActivityAt = Date.now();
      return;
    }
  };

  // Records a throttle answer (429/503): narrows the pool and starts a shared cooldown.
  const recordThrottle = (retryAfterMs) => {
    const now = Date.now();
    segmentThrottleEvents += 1;
    const retryAfter = Number(retryAfterMs) > 0 ? Number(retryAfterMs) : 0;

    if (now < dashSegmentPool.cooldownUntil) {
      if (retryAfter > 0) {
        dashSegmentPool.cooldownUntil = Math.min(
          now + DASH_SEGMENT_RATE_LIMIT_MAX_DELAY_MS,
          Math.max(dashSegmentPool.cooldownUntil, now + retryAfter),
        );
      }
      return;
    }

    dashSegmentPool.throttleStrikes += 1;
    dashSegmentPool.successStreak = 0;
    dashSegmentPool.growthStrikes = Math.min(
      DASH_SEGMENT_GROWTH_STRIKE_STEPS,
      dashSegmentPool.growthStrikes + 1,
    );
    const backoff =
      DASH_SEGMENT_RATE_LIMIT_BASE_DELAY_MS * Math.pow(2, dashSegmentPool.throttleStrikes - 1);
    const waitMs = Math.min(
      DASH_SEGMENT_RATE_LIMIT_MAX_DELAY_MS,
      Math.max(backoff, retryAfter),
    );
    dashSegmentPool.cooldownUntil = now + waitMs;
    dashSegmentPool.limit = Math.max(
      DASH_SEGMENT_CONCURRENCY_MIN,
      Math.floor(dashSegmentPool.limit / 2),
    );
    releaseSlotWaiters(true);
    logger.warn(
      `CDN rate-limited the DASH download: cooling down ${Math.round(waitMs / 1000)}s at ` +
        `${dashSegmentPool.limit} parallel segment requests.`,
    );
  };

  // A clean segment after the cooldown has expired proves the CDN has forgiven us.
  const recordSegmentSuccess = () => {
    const now = Date.now();
    dashSegmentPool.lastActivityAt = now;
    if (now < dashSegmentPool.cooldownUntil) return;
    dashSegmentPool.throttleStrikes = 0;
    dashSegmentPool.successStreak += 1;
    // A pool that was pushed back re-learns its ceiling more slowly than it loses it.
    const growthInterval =
      DASH_SEGMENT_GROWTH_INTERVAL * Math.pow(2, dashSegmentPool.growthStrikes);
    if (
      dashSegmentPool.successStreak % growthInterval === 0 &&
      dashSegmentPool.limit < DASH_SEGMENT_CONCURRENCY_MAX
    ) {
      dashSegmentPool.limit = Math.min(DASH_SEGMENT_CONCURRENCY_MAX, dashSegmentPool.limit + 1);
      releaseSlotWaiters();
    }
    // A long clean run forgives the earlier strikes step by step.
    if (
      dashSegmentPool.successStreak > 0 &&
      dashSegmentPool.successStreak % DASH_SEGMENT_FORGIVE_INTERVAL === 0 &&
      dashSegmentPool.growthStrikes > 0
    ) {
      dashSegmentPool.growthStrikes -= 1;
    }
  };

  const fetchSegmentOnce = async (index) => {
    const attemptAbort = new AbortController();
    const onSegmentAbort = () => attemptAbort.abort();
    if (segmentSignal.aborted) {
      attemptAbort.abort();
    } else {
      segmentSignal.addEventListener('abort', onSegmentAbort, { once: true });
    }

    let cleanup = null;
    try {
      const result = await fetchWithHeaderTimeout(segmentUrls[index], {
        signal: attemptAbort.signal,
      });
      const res = result.response;
      cleanup = result.cleanup;

      if (res.status === 429 || res.status === 503) {
        const error = new Error(`Failed to download segment ${index + 1} (${res.status})`);
        error.throttled = true;
        error.status = res.status;
        error.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
        discardResponseBody(res);
        throw error;
      }

      if (res.status === 502 || res.status === 504) {
        const error = new Error(`Failed to download segment ${index + 1} (${res.status})`);
        error.retriable = true;
        error.status = res.status;
        discardResponseBody(res);
        throw error;
      }

      if (!res.ok) {
        discardResponseBody(res);
        throw new Error(`Failed to download segment ${index + 1} (${res.status})`);
      }

      const segmentLength = Number(res.headers.get('content-length') || 0);
      let segmentBytes = 0;
      const chunks = [];

      try {
        await streamResponseToWriter(
          res,
          async (chunk) => {
            chunks.push(chunk);
            segmentBytes += chunk.length;
            downloadedBytes += chunk.length;
            inFlight.set(index, segmentLength > 0 ? segmentBytes / segmentLength : 0);
            reportProgress();
          },
          null,
          attemptAbort,
        );
      } catch (error) {
        if (segmentBytes > 0) {
          downloadedBytes = Math.max(0, downloadedBytes - segmentBytes);
        }
        inFlight.delete(index);
        reportProgress();
        throw error;
      }

      inFlight.set(index, 1);
      return Buffer.concat(chunks);
    } finally {
      cleanup?.();
      segmentSignal.removeEventListener('abort', onSegmentAbort);
    }
  };

  // Fetches one segment: throttle answers wait out the shared cooldown, and transport failures.
  const fetchSegment = async (index) => {
    let attempt = 0;
    for (;;) {
      checkStop();
      await acquireSlot();
      let buffer = null;
      let failure = null;
      try {
        buffer = await fetchSegmentOnce(index);
      } catch (error) {
        failure = error;
      } finally {
        dashSegmentPool.active = Math.max(0, dashSegmentPool.active - 1);
        releaseSlotWaiters();
      }

      if (!failure) {
        recordSegmentSuccess();
        return buffer;
      }

      if (abortController.signal.aborted) {
        throw new Error('Download cancelled');
      }
      if (writeError) throw writeError;
      if (segmentError) throw segmentError;

      const throttled = Boolean(failure.throttled);
      if (!throttled && !failure.retriable && !isRetriableSegmentError(failure)) {
        throw failure;
      }

      attempt += 1;
      if (attempt > DASH_SEGMENT_MAX_RETRIES) {
        if (throttled) {
          const rateErr = new Error(`Failed to download segment ${index + 1} (${failure.status})`);
          rateErr.status = failure.status;
          throw rateErr;
        }
        throw failure;
      }

      if (throttled) {
        recordThrottle(failure.retryAfterMs);
        // The cooldown is awaited at the top of the next attempt.
      } else {
        const waitMs = Math.min(
          DASH_SEGMENT_NETWORK_RETRY_MAX_DELAY_MS,
          DASH_SEGMENT_NETWORK_RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1),
        );
        logger.warn(
          `DASH segment ${index + 1} failed (${failure.message}), retrying in ${waitMs} ms.`,
        );
        await delayMs(waitMs, segmentSignal);
      }
    }
  };

  const worker = async () => {
    try {
      for (;;) {
        checkStop();
        if (nextFetchIndex >= totalSegments) return;

        // Park until the writer catches up: the window is what bounds memory.
        while (nextFetchIndex - nextWriteIndex >= windowSize) {
          await waitForWindow();
          checkStop();
          if (nextFetchIndex >= totalSegments) return;
        }

        const index = nextFetchIndex;
        nextFetchIndex += 1;

        const buffer = await fetchSegment(index);
        ready.set(index, buffer);
        reportProgress();
        await flushReadySegments();
        checkStop();
      }
    } catch (error) {
      segmentError = segmentError || error;
      segmentAbort.abort();
      releaseWindowWaiters();
      releaseSlotWaiters(true);
      throw error;
    }
  };

  // A cancel has to wake the workers parked on the window and on the pool,
  // otherwise they would wait for a write that is never going to happen.
  const onAbort = () => {
    segmentAbort.abort();
    releaseWindowWaiters();
    releaseSlotWaiters(true);
  };
  abortController.signal.addEventListener('abort', onAbort, { once: true });

  try {
    const results = await Promise.allSettled(
      Array.from({ length: maxConcurrency }, () => worker()),
    );
    await flushReadySegments();
    if (writeError) throw writeError;
    if (segmentError) throw segmentError;
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    if (nextWriteIndex !== totalSegments) {
      throw new Error('Download incomplete: not all segments were written');
    }
  } finally {
    abortController.signal.removeEventListener('abort', onAbort);
  }
}

const activeDownloads = new Map();

function cancelTrackDownload(trackId) {
  const item = activeDownloads.get(String(trackId));
  if (item) {
    if (item.abortController) {
      try {
        item.abortController.abort();
      } catch {}
    }
    if (item.ffmpegCommand) {
      try {
        item.ffmpegCommand.kill('SIGKILL');
      } catch {}
    }
    if (item.writer && !item.writer.destroyed) {
      const tempPath = item.tempFilePath;
      item.writer.once('close', () => unlinkQuietly(tempPath));
      try {
        item.writer.destroy();
      } catch {}
    } else {
      unlinkQuietly(item.tempFilePath);
    }
    activeDownloads.delete(String(trackId));
    return true;
  }
  return false;
}

function cancelAllDownloads() {
  const trackIds = [...activeDownloads.keys()];
  for (const trackId of trackIds) {
    cancelTrackDownload(trackId);
  }
  return trackIds.length;
}

// Downloads a track to file, decrypts AES if needed, and normalizes FLAC with tags.
async function downloadTrackToFile(
  trackId,
  outputPath,
  getApiContext,
  onProgress,
  trackMeta = {},
  requestManifest = null,
) {
  const abortController = new AbortController();
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const trackKey = String(trackId);
  const tempFilePath = `${outputPath}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  let writer = null;
  let writerFinished = null;
  let outputReady = false;

  const downloadEntry = {
    abortController,
    writer: null,
    ffmpegCommand: null,
    tempFilePath,
  };
  activeDownloads.set(trackKey, downloadEntry);

  try {
    const trackInfo = await getTrackDownloadUrl(
      trackId,
      getApiContext,
      trackMeta,
      4,
      requestManifest,
      abortController.signal,
    );

    if (abortController.signal.aborted) {
      throw new Error('Download cancelled');
    }

    writer = fs.createWriteStream(tempFilePath);
    writerFinished = new Promise((resolve, reject) => {
      let settled = false;
      const onFinish = () => {
        if (settled) return;
        settled = true;
        cleanupWriter();
        resolve();
      };
      const onError = (error) => {
        if (settled) return;
        settled = true;
        cleanupWriter();
        reject(error);
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanupWriter();
        if (abortController.signal.aborted || writer.destroyed) {
          reject(new Error('Download cancelled'));
        } else {
          resolve();
        }
      };
      const cleanupWriter = () => {
        writer.removeListener('finish', onFinish);
        writer.removeListener('error', onError);
        writer.removeListener('close', onClose);
      };
      writer.once('finish', onFinish);
      writer.once('error', onError);
      writer.once('close', onClose);
    });
    writerFinished.catch(() => {});
    const writeChunk = (chunk) => {
      if (abortController.signal.aborted || writer.destroyed) {
        return Promise.reject(new Error('Download cancelled'));
      }
      return new Promise((resolve, reject) => {
        writer.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    };

    if (activeDownloads.get(trackKey) === downloadEntry) {
      downloadEntry.writer = writer;
    }

    if (trackInfo.isDash) {
      await downloadDashSegments(
        trackInfo.segmentUrls,
        writeChunk,
        onProgress,
        abortController,
      );
    } else {
      let lastBtsError = null;
      let downloadedOk = false;
      for (const candidateUrl of trackInfo.urls) {
        if (abortController.signal.aborted) {
          throw new Error('Download cancelled');
        }
        let downloaded = 0;
        let cleanup = null;
        const attemptAbort = new AbortController();
        const forwardAbort = () => attemptAbort.abort(abortController.signal.reason);
        abortController.signal.addEventListener('abort', forwardAbort, { once: true });
        try {
          const result = await fetchWithHeaderTimeout(candidateUrl, {
            signal: attemptAbort.signal,
          });
          const response = result.response;
          cleanup = result.cleanup;
          if (!response.ok) {
            discardResponseBody(response);
            const cdnErr = new Error(`CDN error during download (${response.status})`);
            cdnErr.status = response.status;
            throw cdnErr;
          }

          const totalLength = Number(response.headers.get('content-length') || 0);
          await streamResponseToWriter(
            response,
            writeChunk,
            (chunkLength) => {
              downloaded += chunkLength;
              if (onProgress && totalLength > 0) {
                onProgress(downloaded, totalLength, Math.round((downloaded / totalLength) * 92));
              }
            },
            attemptAbort,
          );
          downloadedOk = true;
          break;
        } catch (err) {
          if (abortController.signal.aborted) {
            throw new Error('Download cancelled');
          }
          lastBtsError = err;
          if (downloaded > 0) {
            throw err;
          }
        } finally {
          abortController.signal.removeEventListener('abort', forwardAbort);
          cleanup?.();
        }
      }
      if (!downloadedOk) {
        throw lastBtsError || new Error('CDN error during download');
      }
    }

    if (abortController.signal.aborted || writer.destroyed) {
      throw new Error('Download cancelled');
    }

    writer.end();
    await writerFinished;

    if (abortController.signal.aborted) {
      throw new Error('Download cancelled');
    }

    if (onProgress) onProgress(0, 0, 95);

    if (trackInfo.encryptionKey) {
      await decryptAudioFile(tempFilePath, trackInfo.encryptionKey);
    }

    if (abortController.signal.aborted) {
      throw new Error('Download cancelled');
    }

    if (onProgress) onProgress(0, 0, 99);

    const verifiedStreamInfo = verifyDownloadedFlacHeader(tempFilePath, trackId);

    const effectiveBitDepth = trackInfo.bitDepth || verifiedStreamInfo.bitDepth || trackMeta.bitDepth || null;
    const effectiveSampleRate = trackInfo.sampleRate || verifiedStreamInfo.sampleRate || trackMeta.sampleRate || null;
    const tags = buildTrackTags({
      ...trackMeta,
      bitDepth: effectiveBitDepth,
      sampleRate: effectiveSampleRate,
    });

    const normalized = await normalizeToFlac(tempFilePath, tempFilePath, tags, {
      signal: abortController.signal,
      onCommand: (cmd) => {
        if (activeDownloads.get(trackKey) === downloadEntry) {
          downloadEntry.ffmpegCommand = cmd;
        }
      },
    });
    if (abortController.signal.aborted) {
      throw new Error('Download cancelled');
    }
    if (!normalized) {
      throw new Error('Failed to convert the downloaded audio to FLAC');
    }

    const actualStreamInfo = readFlacFileStreamInfo(tempFilePath);
    const finalBitDepth = actualStreamInfo?.bitDepth || Number(effectiveBitDepth) || null;
    const finalSampleRate = actualStreamInfo?.sampleRate || Number(effectiveSampleRate) || null;

    if (trackMeta.saveCoverPath && trackMeta.saveCoverUrl) {
      if (abortController.signal.aborted) {
        throw new Error('Download cancelled');
      }
      try {
        if (!fs.existsSync(trackMeta.saveCoverPath)) {
          const saveDir = path.dirname(trackMeta.saveCoverPath);
          if (!fs.existsSync(saveDir)) {
            fs.mkdirSync(saveDir, { recursive: true });
          }
          const saveBuf = await fetchCoverImageBuffer(
            trackMeta.saveCoverUrl,
            null,
            { maxDimension: trackMeta.saveCoverMaxDimension, signal: abortController.signal },
          );
          if (abortController.signal.aborted) {
            throw new Error('Download cancelled');
          }
          if (saveBuf) {
            fs.writeFileSync(trackMeta.saveCoverPath, saveBuf);
          } else {
            logger.warn('Cover file could not be downloaded (non-fatal)', {
              url: trackMeta.saveCoverUrl,
              path: trackMeta.saveCoverPath,
            });
          }
        }
      } catch (error) {
        if (abortController.signal.aborted || error?.message === 'Download cancelled') {
          throw new Error('Download cancelled');
        }
        logger.warn(`Could not save cover file (non-fatal): ${error?.message || String(error)}`, {
          url: trackMeta.saveCoverUrl,
          path: trackMeta.saveCoverPath,
        });
      }
    }

    if (trackMeta.embedCoverUrl) {
      if (abortController.signal.aborted) {
        throw new Error('Download cancelled');
      }
      try {
        const embedBuf = await fetchCoverImageBuffer(
          trackMeta.embedCoverUrl,
          null,
          { maxDimension: trackMeta.embedCoverMaxDimension, signal: abortController.signal },
        );
        if (abortController.signal.aborted) {
          throw new Error('Download cancelled');
        }
        if (embedBuf) {
          if (!embedFlacCoverArt(tempFilePath, embedBuf)) {
            logger.warn('Cover image was downloaded but could not be embedded into FLAC', {
              url: trackMeta.embedCoverUrl,
              path: outputPath,
            });
          }
        } else {
          logger.warn('Cover image unavailable for embedding (non-fatal)', {
            url: trackMeta.embedCoverUrl,
            path: outputPath,
          });
        }
      } catch (error) {
        if (abortController.signal.aborted || error?.message === 'Download cancelled') {
          throw new Error('Download cancelled');
        }
        logger.warn(`Could not embed cover art (non-fatal): ${error?.message || String(error)}`, {
          url: trackMeta.embedCoverUrl,
          path: outputPath,
        });
      }
    }

    if (abortController.signal.aborted) {
      throw new Error('Download cancelled');
    }

    renameWithRetry(tempFilePath, outputPath);
    outputReady = true;

    const audioQuality =
      (Number(finalBitDepth) > 16 || Number(finalSampleRate) > 48000)
        ? 'HI_RES_LOSSLESS'
        : (Number(finalBitDepth) > 0 && Number(finalSampleRate) > 0)
          ? 'LOSSLESS'
          : trackInfo.audioQuality || 'LOSSLESS';

    return {
      filePath: outputPath,
      bitDepth: finalBitDepth,
      sampleRate: finalSampleRate,
      audioQuality,
    };
  } catch (err) {
    await destroyWriterAndWait(writer);
    unlinkQuietly(tempFilePath);
    if (outputReady && (!activeDownloads.has(trackKey) || activeDownloads.get(trackKey) === downloadEntry)) {
      unlinkQuietly(outputPath);
    }
    throw err;
  } finally {
    if (activeDownloads.get(trackKey) === downloadEntry) {
      activeDownloads.delete(trackKey);
    }
  }
}

module.exports = {
  parseDashStreamQuality,
  downloadTrackToFile,
  cancelTrackDownload,
  cancelAllDownloads,
  resetDashSegmentLimiter,
  clearManifestCache,
  probeTrackQuality,
  getSegmentThrottleCount,
};
