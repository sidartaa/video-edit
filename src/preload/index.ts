import { contextBridge, ipcRenderer } from 'electron'
import { exposeElectronAPI } from '@electron-toolkit/preload'

// Custom APIs for renderer
const api = {
  selectFile: () => ipcRenderer.invoke('select-file'),
  selectAudioFile: () => ipcRenderer.invoke('select-audio-file'),
  saveFile: () => ipcRenderer.invoke('save-file'),
  processVideo: (input, output, options) => ipcRenderer.invoke('process-video', input, output, options),
  onProgress: (callback) => ipcRenderer.on('video-progress', (_event, value) => callback(value))
}

if (process.contextIsolated) {
  try {
    exposeElectronAPI()
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
