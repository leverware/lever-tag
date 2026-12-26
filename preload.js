/* The only bridge between the window and the main process: one line per action. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('app:state'),
  addFolder: () => ipcRenderer.invoke('folder:add'),
  removeFolder: (dir) => ipcRenderer.invoke('folder:remove', dir),
  scan: () => ipcRenderer.invoke('scan:run'),
  show: (p) => ipcRenderer.invoke('shell:show', p),
  readAudio: (p) => ipcRenderer.invoke('audio:read', p),
  audioUrl: (p) => ipcRenderer.invoke('audio:url', p),
  saveAnalysis: (payload) => ipcRenderer.invoke('analysis:save', payload),
  getVocab: () => ipcRenderer.invoke('vocab:get'),
  saveTags: (payload) => ipcRenderer.invoke('tags:save', payload),
  aiGetConfig: () => ipcRenderer.invoke('ai:getConfig'),
  aiSetConfig: (cfg) => ipcRenderer.invoke('ai:setConfig', cfg),
  aiListModels: (key) => ipcRenderer.invoke('ai:listModels', key),
  setSetting: (name, value) => ipcRenderer.invoke('settings:set', { name, value }),
  stopDuplicates: () => ipcRenderer.invoke('dup:stop'),
  findDuplicates: () => ipcRenderer.invoke('dup:find'),
  dismissDuplicates: (paths) => ipcRenderer.invoke('dup:dismiss', paths),
  onDuplicateProgress: (cb) => ipcRenderer.on('dup:progress', (ev, p) => cb(p)),
  exportTags: (format) => ipcRenderer.invoke('export:save', format)
});
