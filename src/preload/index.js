'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribeChannel(channel, callback) {
  if (typeof callback !== 'function') {
    return () => {};
  }
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('tidal', {
  platform: process.platform,
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  getCached: () => ipcRenderer.invoke('tidal:get-cached'),
  getStatus: () => ipcRenderer.invoke('tidal:get-status'),
  checkConnection: () => ipcRenderer.invoke('tidal:check-connection'),
  login: () => ipcRenderer.invoke('tidal:login'),
  logout: () => ipcRenderer.invoke('tidal:logout'),
  getAlbum: (query) => ipcRenderer.invoke('tidal:get-album', query),
  getArtist: (query) => ipcRenderer.invoke('tidal:get-artist', query),
  search: (query) => ipcRenderer.invoke('tidal:search', query),
  openExternal: (url) => ipcRenderer.invoke('tidal:open-external', url),
  chooseFolder: (options) => ipcRenderer.invoke('tidal:choose-folder', options),
  saveCoverImage: (payload) => ipcRenderer.invoke('tidal:save-cover-image', payload),
  enqueueDownload: (job) => ipcRenderer.invoke('tidal:enqueue-download', job),
  cancelDownloadJob: (id) => ipcRenderer.invoke('tidal:cancel-download-job', id),
  findDownloadedRelease: (payload) =>
    ipcRenderer.invoke('tidal:find-downloaded-release', payload),
  getDownloadedQuality: () => ipcRenderer.invoke('tidal:get-downloaded-quality'),
  rememberDownloadedQuality: (record) =>
    ipcRenderer.invoke('tidal:remember-downloaded-quality', record),
  finalizeDownloadFolder: (payload) =>
    ipcRenderer.invoke('tidal:finalize-download-folder', payload),
  renameDownloadedFile: (payload) =>
    ipcRenderer.invoke('tidal:rename-downloaded-file', payload),
  probeTrackQuality: (trackId) => ipcRenderer.invoke('tidal:probe-track-quality', trackId),
  getDownloadQueue: () => ipcRenderer.invoke('tidal:get-download-queue'),
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  isWindowMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  onWindowStateChanged: (callback) => subscribeChannel('window:state-changed', callback),
  onDownloadProgress: (callback) => subscribeChannel('tidal:download-progress', callback),
  onDownloadJobEvent: (callback) => subscribeChannel('tidal:download-job-event', callback),
  onStateChanged: (callback) => subscribeChannel('tidal:state-changed', callback),
});

