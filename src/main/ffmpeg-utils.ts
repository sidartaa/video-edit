import ffmpeg from 'fluent-ffmpeg'
import { createRequire } from 'module'
import { existsSync } from 'fs'

const require = createRequire(import.meta.url)
let ffmpegConfigured = false
let ffmpegConfigError: Error | null = null

const normalizeAsarPath = (binaryPath: string): string =>
  binaryPath.replace('app.asar', 'app.asar.unpacked')

const configureFfmpegPaths = (): void => {
  if (ffmpegConfigured) return
  if (ffmpegConfigError) throw ffmpegConfigError

  try {
    const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg')
    const ffprobeInstaller = require('@ffprobe-installer/ffprobe')
    const ffmpegPath = normalizeAsarPath(ffmpegInstaller.path)
    const ffprobePath = normalizeAsarPath(ffprobeInstaller.path)

    if (!existsSync(ffmpegPath) || !existsSync(ffprobePath)) {
      throw new Error(`FFmpeg binaries not found. ffmpeg=${ffmpegPath}, ffprobe=${ffprobePath}`)
    }

    ffmpeg.setFfmpegPath(ffmpegPath)
    ffmpeg.setFfprobePath(ffprobePath)
    ffmpegConfigured = true
  } catch (error: any) {
    ffmpegConfigError = new Error(
      `FFmpeg runtime cannot be loaded. Reinstall the app or rebuild installer. Details: ${error?.message || error}`
    )
    throw ffmpegConfigError
  }
}

const createFfmpegCommand = (inputPath: string): any => {
  configureFfmpegPaths()
  return ffmpeg(inputPath) as any
}

const clampAudioMultiplier = (value: unknown, defaultValue = 1): number => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return defaultValue
  return Math.min(2, Math.max(0, parsed))
}

const hasAudioStream = async (inputPath: string): Promise<boolean> => {
  configureFfmpegPaths()
  return await new Promise((resolve) => {
    ffmpeg.ffprobe(inputPath, (error: any, metadata: any) => {
      if (error) {
        resolve(false)
        return
      }
      const streams = Array.isArray(metadata?.streams) ? metadata.streams : []
      resolve(streams.some((stream: any) => stream?.codec_type === 'audio'))
    })
  })
}

export interface EditProgress {
  percent?: number
  timemark: string
}

export const trimVideo = (
  inputPath: string,
  outputPath: string,
  startTime: number,
  duration: number,
  onProgress: (progress: EditProgress) => void
): Promise<string> => {
  return new Promise((resolve, reject) => {
    let command: any
    try {
      command = createFfmpegCommand(inputPath)
    } catch (error) {
      reject(error)
      return
    }

    command
      .setStartTime(startTime)
      .setDuration(duration)
      .on('progress', (progress: any) => onProgress(progress))
      .on('end', () => resolve(outputPath))
      .on('error', (err: any) => reject(err))
      .save(outputPath)
  })
}

export const adjustVolume = (
  inputPath: string,
  outputPath: string,
  volume: number,
  onProgress: (progress: EditProgress) => void
): Promise<string> => {
  return new Promise((resolve, reject) => {
    let command: any
    try {
      command = createFfmpegCommand(inputPath)
    } catch (error) {
      reject(error)
      return
    }

    command
      .videoCodec('copy')
      .audioFilters(`volume=${volume}`)
      .on('progress', (progress: any) => onProgress(progress))
      .on('end', () => resolve(outputPath))
      .on('error', (err: any) => reject(err))
      .save(outputPath)
  })
}

export const addSubtitles = (
  inputPath: string,
  outputPath: string,
  subtitleText: string,
  onProgress: (progress: EditProgress) => void
): Promise<string> => {
  return new Promise((resolve, reject) => {
    let command: any
    try {
      command = createFfmpegCommand(inputPath)
    } catch (error) {
      reject(error)
      return
    }

    command
      .videoFilters({
        filter: 'drawtext',
        options: {
          text: subtitleText,
          fontsize: 24,
          fontcolor: 'white',
          x: '(w-text_w)/2',
          y: 'h-th-20',
          box: 1,
          boxcolor: 'black@0.5',
          boxborderw: 5
        }
      } as any)
      .on('progress', (progress: any) => onProgress(progress))
      .on('end', () => resolve(outputPath))
      .on('error', (err: any) => reject(err))
      .save(outputPath)
  })
}

export const optimizeVideo = (
  inputPath: string,
  outputPath: string,
  onProgress: (progress: EditProgress) => void
): Promise<string> => {
  return new Promise((resolve, reject) => {
    let command: any
    try {
      command = createFfmpegCommand(inputPath)
    } catch (error) {
      reject(error)
      return
    }

    command
      .videoCodec('libx264')
      .audioCodec('aac')
      .outputOptions('-crf 28')
      .on('progress', (progress: any) => onProgress(progress))
      .on('end', () => resolve(outputPath))
      .on('error', (err: any) => reject(err))
      .save(outputPath)
  })
}

export interface Subtitle {
  id: string
  text: string
  start: number
  end: number
}

export const processVideo = (
  inputPath: string,
  outputPath: string,
  options: {
    startTime?: number
    duration?: number
    volume?: number
    musicPath?: string
    musicVolume?: number
    keepOriginalAudio?: boolean
    subtitles?: Subtitle[]
    optimize?: boolean
  },
  onProgress: (progress: EditProgress) => void
): Promise<string> => {
  return new Promise((resolve, reject) => {
    const run = async (): Promise<void> => {
      let command: any
      try {
        command = createFfmpegCommand(inputPath)
      } catch (error) {
        reject(error)
        return
      }

      if (options.startTime !== undefined) {
        command = command.setStartTime(options.startTime)
      }
      if (options.duration !== undefined) {
        command = command.setDuration(options.duration)
      }

      const videoFilters: any[] = []

      if (options.subtitles && options.subtitles.length > 0) {
        options.subtitles.forEach((sub, index) => {
          if (!sub.text.trim()) return

          videoFilters.push({
            filter: 'drawtext',
            options: {
              text: sub.text,
              fontsize: 24,
              fontcolor: 'white',
              x: '(w-text_w)/2',
              y: `h-th-${40 + index * 30}`, // Alt yazıları üst üste binmesin diye kaydırıyoruz
              box: 1,
              boxcolor: 'black@0.5',
              boxborderw: 5,
              enable: `between(t,${sub.start},${sub.end})`
            }
          })
        })
      }

      if (options.optimize) {
        command = command.videoCodec('libx264').audioCodec('aac').outputOptions('-crf 28')
      } else {
        command = command.videoCodec('libx264')
      }

      if (videoFilters.length > 0) {
        command = command.videoFilters(videoFilters)
      }

      const normalizedVideoVolume = clampAudioMultiplier(options.volume, 1)
      const normalizedMusicVolume = clampAudioMultiplier(options.musicVolume, 1)
      const musicPath = options.musicPath?.trim()

      if (musicPath) {
        command = command.input(musicPath)
        const keepOriginalAudio = options.keepOriginalAudio !== false
        const hasOriginalAudio = keepOriginalAudio ? await hasAudioStream(inputPath) : false

        const audioGraph = [
          { filter: 'volume', options: normalizedMusicVolume, inputs: '1:a', outputs: 'musicAdjusted' }
        ] as any[]

        if (hasOriginalAudio) {
          audioGraph.unshift({
            filter: 'volume',
            options: normalizedVideoVolume,
            inputs: '0:a',
            outputs: 'sourceAdjusted'
          })
          audioGraph.push({
            filter: 'amix',
            options: { inputs: 2, duration: 'first', dropout_transition: 2 },
            inputs: ['sourceAdjusted', 'musicAdjusted'],
            outputs: 'mixedAudio'
          })
        }

        command = command
          .complexFilter(audioGraph)
          .outputOptions([
            '-map 0:v:0',
            `-map [${hasOriginalAudio ? 'mixedAudio' : 'musicAdjusted'}]`
          ])
          .audioCodec('aac')
      } else if (options.volume !== undefined) {
        command = command.audioFilters(`volume=${normalizedVideoVolume}`)
      }

      let isFinished = false

      command
        .on('progress', (progress: any) => {
          if (!isFinished) {
            onProgress(progress)
          }
        })
        .on('end', () => {
          isFinished = true
          resolve(outputPath)
        })
        .on('error', (err: any) => {
          isFinished = true
          reject(err)
        })
        .save(outputPath)
    }

    run().catch(reject)
  })
}
