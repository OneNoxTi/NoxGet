'use strict';

const fsPromises = require('node:fs/promises');
const path = require('node:path');
const { app, dialog } = require('electron');
const api = require('../api');
const downloader = require('../downloads/downloader');
const metadata = require('../downloads/metadata');
const { finalizeDownloadFolder, renameDownloadedFile } = require('../downloads/finalize');
const { findDownloadedRelease } = require('../downloads/downloadedCheck');
const {
  QUALITY_SLOT_MARKER,
  DownloadQueue,
  normalizeDownloadJob,
  executeTrackDownload,
} = require('../downloads/queue');

let downloadQueue = null;

function shutdownDownloadQueue() {
  downloadQueue?.shutdown();
}

function resetDownloadQueueForLogout() {
  downloadQueue?.clearForLogout();
}

function registerDownloadHandlers({
  handle,
  getMainWindow,
  sendToMain,
  assertSafeFile,
  assertSafeDirectory,
  requireNumericId,
  toSafeFileName,
}) {
  const executeDownloadPayload = (payload, onProgress) =>
    executeTrackDownload(payload, {
      api,
      downloader,
      metadata,
      requireNumericId,
      assertSafeFile,
      onProgress,
    });

  const applyQualityLabelToItem = (item, qualityLabel) => {
    if (!item || !qualityLabel) return;
    if (item.targetFilePathTemplate) {
      const nextPath = assertSafeFile(
        item.targetFilePathTemplate.replaceAll(QUALITY_SLOT_MARKER, qualityLabel),
        ['.flac'],
        'Download path',
      );
      item.targetFilePath = nextPath;
      item.payload.targetFilePath = nextPath;
    }
    if (item.saveCoverPathTemplate) {
      item.payload.saveCoverPath = assertSafeFile(
        item.saveCoverPathTemplate.replaceAll(QUALITY_SLOT_MARKER, qualityLabel),
        ['.jpg', '.jpeg', '.png'],
        'Cover path',
      );
    }
  };

  downloadQueue = new DownloadQueue({
    executeItem: executeDownloadPayload,
    applyResolvedQuality: (existingJob, item) => {
      if (existingJob?.resolvedQualityLabel) {
        applyQualityLabelToItem(item, existingJob.resolvedQualityLabel);
      }
    },
    beforeJob: async (job, { signal } = {}) => {
      if (!job?.needsQualityProbe || !Array.isArray(job.items) || job.items.length === 0 || job.cancel) {
        return true;
      }
      const probe = await downloader.probeTrackQuality(
        job.items[0].trackId,
        api.requestTrackManifest,
        {
          signal,
          waitThroughCooldown: true,
          maxAttempts: 3,
          getApiContext: api.getApiContext,
          trackMeta: job.items[0].payload || {},
        },
      );
      if (job.cancel || signal?.aborted) {
        return false;
      }
      if (probe?.status === 'lossless' && Number(probe.bitDepth) > 0 && Number(probe.sampleRate) > 0) {
        const qualityLabel = `${Math.round(probe.bitDepth)}-${Math.floor(probe.sampleRate / 1000)}`;
        let albumDir = '';
        if (job.albumDirTemplate) {
          albumDir = assertSafeDirectory(
            job.albumDirTemplate.replaceAll(QUALITY_SLOT_MARKER, qualityLabel),
            'Download folder',
          );
        }
        job.resolvedQualityLabel = qualityLabel;
        job.resolvedAlbumDir = albumDir;
        for (const item of job.items) {
          applyQualityLabelToItem(item, qualityLabel);
        }
        downloadQueue.notifyJobPathsUpdated(job, { qualityLabel, albumDir });
      }
      return true;
    },
    cancelItem: (trackId) => {
      downloader.cancelTrackDownload(trackId);
    },
    // Throttled CDN answers widen the pause between tracks even when a segment
    // recovered on retry and the track itself succeeded.
    getThrottleCount: () => downloader.getSegmentThrottleCount(),
    onEvent: (event) => sendToMain('tidal:download-job-event', event),
    onProgress: (progress) => sendToMain('tidal:download-progress', progress),
  });

  handle('tidal:choose-folder', async (_event, options = {}) => {
    const opts = options && typeof options === 'object' ? options : {};
    const requestedPath = typeof opts.defaultPath === 'string' && opts.defaultPath ? opts.defaultPath : null;
    let defaultPath = requestedPath;
    if (opts.defaultName) {
      const base = requestedPath || app.getPath('music');
      const safeName = toSafeFileName(opts.defaultName, '');
      defaultPath = safeName ? path.join(base, safeName) : base;
    }
    if (!defaultPath) {
      defaultPath = app.getPath('music');
    }

    const { canceled, filePaths } = await dialog.showOpenDialog(getMainWindow(), {
      title: opts.title || 'Select Destination Folder',
      defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    });

    if (canceled || !filePaths || filePaths.length === 0) {
      return null;
    }
    return assertSafeDirectory(filePaths[0], 'Download folder');
  });

  handle('tidal:save-cover-image', async (_event, payload = {}) => {
    const input = payload && typeof payload === 'object' ? payload : {};
    const {
      coverUrl,
      fallbackCoverUrl,
      targetDirectory,
      fileName = 'Cover.jpg',
      maxDimension = 0,
    } = input;

    if (!coverUrl && !fallbackCoverUrl) {
      throw new Error('Cover URL is missing');
    }

    let saveDir = targetDirectory;
    if (!saveDir) {
      const { canceled, filePaths } = await dialog.showOpenDialog(getMainWindow(), {
        title: 'Select Destination Folder for Cover Art',
        defaultPath: app.getPath('music'),
        properties: ['openDirectory', 'createDirectory'],
      });
      if (canceled || !filePaths || filePaths.length === 0) {
        return { success: false, canceled: true };
      }
      saveDir = filePaths[0];
    }

    saveDir = assertSafeDirectory(saveDir, 'Cover folder');
    await fsPromises.mkdir(saveDir, { recursive: true });

    const buf = await metadata.fetchCoverImageBuffer(coverUrl, fallbackCoverUrl, { maxDimension });
    if (!buf || buf.length === 0) {
      throw new Error('Failed to download cover image from TIDAL');
    }

    const safeName = toSafeFileName(fileName, 'Cover.jpg');
    const targetFilePath = assertSafeFile(
      path.join(saveDir, safeName),
      ['.jpg', '.jpeg', '.png'],
      'Cover path',
    );
    await fsPromises.writeFile(targetFilePath, buf);

    return {
      success: true,
      filePath: targetFilePath,
      fileName: safeName,
    };
  });

  // Main-owned queue. Jobs arrive fully prepared, but every path is re-checked.
  handle('tidal:enqueue-download', async (_event, rawJob) => {
    const job = normalizeDownloadJob(rawJob, {
      requireNumericId,
      assertSafeFile,
      assertSafeDirectory,
      metadata,
    });
    return downloadQueue.enqueue(job);
  });

  // A release that is already on disk must not be downloaded again.
  handle('tidal:find-downloaded-release', async (_event, payload) => {
    return findDownloadedRelease(payload, { assertSafeDirectory, assertSafeFile });
  });

  // Names the folder of a finished release.
  handle('tidal:finalize-download-folder', async (_event, payload) => {
    return finalizeDownloadFolder(payload, { assertSafeDirectory });
  });

  // One track whose own stream differs from the pair its file was named with takes
  // the pair it reported right after it landed: the file moves inside its folder.
  handle('tidal:rename-downloaded-file', async (_event, payload) => {
    return renameDownloadedFile(payload, { assertSafeFile });
  });

  // What stream a track carries, asked before the release folder is named.
  handle('tidal:probe-track-quality', async (_event, trackId) => {
    const id = requireNumericId(trackId, 'trackId');
    return downloader.probeTrackQuality(id, api.requestTrackManifest, {
      getApiContext: api.getApiContext,
    });
  });

  handle('tidal:cancel-download-job', async (_event, id) => {
    if (id === null || id === undefined || typeof id === 'object') {
      throw new Error('Invalid download id');
    }
    const key = String(id).slice(0, 128);
    return downloadQueue.cancel(key);
  });

  handle('tidal:get-download-queue', async () => downloadQueue.getState());
}

module.exports = { registerDownloadHandlers, shutdownDownloadQueue, resetDownloadQueueForLogout };
