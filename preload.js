/* The only bridge between the window and the main process: one line per action. */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  state: () => ipcRenderer.invoke('app:state'),
  pick: (what) => ipcRenderer.invoke('list:pick', what),
  // Dropped files arrive as File objects; only their paths go across.
  addDropped: (fileList) => ipcRenderer.invoke('list:drop', Array.from(fileList).map(f => webUtils.getPathForFile(f)).filter(Boolean)),
  sift: (words) => ipcRenderer.invoke('list:sift', words),
  addFound: (words) => ipcRenderer.invoke('list:addFound', words),
  removeTracks: (paths) => ipcRenderer.invoke('list:remove', paths),
  refresh: () => ipcRenderer.invoke('list:refresh'),
  show: (p) => ipcRenderer.invoke('shell:show', p),
  readAudio: (p) => ipcRenderer.invoke('audio:read', p),
  audioUrl: (p) => ipcRenderer.invoke('audio:url', p),
  saveAnalysis: (payload) => ipcRenderer.invoke('analysis:save', payload),
  getVocab: () => ipcRenderer.invoke('vocab:get'),
  saveTags: (payload) => ipcRenderer.invoke('tags:save', payload),
  aiGetConfig: () => ipcRenderer.invoke('ai:getConfig'),
  aiSetConfig: (cfg) => ipcRenderer.invoke('ai:setConfig', cfg),
  aiListModels: (key) => ipcRenderer.invoke('ai:listModels', key),
  saveTable: (format, paths) => ipcRenderer.invoke('export:save', { format, paths }),
  pickFolder: () => ipcRenderer.invoke('tags:pickFolder'),
  writeTags: (payload) => ipcRenderer.invoke('tags:write', payload),
  stopWriting: () => ipcRenderer.invoke('tags:stopWriting'),
  onWriteProgress: (cb) => ipcRenderer.on('tags:progress', (ev, p) => cb(p))
});
