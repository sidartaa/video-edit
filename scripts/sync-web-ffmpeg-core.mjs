import { access, copyFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const projectRoot = path.resolve(__dirname, '..')
const sourceDir = path.join(projectRoot, 'node_modules', '@ffmpeg', 'core', 'dist', 'esm')
const targetDir = path.join(projectRoot, 'src', 'renderer', 'public', 'ffmpeg')
const files = ['ffmpeg-core.js', 'ffmpeg-core.wasm']

const ensureSourceExists = async () => {
  for (const fileName of files) {
    const sourceFile = path.join(sourceDir, fileName)
    await access(sourceFile)
  }
}

const syncCoreFiles = async () => {
  await ensureSourceExists()
  await mkdir(targetDir, { recursive: true })

  for (const fileName of files) {
    const sourceFile = path.join(sourceDir, fileName)
    const targetFile = path.join(targetDir, fileName)
    await copyFile(sourceFile, targetFile)
  }
}

syncCoreFiles().catch((error) => {
  console.error('FFmpeg core dosyalari kopyalanamadi:', error)
  process.exit(1)
})
