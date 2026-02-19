const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('icarus', {
  openFile: () => ipcRenderer.invoke('dialog:openFile'),
  saveFile: (defaultPath) => ipcRenderer.invoke('dialog:saveFile', { defaultPath }),
  loadBin: (filePath) => ipcRenderer.invoke('bin:load', { filePath }),
  previewSaveBin: (filePath, data) => ipcRenderer.invoke('bin:previewSave', { filePath, data }),
  saveBin: (filePath, data) => ipcRenderer.invoke('bin:save', { filePath, data }),

  // SXB (client string tables)
  openSxbFile: () => ipcRenderer.invoke('dialog:openSxbFile'),
  loadSxb: (filePath) => ipcRenderer.invoke('sxb:load', { filePath }),
  previewSaveSxb: (filePath, edits) => ipcRenderer.invoke('sxb:previewSave', { filePath, edits }),
  saveSxb: (filePath, edits) => ipcRenderer.invoke('sxb:save', { filePath, edits }),

  // game folder helpers
  getGameDir: () => ipcRenderer.invoke('gameDir:get'),
  getGameDirSync: () => ipcRenderer.sendSync('gameDir:getSync'),
  chooseGameDir: () => ipcRenderer.invoke('gameDir:choose'),
  resolveGamePath: (relativePath) => ipcRenderer.sendSync('path:resolveGamePathSync', { relativePath }),

  loadDdsIconDataUrl: (relativePath) => ipcRenderer.invoke('icon:ddsToPngDataUrl', { relativePath })
});

// Alias used by the TS example (`window.electronAPI.*`)
contextBridge.exposeInMainWorld('electronAPI', {
  getGameDir: () => ipcRenderer.invoke('gameDir:get'),
  getGameDirSync: () => ipcRenderer.sendSync('gameDir:getSync'),
  chooseGameDir: () => ipcRenderer.invoke('gameDir:choose'),
  resolveGamePath: (relativePath) => ipcRenderer.sendSync('path:resolveGamePathSync', { relativePath }),

  loadDdsIconDataUrl: (relativePath) => ipcRenderer.invoke('icon:ddsToPngDataUrl', { relativePath })
});

ipcRenderer.on('menu:open', () => {
  window.dispatchEvent(new Event('icarus-menu-open'));
});

ipcRenderer.on('menu:save', () => {
  window.dispatchEvent(new Event('icarus-menu-save'));
});
