'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ccgDesktop', {
  isElectron: true,
  setServerUrl: (url) => ipcRenderer.send('ccg:set-server-url', url),
  getPicStats: () => ipcRenderer.invoke('ccg:get-pic-stats'),
  clearPicCache: () => ipcRenderer.invoke('ccg:clear-pic-cache'),
  openPicsFolder: () => ipcRenderer.invoke('ccg:open-pics-folder'),
  openExternal: (url) => ipcRenderer.invoke('ccg:open-external', url),
  getAuthToken: () => ipcRenderer.sendSync('ccg:get-auth-token'),
  setAuthToken: (token) => ipcRenderer.send('ccg:set-auth-token', token),
});
