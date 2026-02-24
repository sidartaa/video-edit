import { app, shell, BrowserWindow, ipcMain, dialog, protocol } from 'electron'
import { join, resolve, dirname, basename, extname } from 'path'
import { rename, rm } from 'fs/promises'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { processVideo } from './ffmpeg-utils'

// Custom protocol for local videos
protocol.registerSchemesAsPrivileged([
  { scheme: 'local-video', privileges: { bypassCSP: true, stream: true } }
])

const normalizePathForCompare = (filePath: string): string => {
  const normalized = resolve(filePath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

const isSameFilePath = (left: string, right: string): boolean =>
  normalizePathForCompare(left) === normalizePathForCompare(right)

const createTempOutputPath = (targetPath: string): string => {
  const targetDir = dirname(targetPath)
  const targetExt = extname(targetPath) || '.mp4'
  const targetName = basename(targetPath, targetExt)
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  return join(targetDir, `${targetName}.tmp-${suffix}${targetExt}`)
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 850,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      webSecurity: false // Optional, but protocol is safer
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  // Protocol handler
  protocol.registerFileProtocol('local-video', (request, callback) => {
    const url = request.url.replace('local-video://', '')
    try {
      return callback(decodeURIComponent(url))
    } catch (error) {
      console.error(error)
    }
  })

  electronApp.setAppUserModelId('com.videoedit')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC Handlers
  ipcMain.handle('select-file', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Movies', extensions: ['mkv', 'avi', 'mp4', 'mov'] }]
    })
    return result.filePaths[0]
  })

  ipcMain.handle('select-audio-file', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg'] }]
    })
    return result.filePaths[0]
  })

  ipcMain.handle('save-file', async () => {
    const result = await dialog.showSaveDialog({
      filters: [{ name: 'MP4 Video', extensions: ['mp4'] }]
    })
    return result.filePath
  })

  ipcMain.handle('process-video', async (event, inputPath, outputPath, options) => {
    const overwriteSource = isSameFilePath(inputPath, outputPath)
    const effectiveOutputPath = overwriteSource ? createTempOutputPath(outputPath) : outputPath

    try {
      const result = await processVideo(inputPath, effectiveOutputPath, options, (progress) => {
        event.sender.send('video-progress', progress)
      })

      if (overwriteSource) {
        await rm(outputPath, { force: true })
        await rename(effectiveOutputPath, outputPath)
        return { success: true, path: outputPath }
      }

      return { success: true, path: result }
    } catch (error: any) {
      if (overwriteSource) {
        await rm(effectiveOutputPath, { force: true }).catch(() => undefined)
      }
      console.error('Video Error:', error)
      return { success: false, error: error.message }
    }
  })

  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
