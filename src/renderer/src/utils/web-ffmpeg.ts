import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';

let ffmpeg: FFmpeg | null = null;
const CORE_VERSION = '0.12.10';
const CORE_LOAD_TIMEOUT_MS = 12_000;
const CORE_FETCH_TIMEOUT_MS = 12_000;
const CORE_PROBE_TIMEOUT_MS = 4_500;
const EXEC_STALL_TIMEOUT_MS = 45_000;
const EXEC_MIN_TIMEOUT_MS = 90_000;
const EXEC_MAX_TIMEOUT_MS = 8 * 60_000;

const clampAudioMultiplier = (value: unknown, fallback = 1): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(2, Math.max(0, parsed));
};

const normalizeProgressPercent = (value: unknown): number => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  const ratioOrPercent = parsed >= 0 && parsed <= 1 ? parsed * 100 : parsed;
  return Math.min(99, Math.max(0, Math.round(ratioOrPercent)));
};

const withTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> => {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};

const getBaseUrl = (): string => {
  if (typeof window === 'undefined') return './';
  const viteBase =
    typeof import.meta !== 'undefined' &&
    (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL
      ? (import.meta as { env?: { BASE_URL?: string } }).env!.BASE_URL!
      : './';

  return new URL(viteBase, window.location.href).toString();
};

const getLocalCoreUrls = (): Array<{ label: string; coreURL: string; wasmURL: string; useBlob: boolean }> => {
  const baseUrl = getBaseUrl();
  const rootUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}/`
      : 'http://localhost/';
  const candidates: Array<{ label: string; coreURL: string; wasmURL: string; useBlob: boolean }> = [
    {
      label: 'local-base',
      coreURL: new URL('ffmpeg/ffmpeg-core.js', baseUrl).toString(),
      wasmURL: new URL('ffmpeg/ffmpeg-core.wasm', baseUrl).toString(),
      useBlob: false
    },
    {
      label: 'local-root',
      coreURL: new URL('ffmpeg/ffmpeg-core.js', rootUrl).toString(),
      wasmURL: new URL('ffmpeg/ffmpeg-core.wasm', rootUrl).toString(),
      useBlob: false
    }
  ];

  candidates.push({
    label: 'local-relative',
    coreURL: './ffmpeg/ffmpeg-core.js',
    wasmURL: './ffmpeg/ffmpeg-core.wasm',
    useBlob: false
  });

  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.coreURL}|${candidate.wasmURL}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const isUrlReachable = async (url: string, timeoutMs: number): Promise<boolean> => {
  if (typeof fetch !== 'function') return true;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      signal: controller.signal
    });
    return response.ok || response.status === 403 || response.status === 405;
  } catch {
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
};

export const loadFFmpeg = async (onLog?: (msg: string) => void) => {
  if (ffmpeg) return ffmpeg;

  const loadErrors: string[] = [];
  const candidates: Array<{ label: string; coreURL: string; wasmURL: string; useBlob: boolean }> = [
    ...getLocalCoreUrls(),
    {
      label: 'unpkg-esm',
      coreURL: `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm/ffmpeg-core.js`,
      wasmURL: `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm/ffmpeg-core.wasm`,
      useBlob: true
    },
    {
      label: 'jsdelivr-esm',
      coreURL: `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm/ffmpeg-core.js`,
      wasmURL: `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm/ffmpeg-core.wasm`,
      useBlob: true
    }
  ];

  for (const candidate of candidates) {
    if (!candidate.useBlob) {
      if (onLog) onLog(`Çekirdek kontrol ediliyor (${candidate.label})...`);
      const [coreReachable, wasmReachable] = await Promise.all([
        isUrlReachable(candidate.coreURL, CORE_PROBE_TIMEOUT_MS),
        isUrlReachable(candidate.wasmURL, CORE_PROBE_TIMEOUT_MS)
      ]);
      if (!coreReachable || !wasmReachable) {
        loadErrors.push(`${candidate.label}: ffmpeg çekirdek dosyalarina ulasilamiyor`);
        continue;
      }
    }

    const localFfmpeg = new FFmpeg();
    localFfmpeg.on('log', ({ message }) => {
      if (onLog) onLog(message);
      console.log(message);
    });

    try {
      if (onLog) onLog(`FFmpeg çekirdeği yükleniyor (${candidate.label})...`);
      const coreURL = candidate.useBlob
        ? await withTimeout(
            toBlobURL(candidate.coreURL, 'text/javascript'),
            CORE_FETCH_TIMEOUT_MS,
            `FFmpeg core indirilemedi (${candidate.label}).`
          )
        : candidate.coreURL;
      const wasmURL = candidate.useBlob
        ? await withTimeout(
            toBlobURL(candidate.wasmURL, 'application/wasm'),
            CORE_FETCH_TIMEOUT_MS,
            `FFmpeg wasm indirilemedi (${candidate.label}).`
          )
        : candidate.wasmURL;

      await withTimeout(
        localFfmpeg.load({ coreURL, wasmURL }),
        CORE_LOAD_TIMEOUT_MS,
        `FFmpeg çekirdeği zaman aşımına uğradı (${candidate.label}).`
      );
      ffmpeg = localFfmpeg;
      if (onLog) onLog(`FFmpeg hazır (${candidate.label}).`);
      return ffmpeg;
    } catch (error) {
      localFfmpeg.terminate();
      const message = error instanceof Error ? error.message : String(error);
      loadErrors.push(`${candidate.label}: ${message}`);
    }
  }

  throw new Error(`failed to import ffmpeg-core.js (${loadErrors.join(' | ')})`);
};

export const processVideoWeb = async (
  file: File,
  options: {
    startTime?: number;
    duration?: number;
    volume?: number;
    musicFile?: File | null;
    musicVolume?: number;
    keepOriginalAudio?: boolean;
    subtitles?: Array<{ text: string; start: number; end: number }>;
    optimize?: boolean;
  },
  onProgress: (percent: number) => void,
  onStatus?: (message: string) => void
) => {
  let lastActivityAt = Date.now();
  const touchActivity = () => {
    lastActivityAt = Date.now();
  };

  onStatus?.('FFmpeg çekirdeği hazırlanıyor...');
  const ffmpegInstance = await loadFFmpeg((message) => {
    touchActivity();
    const lower = message.toLowerCase();
    if (
      lower.includes('çekirdek') ||
      lower.includes('ffmpeg hazır') ||
      lower.includes('indirilemedi') ||
      lower.includes('zaman aşımı')
    ) {
      onStatus?.(message);
    }
  });

  const progressListener = ({ progress }: { progress: number }) => {
    touchActivity();
    onProgress(Math.max(1, normalizeProgressPercent(progress)));
  };
  const recentLogs: string[] = [];
  const logListener = ({ message }: { message: string }) => {
    if (message) {
      touchActivity();
      recentLogs.push(message);
      if (recentLogs.length > 30) recentLogs.shift();
    }
  };

  ffmpegInstance.on('progress', progressListener);
  ffmpegInstance.on('log', logListener);
  onProgress(2);

  const inputName = 'input.' + file.name.split('.').pop();
  const musicName = options.musicFile
    ? 'music.' + (options.musicFile.name.split('.').pop() || 'mp3')
    : null;
  const outputName = 'output.mp4';
  const fileSizeMB = Math.max(1, Math.round(file.size / (1024 * 1024)));
  const absoluteExecTimeoutMs = Math.min(
    EXEC_MAX_TIMEOUT_MS,
    Math.max(EXEC_MIN_TIMEOUT_MS, fileSizeMB * 1800)
  );

  try {
    onStatus?.('Dosya hazırlanıyor...');
    await ffmpegInstance.writeFile(inputName, await fetchFile(file));
    touchActivity();
    if (musicName && options.musicFile) {
      await ffmpegInstance.writeFile(musicName, await fetchFile(options.musicFile));
      touchActivity();
    }

    const args: string[] = ['-y'];

    // Fast seek before decoding to reduce workload on large files.
    if (options.startTime !== undefined) {
      args.push('-ss', options.startTime.toString());
    }

    args.push('-i', inputName);
    if (musicName) {
      args.push('-i', musicName);
    }

    // Trim
    if (options.duration !== undefined) {
      args.push('-t', options.duration.toString());
    }

    // Video Filters
    const videoFilters: string[] = [];

    if (options.subtitles && options.subtitles.length > 0) {
      // Note: drawtext font file is tricky in WASM, using basic text if possible
      // For now, simpler implementation or skip complex font loading
      options.subtitles.forEach((sub, idx) => {
        videoFilters.push(
          `drawtext=text='${sub.text.replace(/'/g, "\\'")}':fontsize=24:fontcolor=white:x=(w-text_w)/2:y=h-th-${40 + idx * 20}:box=1:boxcolor=black@0.5:enable='between(t,${sub.start},${sub.end})'`
        );
      });
    }

    if (videoFilters.length > 0) {
      args.push('-vf', videoFilters.join(','));
    }

    const normalizedVideoVolume = clampAudioMultiplier(options.volume, 1);

    if (musicName) {
      const normalizedMusicVolume = clampAudioMultiplier(options.musicVolume, 1);
      if (options.keepOriginalAudio !== false) {
        args.push(
          '-filter_complex',
          `[0:a]volume=${normalizedVideoVolume}[sourceAdjusted];[1:a]volume=${normalizedMusicVolume}[musicAdjusted];[sourceAdjusted][musicAdjusted]amix=inputs=2:duration=first:dropout_transition=2[mixedAudio]`,
          '-map',
          '0:v:0',
          '-map',
          '[mixedAudio]'
        );
      } else {
        args.push(
          '-filter_complex',
          `[1:a]volume=${normalizedMusicVolume}[musicAdjusted]`,
          '-map',
          '0:v:0',
          '-map',
          '[musicAdjusted]'
        );
      }
      args.push('-c:a', 'aac');
    } else {
      args.push('-map', '0:v:0', '-map', '0:a?');
      if (options.volume !== undefined && normalizedVideoVolume !== 1) {
        args.push('-af', `volume=${normalizedVideoVolume}`);
      }
      args.push('-c:a', 'aac');
    }

    // Encoding & Optimization
    if (options.optimize) {
      args.push(
        '-c:v',
        'libx264',
        '-crf',
        '23',
        '-preset',
        'veryfast',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        '-threads',
        '1'
      );
    }

    args.push(outputName);
    onStatus?.('Video işleniyor...');

    let stallTimer: ReturnType<typeof setInterval> | null = null;
    let absoluteTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const execResult = await Promise.race([
        ffmpegInstance.exec(args),
        new Promise<never>((_, reject) => {
          stallTimer = setInterval(() => {
            if (Date.now() - lastActivityAt > EXEC_STALL_TIMEOUT_MS) {
              reject(
                new Error(
                  'FFmpeg işlemi yanıt vermedi (45 sn). Daha kısa kırpma deneyin veya sayfayı yenileyip tekrar deneyin.'
                )
              );
            }
          }, 1000);
        }),
        new Promise<never>((_, reject) => {
          absoluteTimer = setTimeout(() => {
            reject(
              new Error(
                `FFmpeg işlemi süre sınırını aştı (${Math.round(absoluteExecTimeoutMs / 1000)} sn).`
              )
            );
          }, absoluteExecTimeoutMs);
        })
      ]);

      const exitCode =
        typeof execResult === 'number' ? execResult : Number(execResult);
      if (!Number.isFinite(exitCode) || exitCode !== 0) {
        const tail = recentLogs.slice(-4).join(' | ');
        throw new Error(
          `FFmpeg cikis kodu ${String(execResult)}${
            tail ? ` (${tail})` : ''
          }`
        );
      }
    } finally {
      if (stallTimer) clearInterval(stallTimer);
      if (absoluteTimer) clearTimeout(absoluteTimer);
    }

    touchActivity();
    onStatus?.('Çıktı hazırlanıyor...');
    const data = await ffmpegInstance.readFile(outputName);
    const bytes =
      data instanceof Uint8Array
        ? data
        : new Uint8Array(data as unknown as ArrayBufferLike);
    if (!bytes || bytes.length < 1024) {
      throw new Error(
        `Gecersiz cikti dosyasi olustu (boyut: ${bytes?.length ?? 0} bayt).`
      );
    }

    if (bytes.length >= 8) {
      const signature = String.fromCharCode(
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7]
      );
      if (signature !== 'ftyp') {
        throw new Error('Cikti dosyasi MP4 kapsayici olarak olusmadi.');
      }
    }

    const blob = new Blob([bytes as BlobPart], { type: 'video/mp4' });
    const url = URL.createObjectURL(blob);
    onProgress(100);

    return { url, blob };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('yanıt vermedi') || /timeout|zaman aşımı/i.test(message)) {
      ffmpegInstance.terminate();
      ffmpeg = null;
    }
    throw error;
  } finally {
    ffmpegInstance.off('progress', progressListener);
    ffmpegInstance.off('log', logListener);
    await ffmpegInstance.deleteFile(inputName).catch(() => {});
    if (musicName) {
      await ffmpegInstance.deleteFile(musicName).catch(() => {});
    }
    await ffmpegInstance.deleteFile(outputName).catch(() => {});
  }
};
