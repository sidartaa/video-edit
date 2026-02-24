import { copyFile, mkdir, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const projectRoot = path.resolve(__dirname, '..')
const distDir = path.join(projectRoot, 'dist')
const targetDir = path.join(projectRoot, 'src', 'renderer', 'public', 'downloads')
const targetExeFile = path.join(targetDir, 'Video-Editor-Pro-Setup.exe')
const targetRarFile = path.join(targetDir, 'Video-Editor-Pro-Setup.rar')

const findLatestInstaller = async (extension) => {
  const files = await readdir(distDir).catch(() => [])
  const candidates = files
    .filter(
      (fileName) =>
        /setup/i.test(fileName) && fileName.toLowerCase().endsWith(extension)
    )
    .map((fileName) => path.join(distDir, fileName))

  if (candidates.length === 0) return null

  const withStats = await Promise.all(
    candidates.map(async (filePath) => ({
      filePath,
      mtimeMs: (await stat(filePath)).mtimeMs
    }))
  )

  withStats.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return withStats[0]?.filePath ?? null
}

const copyLatestInstaller = async (extension, targetPath) => {
  const latestInstaller = await findLatestInstaller(extension)
  if (!latestInstaller) {
    console.warn(
      `[sync-web-downloads] dist klasorunde ${extension} paket bulunamadi, mevcut dosya korunuyor.`
    )
    return
  }

  await copyFile(latestInstaller, targetPath)
  console.log(
    `[sync-web-downloads] Kopyalandi: ${path.basename(latestInstaller)} -> ${targetPath}`
  )
}

const syncSetupFiles = async () => {
  await mkdir(targetDir, { recursive: true })
  await copyLatestInstaller('.exe', targetExeFile)
  await copyLatestInstaller('.rar', targetRarFile)
}

syncSetupFiles().catch((error) => {
  console.error('[sync-web-downloads] Kopyalama hatasi:', error)
  process.exit(1)
})
