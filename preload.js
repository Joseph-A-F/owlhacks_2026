// =============================================================================
// preload.js — the secure bridge between the UI and Electron's filesystem APIs.
// =============================================================================
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("api", {
  listDir: (folderPath) => ipcRenderer.invoke("fs:list", { folderPath }),
  getFolderSizes: (folderPaths) => ipcRenderer.invoke("fs:getFolderSizes", folderPaths),
  readText: (filePath) => ipcRenderer.invoke("fs:readText", filePath),
  getMediaUrl: (filePath, lod = "512", version = "") => {
    const params = new URLSearchParams({ path: filePath, lod });
    if (version) params.set("v", version);
    return `bubble-media://asset?${params.toString()}`;
  },
  createTemplate: (rootPath) => ipcRenderer.invoke("fs:createTemplate", rootPath),
  chooseFiles: () => ipcRenderer.invoke("dialog:chooseFiles"),
  copyEntriesInto: (destFolder, sourcePaths) => ipcRenderer.invoke("fs:copyEntriesInto", { destFolder, sourcePaths }),
  chooseFolder: () => ipcRenderer.invoke("dialog:chooseFolder"),
  saveLayout: (folderPath, items) => ipcRenderer.invoke("fs:saveLayout", { folderPath, items }),
  getShortcuts: () => ipcRenderer.invoke("shortcuts:get"),
  saveShortcuts: (shortcuts) => ipcRenderer.invoke("shortcuts:save", shortcuts),
  deleteItem: (filePath) => ipcRenderer.invoke("fs:deleteItem", filePath),
  openPath: (filePath) => ipcRenderer.invoke("shell:openPath", filePath),
  // Electron gives us the real OS path for an item dragged from Explorer/Finder.
  getPathForFile: (file) => webUtils.getPathForFile(file),
});
