import React, { useState, useEffect, useRef, useMemo } from "react";
import "./index.css";
import { processVideoWeb } from "./utils/web-ffmpeg";
import { logClientEvent } from "./utils/telemetry";

// @ts-ignore
const { api } = window;

interface Subtitle {
  id: string;
  text: string;
  start: number;
  end: number;
}

type SubtitleTimeField = "start" | "end";
type SubtitleTimeDraft = Partial<Record<SubtitleTimeField, string>>;

interface ProcessOptions {
  startTime?: number;
  duration?: number;
  volume: number;
  musicPath?: string;
  musicVolume?: number;
  keepOriginalAudio?: boolean;
  subtitles: Subtitle[];
  optimize: boolean;
}

interface ModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  onClose: () => void;
}

type RiskLevel = "safe" | "warning" | "blocked";

interface WebVideoMetadata {
  durationSec: number;
  width: number;
  height: number;
}

interface RuntimeProfile {
  isMobile: boolean;
  isIOS: boolean;
  isAndroid: boolean;
  isSafari: boolean;
  deviceMemoryGB: number | null;
  logicalCores: number | null;
}

interface WebRiskAssessment {
  level: RiskLevel;
  summary: string;
  recommendation: string;
  reasons: string[];
  fileSizeMB: number;
  estimatedWorkloadMB: number;
  effectiveDurationSec: number;
  densityMBPerMin: number;
  resolutionLabel: string;
  softLimitMB: number;
  hardLimitMB: number;
  profileLabel: string;
  profileKey: string;
  calibrationMode: "baseline" | "tightened" | "relaxed";
  calibrationSummary: string;
  sampleCount: number;
  fingerprint: string;
}

type WebRunResult = "success" | "failure" | "blocked";
type WebErrorType = "memory" | "coop" | "unknown";

interface WebRiskLogEntry {
  timestamp: number;
  profileKey: string;
  estimatedWorkloadMB: number;
  fileSizeMB: number;
  effectiveDurationSec: number;
  resolutionLabel: string;
  level: RiskLevel;
  result: WebRunResult;
  errorType: WebErrorType;
}

interface CalibratedLimits {
  soft: number;
  hard: number;
  mode: "baseline" | "tightened" | "relaxed";
  summary: string;
  sampleCount: number;
}

const WEB_RISK_LOG_KEY = "video_edit_web_risk_logs_v1";
const WEB_RISK_LOG_LIMIT = 300;
const DEFAULT_PREVIEW_ASPECT_RATIO = 16 / 9;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const roundTo = (value: number, digits = 0): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const formatMB = (value: number): string =>
  `${Math.max(0, roundTo(value, 0))} MB`;

const detectRuntimeProfile = (): RuntimeProfile => {
  if (typeof navigator === "undefined") {
    return {
      isMobile: false,
      isIOS: false,
      isAndroid: false,
      isSafari: false,
      deviceMemoryGB: null,
      logicalCores: null,
    };
  }

  const ua = navigator.userAgent || "";
  const nav = navigator as Navigator & { deviceMemory?: number };
  const isAndroid = /Android/i.test(ua);
  const isIOS = /iPhone|iPad|iPod/i.test(ua);
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);
  const isSafari =
    /Safari/i.test(ua) && !/Chrome|CriOS|Edg|OPR|SamsungBrowser/i.test(ua);

  return {
    isMobile,
    isIOS,
    isAndroid,
    isSafari,
    deviceMemoryGB: Number.isFinite(nav.deviceMemory)
      ? Number(nav.deviceMemory)
      : null,
    logicalCores: Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency
      : null,
  };
};

const getProfileLabel = (profile: RuntimeProfile): string => {
  const device = profile.isMobile ? "Mobil" : "Masaüstü";
  const memory = profile.deviceMemoryGB
    ? `${profile.deviceMemoryGB} GB RAM`
    : "RAM bilinmiyor";
  const cores = profile.logicalCores
    ? `${profile.logicalCores} çekirdek`
    : "çekirdek bilinmiyor";
  return `${device} • ${memory} • ${cores}`;
};

const getRuntimeProfileKey = (profile: RuntimeProfile): string => {
  const device = profile.isMobile ? "mobile" : "desktop";
  const os = profile.isIOS ? "ios" : profile.isAndroid ? "android" : "other";
  const browser = profile.isSafari ? "safari" : "other";
  const memoryBucket =
    profile.deviceMemoryGB === null
      ? "mem-unk"
      : profile.deviceMemoryGB >= 12
        ? "mem-xl"
        : profile.deviceMemoryGB >= 8
          ? "mem-hi"
          : profile.deviceMemoryGB >= 4
            ? "mem-mid"
            : "mem-low";
  const coreBucket =
    profile.logicalCores === null
      ? "cpu-unk"
      : profile.logicalCores >= 12
        ? "cpu-xl"
        : profile.logicalCores >= 8
          ? "cpu-hi"
          : profile.logicalCores >= 4
            ? "cpu-mid"
            : "cpu-low";

  return [device, os, browser, memoryBucket, coreBucket].join("|");
};

const parseWebRiskLogs = (raw: string): WebRiskLogEntry[] => {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter((item) => item && typeof item === "object")
      .map((item) => ({
        timestamp: Number(item.timestamp) || Date.now(),
        profileKey: String(item.profileKey || ""),
        estimatedWorkloadMB: Number(item.estimatedWorkloadMB) || 0,
        fileSizeMB: Number(item.fileSizeMB) || 0,
        effectiveDurationSec: Number(item.effectiveDurationSec) || 0,
        resolutionLabel: String(item.resolutionLabel || "Bilinmiyor"),
        level:
          item.level === "warning" || item.level === "blocked"
            ? item.level
            : "safe",
        result:
          item.result === "failure" || item.result === "blocked"
            ? item.result
            : "success",
        errorType:
          item.errorType === "memory" || item.errorType === "coop"
            ? item.errorType
            : "unknown",
      }))
      .filter((item) => item.profileKey)
      .slice(-WEB_RISK_LOG_LIMIT);
  } catch {
    return [];
  }
};

const readWebRiskLogs = (): WebRiskLogEntry[] => {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(WEB_RISK_LOG_KEY);
    if (!raw) return [];
    return parseWebRiskLogs(raw);
  } catch {
    return [];
  }
};

const appendWebRiskLog = (entry: WebRiskLogEntry): void => {
  if (typeof localStorage === "undefined") return;
  try {
    const logs = readWebRiskLogs();
    logs.push(entry);
    localStorage.setItem(
      WEB_RISK_LOG_KEY,
      JSON.stringify(logs.slice(-WEB_RISK_LOG_LIMIT)),
    );
  } catch {
    // Ignore storage failures in private mode or restricted environments.
  }
};

const getCalibratedLimits = (
  profileKey: string,
  baseSoft: number,
  baseHard: number,
): CalibratedLimits => {
  const profileLogs = readWebRiskLogs().filter(
    (item) =>
      item.profileKey === profileKey &&
      (item.result === "success" || item.result === "failure") &&
      item.estimatedWorkloadMB > 0,
  );

  const sampleCount = profileLogs.length;
  if (sampleCount < 5) {
    return {
      soft: baseSoft,
      hard: baseHard,
      mode: "baseline",
      summary: `Sistem: temel ayarlar (performans verisi toplanıyor, n=${sampleCount}).`,
      sampleCount,
    };
  }

  const successes = profileLogs.filter((item) => item.result === "success");
  const failures = profileLogs.filter((item) => item.result === "failure");
  const memoryFailures = failures.filter((item) => item.errorType === "memory");
  const highestSuccess = successes.reduce(
    (max, item) => Math.max(max, item.estimatedWorkloadMB),
    0,
  );
  const lowestFailure = failures.reduce(
    (min, item) => Math.min(min, item.estimatedWorkloadMB),
    Number.POSITIVE_INFINITY,
  );

  let soft = baseSoft;
  let hard = baseHard;
  let mode: CalibratedLimits["mode"] = "baseline";
  let summary = `Sistem: temel ayarlar (n=${sampleCount}, başarı=${successes.length}, hata=${failures.length}).`;

  if (failures.length >= 2 && Number.isFinite(lowestFailure)) {
    const failureBound = lowestFailure * 0.9;
    const memoryGuard =
      memoryFailures.length >= 2 ? baseHard * 0.82 : Number.POSITIVE_INFINITY;
    const tightenedHard = Math.min(baseHard, failureBound, memoryGuard);

    if (tightenedHard < baseHard) {
      hard = Math.max(baseSoft + 40, tightenedHard);
      soft = Math.max(60, Math.min(baseSoft, hard - 40));
      mode = "tightened";
      summary = `Sistem: kararlılık ayarları optimize edildi (n=${sampleCount}, hata=${failures.length}).`;
    }
  } else if (
    failures.length === 0 &&
    successes.length >= 10 &&
    highestSuccess > baseHard * 1.05
  ) {
    const relaxedHard = Math.min(baseHard * 1.16, highestSuccess * 0.94);
    if (relaxedHard > baseHard * 1.03) {
      hard = relaxedHard;
      soft = Math.min(hard - 40, baseSoft * 1.1);
      mode = "relaxed";
      summary = `Sistem: performans ayarları iyileştirildi (n=${sampleCount}, kesintisiz başarı).`;
    }
  }

  soft = Math.max(60, soft);
  hard = Math.max(soft + 40, hard);

  return { soft, hard, mode, summary, sampleCount };
};

const getBaseRiskLimits = (
  profile: RuntimeProfile,
): { soft: number; hard: number } => {
  if (profile.isMobile) {
    if (profile.isIOS || profile.isSafari) {
      return { soft: 120, hard: 200 };
    }

    if (profile.deviceMemoryGB !== null) {
      if (profile.deviceMemoryGB >= 8) return { soft: 320, hard: 480 };
      if (profile.deviceMemoryGB >= 6) return { soft: 260, hard: 390 };
      if (profile.deviceMemoryGB >= 4) return { soft: 220, hard: 340 };
    }

    return { soft: 190, hard: 300 };
  }

  if (profile.deviceMemoryGB !== null) {
    if (profile.deviceMemoryGB >= 16) return { soft: 1400, hard: 2300 };
    if (profile.deviceMemoryGB >= 8) return { soft: 1000, hard: 1600 };
    if (profile.deviceMemoryGB >= 4) return { soft: 700, hard: 1100 };
  }

  return { soft: 800, hard: 1300 };
};

const readWebVideoMetadata = (file: File): Promise<WebVideoMetadata> =>
  new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const tempVideo = document.createElement("video");

    const cleanup = () => {
      URL.revokeObjectURL(objectUrl);
      tempVideo.removeAttribute("src");
      tempVideo.load();
    };

    tempVideo.preload = "metadata";
    tempVideo.onloadedmetadata = () => {
      const durationSec =
        Number.isFinite(tempVideo.duration) && tempVideo.duration > 0
          ? tempVideo.duration
          : 0;
      const width = tempVideo.videoWidth || 0;
      const height = tempVideo.videoHeight || 0;
      cleanup();

      if (!durationSec || !width || !height) {
        reject(new Error("Video bilgileri alınamadı."));
        return;
      }

      resolve({ durationSec, width, height });
    };

    tempVideo.onerror = () => {
      cleanup();
      reject(new Error("Video bilgileri alınamadı."));
    };

    tempVideo.src = objectUrl;
    tempVideo.load();
  });

interface EvaluateWebRiskInput {
  file: File;
  metadata: WebVideoMetadata;
  trimStart: number;
  trimEnd: number;
  optimize: boolean;
  hasMusic: boolean;
  subtitleCount: number;
  runtimeProfile: RuntimeProfile;
}

const evaluateWebRisk = (input: EvaluateWebRiskInput): WebRiskAssessment => {
  const {
    file,
    metadata,
    trimStart,
    trimEnd,
    optimize,
    hasMusic,
    subtitleCount,
    runtimeProfile,
  } = input;
  const reasons: string[] = [];
  const fileSizeMB = file.size / (1024 * 1024);
  const baseLimits = getBaseRiskLimits(runtimeProfile);
  const profileKey = getRuntimeProfileKey(runtimeProfile);
  const calibratedLimits = getCalibratedLimits(
    profileKey,
    baseLimits.soft,
    baseLimits.hard,
  );
  let softLimit = calibratedLimits.soft;
  let hardLimit = calibratedLimits.hard;

  const durationSec = Math.max(1, metadata.durationSec);
  const validTrim =
    Number.isFinite(trimStart) &&
    Number.isFinite(trimEnd) &&
    trimEnd > trimStart;
  const boundedTrimStart = validTrim ? clamp(trimStart, 0, durationSec) : 0;
  const boundedTrimEnd = validTrim
    ? clamp(trimEnd, 0, durationSec)
    : durationSec;
  const effectiveDurationSec = Math.max(1, boundedTrimEnd - boundedTrimStart);
  const durationRatio = clamp(effectiveDurationSec / durationSec, 0.1, 1);

  let estimatedWorkloadMB = fileSizeMB * durationRatio;
  const densityMBPerMin = fileSizeMB / Math.max(durationSec / 60, 0.1);
  const pixelCount = Math.max(1, metadata.width * metadata.height);

  if (validTrim && effectiveDurationSec < durationSec) {
    reasons.push("Kırpma aktif, işleme yükü düşürüldü.");
  }

  if (pixelCount > 1920 * 1080) {
    softLimit *= 0.82;
    hardLimit *= 0.82;
    reasons.push(
      "1080p üzeri çözünürlük tarayıcı belleğini daha fazla kullanır.",
    );
  }

  if (pixelCount > 2560 * 1440) {
    softLimit *= 0.78;
    hardLimit *= 0.78;
    reasons.push("2K+ çözünürlükte mobil cihazlarda hata riski artar.");
  }

  if (pixelCount >= 3840 * 2160) {
    softLimit *= 0.72;
    hardLimit *= 0.72;
    reasons.push("4K içerik web işleme için yüksek risklidir.");
  }

  if (densityMBPerMin > 140) {
    softLimit *= 0.86;
    hardLimit *= 0.86;
    reasons.push("Bitrate yüksek görünüyor (MB/dk fazla).");
  }

  if (densityMBPerMin > 220) {
    softLimit *= 0.8;
    hardLimit *= 0.8;
  }

  if (densityMBPerMin > 320) {
    softLimit *= 0.72;
    hardLimit *= 0.72;
  }

  if (!optimize) {
    softLimit *= 0.92;
    hardLimit *= 0.92;
    reasons.push("Optimize kapalı olduğu için işlem yükü yükselir.");
  }

  if (hasMusic) {
    estimatedWorkloadMB *= 1.12;
    softLimit *= 0.94;
    hardLimit *= 0.94;
    reasons.push("Arka plan müzik karışımı ekstra CPU/RAM gerektirir.");
  }

  if (subtitleCount > 0) {
    estimatedWorkloadMB *= 1.08;
    softLimit *= 0.95;
    hardLimit *= 0.95;
    reasons.push("Alt yazı render işlemi ek yük oluşturur.");
  }

  if (runtimeProfile.isMobile && effectiveDurationSec > 15 * 60) {
    softLimit *= 0.9;
    hardLimit *= 0.9;
    reasons.push("Uzun videolar mobilde daha sık başarısız olur.");
  }

  if (runtimeProfile.isMobile && effectiveDurationSec > 35 * 60) {
    softLimit *= 0.82;
    hardLimit *= 0.82;
  }

  softLimit = Math.max(60, softLimit);
  hardLimit = Math.max(softLimit + 40, hardLimit);

  let level: RiskLevel = "safe";
  if (estimatedWorkloadMB > hardLimit) {
    level = "blocked";
  } else if (estimatedWorkloadMB > softLimit) {
    level = "warning";
  }

  if (
    runtimeProfile.isMobile &&
    runtimeProfile.isIOS &&
    estimatedWorkloadMB > softLimit * 0.85 &&
    level === "safe"
  ) {
    level = "warning";
  }

  let summary = "Bu dosya web işleme için uygun görünüyor.";
  let recommendation =
    "Yine de tarayıcıyı kapatmadan ve başka ağır sekmeler açmadan işlem yapın.";

  if (level === "warning") {
    summary = "Bu dosya için işlem yükü fazla. İşlem yavaşlayabilir.";
    recommendation =
      "Optimize seçeneğini açık bırakın, mümkünse kırpma yapın veya masaüstü cihazda deneyin.";
  }

  if (level === "blocked") {
    summary =
      "Bu dosya işlem sınırlarını aşıyor. İşlem tarayıcı kararlılığı için durduruldu.";
    recommendation =
      "Masaüstü uygulamaya geçin veya videoyu daha kısa/parçalı şekilde işleyin.";
  }

  const fingerprint = [
    level,
    roundTo(estimatedWorkloadMB, 1),
    roundTo(softLimit, 1),
    roundTo(hardLimit, 1),
    roundTo(effectiveDurationSec, 1),
    optimize ? 1 : 0,
    hasMusic ? 1 : 0,
    subtitleCount,
  ].join("|");

  return {
    level,
    summary,
    recommendation,
    reasons,
    fileSizeMB,
    estimatedWorkloadMB,
    effectiveDurationSec,
    densityMBPerMin,
    resolutionLabel: `${metadata.width}x${metadata.height}`,
    softLimitMB: softLimit,
    hardLimitMB: hardLimit,
    profileLabel: getProfileLabel(runtimeProfile),
    profileKey,
    calibrationMode: calibratedLimits.mode,
    calibrationSummary: calibratedLimits.summary,
    sampleCount: calibratedLimits.sampleCount,
    fingerprint,
  };
};

const classifyWebErrorType = (message: string): WebErrorType => {
  const lower = message.toLowerCase();
  const memoryPatterns = [
    "out of memory",
    "memory access",
    "wasm memory",
    "abort",
    "bad alloc",
  ];

  if (memoryPatterns.some((pattern) => lower.includes(pattern))) {
    return "memory";
  }

  if (lower.includes("sharedarraybuffer") || lower.includes("cross-origin")) {
    return "coop";
  }

  return "unknown";
};

const normalizeWebErrorMessage = (message: string): string => {
  const errorType = classifyWebErrorType(message);
  if (errorType === "memory") {
    return "Tarayıcı bellek sınırına takıldı. Bu dosyayı masaüstü uygulamada işlemeniz önerilir.";
  }

  if (errorType === "coop") {
    return "Sunucu başlıkları (COOP/COEP) eksik olabilir. .htaccess dosyasını yüklediğinizden emin olun.";
  }

  const lower = message.toLowerCase();
  if (
    lower.includes("yanıt vermedi") ||
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("zaman aşımı")
  ) {
    return "İşlem tarayıcıda yanıt vermedi. Videoyu daha kısa kırpıp tekrar deneyin veya sayfayı yenileyip yeniden dışa aktarın.";
  }

  if (
    lower.includes("failed to import ffmpeg-core.js") ||
    lower.includes("local-esm") ||
    lower.includes("local-base") ||
    lower.includes("local-importmeta") ||
    lower.includes("local-relative")
  ) {
    return "FFmpeg çekirdek dosyaları yüklenemedi. FTP yüklemesinde `dist-web/ffmpeg` klasörünün eksiksiz geldiğini ve `ffmpeg-core.wasm` dosyasının bozulmadan yüklendiğini kontrol edin.";
  }

  if (
    lower.includes("ffmpeg cikis kodu") ||
    lower.includes("gecersiz cikti dosyasi") ||
    lower.includes("mp4 kapsayici")
  ) {
    return "Video işleme tamamlanamadı. Kaynak video/ses kombinasyonu bu ayarla işlenemedi. Mümkünse müziği kaldırıp tekrar deneyin veya farklı bir formatta yeniden deneyin.";
  }

  return message;
};

const Modal: React.FC<ModalProps> = ({ isOpen, title, message, onClose }) => {
  if (!isOpen) return null;
  return (
    <div className="modal-overlay">
      <div className="modal-content">
        <h2>{title}</h2>
        <p>{message}</p>
        <button onClick={onClose}>Tamam</button>
      </div>
    </div>
  );
};

const App: React.FC = () => {
  const [videoPath, setVideoPath] = useState<string | null>(null);
  const [webFile, setWebFile] = useState<File | null>(null);
  const [webVideoMetadata, setWebVideoMetadata] =
    useState<WebVideoMetadata | null>(null);
  const [webRisk, setWebRisk] = useState<WebRiskAssessment | null>(null);
  const [isAnalyzingWebFile, setIsAnalyzingWebFile] = useState<boolean>(false);
  const [riskAcknowledged, setRiskAcknowledged] = useState<boolean>(false);
  const [riskModelVersion, setRiskModelVersion] = useState<number>(0);
  const [musicPath, setMusicPath] = useState<string | null>(null);
  const [musicFile, setMusicFile] = useState<File | null>(null);
  const [musicPreviewUrl, setMusicPreviewUrl] = useState<string | null>(null);
  const [volume, setVolume] = useState<number>(100);
  const [musicVolume, setMusicVolume] = useState<number>(70);
  const [keepOriginalAudio, setKeepOriginalAudio] = useState<boolean>(true);
  const [subtitles, setSubtitles] = useState<Subtitle[]>([
    { id: "1", text: "", start: 0, end: 5 },
  ]);
  const [subtitleTimeDrafts, setSubtitleTimeDrafts] = useState<
    Record<string, SubtitleTimeDraft>
  >({});
  const [trimStart, setTrimStart] = useState<number>(0);
  const [trimEnd, setTrimEnd] = useState<number>(0);
  const [trimDrafts, setTrimDrafts] = useState<
    Partial<Record<SubtitleTimeField, string>>
  >({});
  const [optimize, setOptimize] = useState<boolean>(true);
  const [processing, setProcessing] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [status, setStatus] = useState<string>("");
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalTitle, setModalTitle] = useState("");
  const [modalMessage, setModalMessage] = useState("");
  const [activeModalId, setActiveModalId] = useState<
    "info" | "audio" | "music" | "trim" | "subtitle" | null
  >(null);

  const [currentTime, setCurrentTime] = useState(0);
  const [videoAspectRatio, setVideoAspectRatio] = useState<number>(
    DEFAULT_PREVIEW_ASPECT_RATIO,
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [isSeeking, setIsSeeking] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const musicRef = useRef<HTMLAudioElement>(null);
  const progressRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const musicInputRef = useRef<HTMLInputElement>(null);
  const webVideoObjectUrlRef = useRef<string | null>(null);
  const analyzeRequestIdRef = useRef(0);
  const blockedLogFingerprintRef = useRef<string | null>(null);

  const isWeb = !api;
  const runtimeProfile = useMemo(
    () => (isWeb ? detectRuntimeProfile() : null),
    [isWeb],
  );
  const hasMusicSelection = Boolean(musicPath || musicFile);
  const safeVolume = Number.isFinite(volume) ? volume : 100;
  const processingVolume = Math.min(200, Math.max(0, safeVolume)) / 100;
  const previewVolume = Math.min(100, Math.max(0, safeVolume)) / 100;
  const safeMusicVolume = Number.isFinite(musicVolume) ? musicVolume : 70;
  const processingMusicVolume =
    Math.min(200, Math.max(0, safeMusicVolume)) / 100;
  const previewMusicVolume = Math.min(100, Math.max(0, safeMusicVolume)) / 100;
  const selectedMusicLabel = isWeb
    ? musicFile?.name
    : musicPath?.split(/[\\/]/).pop();
  const localVideoSrc = videoPath
    ? `local-video://${encodeURIComponent(videoPath)}`
    : "";
  const localMusicSrc = musicPath
    ? `local-video://${encodeURIComponent(musicPath)}`
    : "";
  const musicPreviewSrc = isWeb ? musicPreviewUrl || "" : localMusicSrc;
  const desktopDownloadUrl = "./downloads/Video-Editor-Pro-Setup.rar";
  const exportBlockedByRisk =
    isWeb &&
    (isAnalyzingWebFile ||
      !webFile ||
      !webRisk ||
      webRisk.level === "blocked" ||
      (webRisk.level === "warning" && !riskAcknowledged));

  const exportButtonLabel = processing
    ? "Video İşleniyor..."
    : isWeb && isAnalyzingWebFile
      ? "DOSYA ANALİZ EDİLİYOR..."
      : isWeb && webRisk?.level === "blocked"
        ? "DOSYA BOYUTU ÇOK BÜYÜK"
        : isWeb && webRisk?.level === "warning" && !riskAcknowledged
          ? "DETAYLARI İNCELEYİN"
          : "VİDEOYU DIŞA AKTAR";

  useEffect(() => {
    if (!isWeb) return;
    void logClientEvent("app_open", {
      runtimeProfile,
    });

    // Automatic version check and cache invalidation
    const checkVersion = async () => {
      try {
        const response = await fetch("/version.json?t=" + Date.now(), {
          cache: "no-store",
        });
        if (!response.ok) return;
        const data = await response.json();
        const latestVersion = data.version;
        const storedVersion = localStorage.getItem("app_version");

        if (latestVersion && storedVersion && latestVersion !== storedVersion) {
            console.log("New version detected, reloading...");
            localStorage.setItem("app_version", latestVersion);
            // Force reload from server, clearing cache if possible
            window.location.reload();
        } else if (latestVersion && !storedVersion) {
            localStorage.setItem("app_version", latestVersion);
        }
      } catch (err) {
        console.error("Version check failed:", err);
      }
    };
    
    void checkVersion();
  }, [isWeb, runtimeProfile]);

  // Sync internal time with video
  useEffect(() => {
    if (videoRef.current) {
      // HTMLMediaElement volume only supports 0..1.
      videoRef.current.volume = previewVolume;
    }
  }, [previewVolume]);

  useEffect(() => {
    if (musicRef.current) {
      musicRef.current.volume = previewMusicVolume;
    }
  }, [previewMusicVolume]);

  useEffect(() => {
    if (videoRef.current) {
      // Keep preview audible by default; keepOriginalAudio affects export behavior.
      videoRef.current.muted = false;
    }
  }, [hasMusicSelection, keepOriginalAudio, videoPath]);

  useEffect(() => {
    if (!isWeb) return;
    if (!musicFile) {
      setMusicPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      return;
    }

    const objectUrl = URL.createObjectURL(musicFile);
    setMusicPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return objectUrl;
    });

    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [isWeb, musicFile]);

  useEffect(() => {
    return () => {
      if (webVideoObjectUrlRef.current) {
        URL.revokeObjectURL(webVideoObjectUrlRef.current);
        webVideoObjectUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isWeb || !webFile || !webVideoMetadata || !runtimeProfile) {
      if (!webFile) {
        setWebRisk(null);
      }
      return;
    }

    setWebRisk(
      evaluateWebRisk({
        file: webFile,
        metadata: webVideoMetadata,
        trimStart,
        trimEnd,
        optimize,
        hasMusic: hasMusicSelection,
        subtitleCount: subtitles.filter((sub) => sub.text.trim() !== "").length,
        runtimeProfile,
      }),
    );
  }, [
    isWeb,
    webFile,
    webVideoMetadata,
    runtimeProfile,
    trimStart,
    trimEnd,
    optimize,
    hasMusicSelection,
    subtitles,
    riskModelVersion,
  ]);

  useEffect(() => {
    if (!isWeb) return;
    blockedLogFingerprintRef.current = null;
    setRiskAcknowledged(false);
  }, [isWeb, webRisk?.fingerprint]);

  useEffect(() => {
    if (!isWeb || !webRisk) return;
    void logClientEvent("risk_assessment", {
      level: webRisk.level,
      summary: webRisk.summary,
      recommendation: webRisk.recommendation,
      fileSizeMB: roundTo(webRisk.fileSizeMB, 2),
      estimatedWorkloadMB: roundTo(webRisk.estimatedWorkloadMB, 2),
      effectiveDurationSec: roundTo(webRisk.effectiveDurationSec, 1),
      densityMBPerMin: roundTo(webRisk.densityMBPerMin, 2),
      resolutionLabel: webRisk.resolutionLabel,
      softLimitMB: roundTo(webRisk.softLimitMB, 1),
      hardLimitMB: roundTo(webRisk.hardLimitMB, 1),
      profileLabel: webRisk.profileLabel,
      profileKey: webRisk.profileKey,
      calibrationMode: webRisk.calibrationMode,
      calibrationSummary: webRisk.calibrationSummary,
      sampleCount: webRisk.sampleCount,
      reasons: webRisk.reasons,
    });
  }, [isWeb, webRisk?.fingerprint]);

  useEffect(() => {
    if (
      !isPlaying ||
      !hasMusicSelection ||
      !videoRef.current ||
      !musicRef.current
    )
      return;
    const drift = Math.abs(
      videoRef.current.currentTime - musicRef.current.currentTime,
    );
    if (drift > 0.35) {
      musicRef.current.currentTime = videoRef.current.currentTime;
    }
  }, [currentTime, isPlaying, hasMusicSelection]);

  useEffect(() => {
    if (
      !isPlaying ||
      !hasMusicSelection ||
      !musicRef.current ||
      !videoRef.current
    )
      return;
    const syncAndPlayMusic = async (): Promise<void> => {
      try {
        if (
          Math.abs(
            musicRef.current!.currentTime - videoRef.current!.currentTime,
          ) > 0.25
        ) {
          musicRef.current!.currentTime = videoRef.current!.currentTime;
        }
        await musicRef.current!.play();
      } catch {
        if (!keepOriginalAudio && videoRef.current) {
          videoRef.current.muted = false;
          showModal(
            "Ses Uyarısı",
            "Arka plan müziği bu tarayıcıda otomatik oynatılamadı. Video sesi açık bırakıldı.",
          );
        }
      }
    };
    void syncAndPlayMusic();
  }, [isPlaying, hasMusicSelection, musicPreviewSrc, keepOriginalAudio]);

  useEffect(() => {
    progressRef.current = progress;
  }, [progress]);

  useEffect(() => {
    if (api) {
      api.onProgress((p: any) => {
        const percent = Math.min(Math.round(p.percent || 0), 99);
        setProgress((prev) => Math.max(prev, percent));
      });
    }
  }, []);

  const revokeWebVideoObjectUrl = () => {
    if (webVideoObjectUrlRef.current) {
      URL.revokeObjectURL(webVideoObjectUrlRef.current);
      webVideoObjectUrlRef.current = null;
    }
  };

  const clearSelectedVideo = () => {
    analyzeRequestIdRef.current += 1;
    revokeWebVideoObjectUrl();

    if (videoRef.current) {
      videoRef.current.pause();
      videoRef.current.currentTime = 0;
    }

    if (musicRef.current) {
      musicRef.current.pause();
      musicRef.current.currentTime = 0;
    }

    setVideoPath(null);
    setWebFile(null);
    setWebVideoMetadata(null);
    setWebRisk(null);
    setIsAnalyzingWebFile(false);
    setRiskAcknowledged(false);
    setVideoAspectRatio(DEFAULT_PREVIEW_ASPECT_RATIO);
    resetState();

    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleSelectFile = async () => {
    if (api) {
      const file = await api.selectFile();
      if (file) {
        setVideoAspectRatio(DEFAULT_PREVIEW_ASPECT_RATIO);
        setVideoPath(file);
        setWebFile(null);
        setWebVideoMetadata(null);
        setWebRisk(null);
        setRiskAcknowledged(false);
        setIsAnalyzingWebFile(false);
        resetState();
      }
    } else {
      fileInputRef.current?.click();
    }
  };

  const handleWebFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;

    void logClientEvent("video_selected", {
      name: file.name,
      sizeBytes: file.size,
      sizeMB: roundTo(file.size / (1024 * 1024), 2),
      mimeType: file.type || "unknown",
      lastModified: file.lastModified,
    });

    const requestId = analyzeRequestIdRef.current + 1;
    analyzeRequestIdRef.current = requestId;

    revokeWebVideoObjectUrl();
    const objectUrl = URL.createObjectURL(file);
    webVideoObjectUrlRef.current = objectUrl;

    setWebFile(file);
    setWebVideoMetadata(null);
    setWebRisk(null);
    setRiskAcknowledged(false);
    setVideoAspectRatio(DEFAULT_PREVIEW_ASPECT_RATIO);
    setVideoPath(objectUrl);
    setIsAnalyzingWebFile(true);
    resetState();

    try {
      const metadata = await readWebVideoMetadata(file);
      if (requestId !== analyzeRequestIdRef.current) return;
      setWebVideoMetadata(metadata);
      void logClientEvent("video_metadata_loaded", {
        name: file.name,
        durationSec: roundTo(metadata.durationSec, 2),
        width: metadata.width,
        height: metadata.height,
      });
    } catch (error) {
      if (requestId !== analyzeRequestIdRef.current) return;
      const fallbackSizeMB = file.size / (1024 * 1024);
      const fallbackProfileKey = runtimeProfile
        ? getRuntimeProfileKey(runtimeProfile)
        : "unknown";
      setWebRisk({
        level: "blocked",
        summary: "Video dosyası tarayıcı tarafından tam desteklenmiyor.",
        recommendation:
          "Lütfen MP4 formatında bir dosya deneyin veya kısıtlama olmadan işlem yapmak için masaüstü uygulamasını kullanın.",
        reasons: ["Video bilgileri alınamadı."],
        fileSizeMB: fallbackSizeMB,
        estimatedWorkloadMB: fallbackSizeMB,
        effectiveDurationSec: 0,
        densityMBPerMin: 0,
        resolutionLabel: "Bilinmiyor",
        softLimitMB: 0,
        hardLimitMB: 0,
        profileLabel: runtimeProfile
          ? getProfileLabel(runtimeProfile)
          : "Profil bilinmiyor",
        profileKey: fallbackProfileKey,
        calibrationMode: "baseline",
        calibrationSummary: "Uyarlama uygulanamadı.",
        sampleCount: 0,
        fingerprint: `metadata-unreadable-${file.name}-${file.size}`,
      });
      appendWebRiskLog({
        timestamp: Date.now(),
        profileKey: fallbackProfileKey,
        estimatedWorkloadMB: fallbackSizeMB,
        fileSizeMB: fallbackSizeMB,
        effectiveDurationSec: 0,
        resolutionLabel: "Bilinmiyor",
        level: "blocked",
        result: "blocked",
        errorType: "unknown",
      });
      void logClientEvent("video_metadata_failed", {
        name: file.name,
        sizeMB: roundTo(fallbackSizeMB, 2),
        profileKey: fallbackProfileKey,
        error: error instanceof Error ? error.message : String(error),
      });
      setRiskModelVersion((prev) => prev + 1);
      showModal(
        "Video Okunamadı",
        "Seçtiğiniz video dosyası tarayıcıda işlemek için uygun değil veya dosya formatı desteklenmiyor. Lütfen videoyu farklı bir formatta (MP4 gibi) deneyin.",
      );
    } finally {
      if (requestId === analyzeRequestIdRef.current) {
        setIsAnalyzingWebFile(false);
      }
      if (e.target) {
        e.target.value = "";
      }
    }
  };

  const handleSelectMusic = async () => {
    if (api) {
      const file = await api.selectAudioFile();
      if (file) {
        setMusicPath(file);
        setMusicFile(null);
      }
      return;
    }

    musicInputRef.current?.click();
  };

  const handleWebMusicChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setMusicFile(file);
      setMusicPath(null);
    }
  };

  const clearMusic = () => {
    if (musicRef.current) {
      musicRef.current.pause();
      musicRef.current.currentTime = 0;
    }
    setMusicPath(null);
    setMusicFile(null);
    setMusicPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    if (musicInputRef.current) {
      musicInputRef.current.value = "";
    }
  };

  const resetState = () => {
    setStatus("");
    setProgress(0);
    progressRef.current = 0;
    setCurrentTime(0);
    setIsPlaying(false);
  };

  const logWebRiskOutcome = (
    assessment: WebRiskAssessment,
    result: WebRunResult,
    errorType: WebErrorType = "unknown",
  ): void => {
    appendWebRiskLog({
      timestamp: Date.now(),
      profileKey: assessment.profileKey,
      estimatedWorkloadMB: assessment.estimatedWorkloadMB,
      fileSizeMB: assessment.fileSizeMB,
      effectiveDurationSec: assessment.effectiveDurationSec,
      resolutionLabel: assessment.resolutionLabel,
      level: assessment.level,
      result,
      errorType,
    });
    if (isWeb) {
      void logClientEvent("process_outcome", {
        result,
        errorType,
        assessment: {
          level: assessment.level,
          fileSizeMB: roundTo(assessment.fileSizeMB, 2),
          estimatedWorkloadMB: roundTo(assessment.estimatedWorkloadMB, 2),
          effectiveDurationSec: roundTo(assessment.effectiveDurationSec, 1),
          resolutionLabel: assessment.resolutionLabel,
          softLimitMB: roundTo(assessment.softLimitMB, 1),
          hardLimitMB: roundTo(assessment.hardLimitMB, 1),
          profileLabel: assessment.profileLabel,
          profileKey: assessment.profileKey,
          calibrationMode: assessment.calibrationMode,
          sampleCount: assessment.sampleCount,
        },
      });
    }
    setRiskModelVersion((prev) => prev + 1);
  };

  const handleProcessVideo = async () => {
    if (!videoPath) return;
    let webAssessmentSnapshot: WebRiskAssessment | null = null;

    if (isWeb) {
      if (isAnalyzingWebFile) {
        showModal(
          "Analiz Devam Ediyor",
          "Dosya analizi tamamlanmadan işlem başlatılamaz.",
        );
        return;
      }

      if (!webFile) {
        showModal(
          "Dosya Bulunamadı",
          "İşlem için video dosyası tekrar seçilmeli.",
        );
        return;
      }

      if (!webRisk) {
        showModal(
          "Analiz Bekleniyor",
          "Web güvenlik analizi tamamlanmadan işleme yapılamaz.",
        );
        return;
      }

      if (webRisk.level === "blocked") {
        if (blockedLogFingerprintRef.current !== webRisk.fingerprint) {
          logWebRiskOutcome(webRisk, "blocked");
          blockedLogFingerprintRef.current = webRisk.fingerprint;
        }
        showModal(
          "Web Sınırı Aşıldı",
          `${webRisk.summary}\n\n${webRisk.recommendation}`,
        );
        return;
      }

      if (webRisk.level === "warning" && !riskAcknowledged) {
        showModal(
          "Risk Onayı Gerekli",
          "Devam etmek için risk onay kutusunu işaretleyin.",
        );
        return;
      }

      webAssessmentSnapshot = webRisk;
    }

    setProcessing(true);
    setProgress(0);
    setStatus("İşleniyor...");

    const shouldTrim =
      Number.isFinite(trimStart) &&
      Number.isFinite(trimEnd) &&
      trimEnd > trimStart;

    const commonOptions: ProcessOptions = {
      startTime: shouldTrim ? trimStart : undefined,
      duration: shouldTrim ? trimEnd - trimStart : undefined,
      volume: processingVolume,
      musicPath: musicPath || undefined,
      musicVolume: processingMusicVolume,
      keepOriginalAudio,
      subtitles: subtitles.filter((s) => s.text.trim() !== ""),
      optimize,
    };

    if (isWeb && webFile && webAssessmentSnapshot) {
      void logClientEvent("process_start", {
        file: {
          name: webFile.name,
          sizeBytes: webFile.size,
          sizeMB: roundTo(webFile.size / (1024 * 1024), 2),
          mimeType: webFile.type || "unknown",
        },
        options: {
          trimStart: commonOptions.startTime ?? null,
          trimDuration: commonOptions.duration ?? null,
          optimize: commonOptions.optimize,
          hasMusicSelection,
          keepOriginalAudio: commonOptions.keepOriginalAudio ?? true,
          subtitleCount: commonOptions.subtitles.length,
          videoVolume: roundTo(processingVolume, 2),
          musicVolume: roundTo(processingMusicVolume, 2),
        },
        risk: {
          level: webAssessmentSnapshot.level,
          fileSizeMB: roundTo(webAssessmentSnapshot.fileSizeMB, 2),
          estimatedWorkloadMB: roundTo(
            webAssessmentSnapshot.estimatedWorkloadMB,
            2,
          ),
          softLimitMB: roundTo(webAssessmentSnapshot.softLimitMB, 1),
          hardLimitMB: roundTo(webAssessmentSnapshot.hardLimitMB, 1),
          profileKey: webAssessmentSnapshot.profileKey,
        },
      });
    }

    if (api) {
      const savePath = await api.saveFile();
      if (!savePath) {
        setProcessing(false);
        return;
      }
      const result = await api.processVideo(videoPath, savePath, commonOptions);
      await handleProcessResult(result.success, result.path || result.error);
    } else if (webFile) {
      try {
        setStatus("FFmpeg çekirdeği hazırlanıyor...");
        const { url } = await processVideoWeb(
          webFile,
          {
            ...commonOptions,
            musicFile,
          },
          (p) => {
            const safePercent = Math.min(99, Math.max(0, Math.round(Number(p) || 0)));
            setProgress((prev) => Math.max(prev, safePercent));
          },
          (message) => setStatus(message),
        );
        if (webAssessmentSnapshot) {
          logWebRiskOutcome(webAssessmentSnapshot, "success");
        }
        await handleProcessResult(true, url);

        // Trigger download
        const a = document.createElement("a");
        a.href = url;
        a.download = `edited_${webFile.name}`;
        a.click();
      } catch (err: any) {
        const rawMessage = err?.message || String(err);
        if (webAssessmentSnapshot) {
          logWebRiskOutcome(
            webAssessmentSnapshot,
            "failure",
            classifyWebErrorType(rawMessage),
          );
        }
        await handleProcessResult(false, normalizeWebErrorMessage(rawMessage));
      }
    }
  };

  const completeProgressBeforeSuccessModal = async (): Promise<void> => {
    const start = Math.min(100, Math.max(0, Math.round(progressRef.current)));
    if (start >= 100) {
      setProgress(100);
      progressRef.current = 100;
      return;
    }

    await new Promise<void>((resolve) => {
      let current = start;
      const timer = window.setInterval(() => {
        const step = Math.max(1, Math.ceil((100 - current) / 8));
        current = Math.min(100, current + step);
        progressRef.current = current;
        setProgress(current);

        if (current >= 100) {
          window.clearInterval(timer);
          resolve();
        }
      }, 30);
    });
  };

  const handleProcessResult = async (success: boolean, message: string) => {
    setProcessing(false);
    if (success) {
      setStatus("Kaydediliyor...");
      await completeProgressBeforeSuccessModal();
      setStatus("Tamamlandı!");
      showModal(
        "Başarılı",
        isWeb
          ? "Video başarıyla işlendi ve indiriliyor."
          : "Video başarıyla kaydedildi: " + message,
      );
    } else {
      setStatus("Hata oluştu");
      showModal("Hata", "Video işlenirken bir hata oluştu: " + message);
    }
  };

  const addSubtitle = () => {
    const lastSub = subtitles[subtitles.length - 1];
    const newStart = lastSub ? lastSub.end : 0;
    setSubtitles([
      ...subtitles,
      {
        id: Date.now().toString(),
        text: "",
        start: newStart,
        end: newStart + 5,
      },
    ]);
  };

  const removeSubtitle = (id: string) => {
    if (subtitles.length > 1) {
      setSubtitles(subtitles.filter((s) => s.id !== id));
      setSubtitleTimeDrafts((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const updateSubtitle = (id: string, field: keyof Subtitle, value: any) => {
    setSubtitles(
      subtitles.map((s) => (s.id === id ? { ...s, [field]: value } : s)),
    );
  };

  const parseSubtitleTimeInput = (raw: string): number => {
    const normalized = raw.replace(",", ".").trim();
    if (!normalized) return 0;
    const parsed = Number(normalized);
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(0, parsed);
  };

  const getTrimInputValue = (field: SubtitleTimeField): string => {
    const draft = trimDrafts[field];
    if (draft !== undefined) return draft;
    return String(field === "start" ? trimStart : trimEnd);
  };

  const startEditingTrim = (
    field: SubtitleTimeField,
    input: HTMLInputElement,
  ): void => {
    input.select();
    setTrimDrafts((prev) => {
      if (prev[field] !== undefined) return prev;
      const baseValue = field === "start" ? trimStart : trimEnd;
      return {
        ...prev,
        [field]: baseValue === 0 ? "" : String(baseValue),
      };
    });
  };

  const handleTrimDraftChange = (
    field: SubtitleTimeField,
    rawValue: string,
  ): void => {
    setTrimDrafts((prev) => ({
      ...prev,
      [field]: rawValue,
    }));
  };

  const commitTrimDraft = (field: SubtitleTimeField): void => {
    const fallback = field === "start" ? trimStart : trimEnd;
    const nextValue = parseSubtitleTimeInput(
      trimDrafts[field] ?? String(fallback),
    );

    if (field === "start") {
      setTrimStart(nextValue);
    } else {
      setTrimEnd(nextValue);
    }

    setTrimDrafts((prev) => {
      if (prev[field] === undefined) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const getSubtitleTimeInputValue = (
    subtitle: Subtitle,
    field: SubtitleTimeField,
  ): string => {
    const draft = subtitleTimeDrafts[subtitle.id]?.[field];
    return draft !== undefined ? draft : String(subtitle[field]);
  };

  const startEditingSubtitleTime = (
    subtitle: Subtitle,
    field: SubtitleTimeField,
    input: HTMLInputElement,
  ): void => {
    input.select();
    setSubtitleTimeDrafts((prev) => {
      const existing = prev[subtitle.id]?.[field];
      if (existing !== undefined) return prev;
      const initialValue = subtitle[field] === 0 ? "" : String(subtitle[field]);
      return {
        ...prev,
        [subtitle.id]: {
          ...prev[subtitle.id],
          [field]: initialValue,
        },
      };
    });
  };

  const handleSubtitleTimeDraftChange = (
    subtitleId: string,
    field: SubtitleTimeField,
    rawValue: string,
  ): void => {
    setSubtitleTimeDrafts((prev) => ({
      ...prev,
      [subtitleId]: {
        ...prev[subtitleId],
        [field]: rawValue,
      },
    }));
  };

  const clearSubtitleTimeDraftField = (
    subtitleId: string,
    field: SubtitleTimeField,
  ): void => {
    setSubtitleTimeDrafts((prev) => {
      const draftEntry = prev[subtitleId];
      if (!draftEntry || draftEntry[field] === undefined) return prev;

      const next = { ...prev };
      const nextEntry = { ...draftEntry };
      delete nextEntry[field];

      if (nextEntry.start === undefined && nextEntry.end === undefined) {
        delete next[subtitleId];
      } else {
        next[subtitleId] = nextEntry;
      }

      return next;
    });
  };

  const commitSubtitleTimeDraft = (
    subtitle: Subtitle,
    field: SubtitleTimeField,
  ): void => {
    const draftValue = subtitleTimeDrafts[subtitle.id]?.[field];
    const nextValue = parseSubtitleTimeInput(
      draftValue ?? String(subtitle[field]),
    );
    updateSubtitle(subtitle.id, field, nextValue);
    clearSubtitleTimeDraftField(subtitle.id, field);
  };

  const showModal = (title: string, message: string) => {
    setModalTitle(title);
    setModalMessage(message);
    setIsModalOpen(true);
  };

  const activeSubtitles = subtitles.filter(
    (s) => s.text && currentTime >= s.start && currentTime <= s.end,
  );

  const handleTimeUpdate = () => {
    if (videoRef.current && !isSeeking) {
      setCurrentTime(videoRef.current.currentTime);
    }
  };

  const handleVideoMetadataLoaded = () => {
    if (!videoRef.current) return;
    const { videoWidth, videoHeight } = videoRef.current;
    if (!videoWidth || !videoHeight) {
      setVideoAspectRatio(DEFAULT_PREVIEW_ASPECT_RATIO);
      return;
    }

    const ratio = clamp(videoWidth / videoHeight, 9 / 21, 21 / 9);
    setVideoAspectRatio(ratio);
  };

  const handleSeek = (time: number) => {
    setCurrentTime(time);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
    }
    if (musicRef.current && hasMusicSelection) {
      musicRef.current.currentTime = time;
    }
  };

  const pausePreview = () => {
    if (videoRef.current) {
      videoRef.current.pause();
    }
    if (musicRef.current) {
      musicRef.current.pause();
    }
    setIsPlaying(false);
  };

  const playPreview = async (): Promise<void> => {
    if (!videoRef.current) return;

    videoRef.current.muted = false;
    videoRef.current.defaultMuted = false;
    if (musicRef.current) {
      musicRef.current.muted = false;
      musicRef.current.defaultMuted = false;
    }
    try {
      await videoRef.current.play();
    } catch {
      setIsPlaying(false);
      showModal(
        "Oynatma Engellendi",
        "Tarayıcı sesli oynatmayı engelledi. Tekrar Oynat butonuna basın veya sayfaya dokunup yeniden deneyin.",
      );
      return;
    }

    if (hasMusicSelection && musicRef.current) {
      try {
        if (
          Math.abs(
            musicRef.current.currentTime - videoRef.current.currentTime,
          ) > 0.25
        ) {
          musicRef.current.currentTime = videoRef.current.currentTime;
        }
        await musicRef.current.play();
      } catch {
        if (!keepOriginalAudio) {
          videoRef.current.muted = false;
          showModal(
            "Ses Uyarısı",
            "Arka plan müziği başlatılamadı. Video sesi açık bırakıldı.",
          );
        }
      }
    }

    setIsPlaying(true);
  };

  const handleTogglePlayback = () => {
    if (isPlaying) {
      pausePreview();
      return;
    }
    void playPreview();
  };

  const handleStopPlayback = () => {
    pausePreview();
    handleSeek(0);
  };

  const renderFeatureModal = () => {
    if (!activeModalId) return null;

    let content: React.ReactNode = null;
    let title = "";

    switch (activeModalId) {
      case "info":
        title = "📄 Bilgi";
        content = (
          <div className="modal-inner-scroll">
            <section className="risk-modal-content">
              {isAnalyzingWebFile && (
                <p className="risk-summary">Dosya analiz ediliyor...</p>
              )}
              {!isAnalyzingWebFile && webRisk && (
                <>
                  <p className="risk-summary">{webRisk.summary}</p>
                  <p className="risk-calibration">
                    {webRisk.calibrationSummary}
                  </p>
                  <div className="risk-metrics">
                    <div className="risk-metric-item">
                      <span>Profil</span>
                      <strong>{webRisk.profileLabel}</strong>
                    </div>
                    <div className="risk-metric-item">
                      <span>Çözünürlük</span>
                      <strong>{webRisk.resolutionLabel}</strong>
                    </div>
                    <div className="risk-metric-item">
                      <span>Dosya</span>
                      <strong>{formatMB(webRisk.fileSizeMB)}</strong>
                    </div>
                    <div className="risk-metric-item">
                      <span>Tahmini Yük</span>
                      <strong>{formatMB(webRisk.estimatedWorkloadMB)}</strong>
                    </div>
                  </div>
                  {webRisk.reasons.length > 0 && (
                    <div className="risk-reasons">
                      {webRisk.reasons.map((reason) => (
                        <p key={reason}>• {reason}</p>
                      ))}
                    </div>
                  )}
                  <p className="risk-recommendation">
                    {webRisk.recommendation}
                  </p>
                  {webRisk.level === "warning" && (
                    <label className="toggle-row" htmlFor="risk-ack-modal">
                      <input
                        id="risk-ack-modal"
                        type="checkbox"
                        checked={riskAcknowledged}
                        onChange={(e) => setRiskAcknowledged(e.target.checked)}
                      />
                      <span>Devam etmek istiyorum.</span>
                    </label>
                  )}
                </>
              )}
              {!isAnalyzingWebFile && !webRisk && (
                <p>Henüz analiz verisi yok.</p>
              )}
            </section>
          </div>
        );
        break;

      case "audio":
        title = "🔊 Ses Ayarı";
        content = (
          <div className="modal-inner-scroll">
            <div className="slider-block">
              <div className="slider-head">
                <span>Video Sesi</span>
                <span className="value-chip">%{volume}</span>
              </div>
              <input
                type="range"
                min="0"
                max="200"
                value={volume}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setVolume(Number.isFinite(next) ? next : 100);
                }}
              />
            </div>
            <p style={{ marginTop: "15px", fontSize: "0.85rem", opacity: 0.7 }}>
              Videonun orijinal ses seviyesini buradan kontrol edebilirsiniz.
            </p>
          </div>
        );
        break;

      case "music":
        title = "🎵 Müzik";
        content = (
          <div className="modal-inner-scroll">
            <div className="music-picker-row">
              <button
                className="secondary-btn compact-btn"
                onClick={handleSelectMusic}
                type="button"
              >
                Müzik Seç
              </button>
              <button
                className="secondary-btn compact-btn danger-btn"
                onClick={clearMusic}
                type="button"
                disabled={!hasMusicSelection}
              >
                Kaldır
              </button>
            </div>
            {selectedMusicLabel ? (
              <p className="music-file-label is-selected">
                {selectedMusicLabel}
              </p>
            ) : (
              <p className="music-file-label">Müzik seçilmedi</p>
            )}
            <div className="slider-block">
              <div className="slider-head">
                <span>Müzik Sesi</span>
                <span className="value-chip">%{musicVolume}</span>
              </div>
              <input
                type="range"
                min="0"
                max="200"
                value={musicVolume}
                disabled={!hasMusicSelection}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setMusicVolume(Number.isFinite(next) ? next : 70);
                }}
              />
            </div>
            <label
              className={`toggle-row ${!hasMusicSelection ? "is-disabled" : ""}`}
              htmlFor="keep-original-modal"
            >
              <input
                type="checkbox"
                id="keep-original-modal"
                checked={keepOriginalAudio}
                disabled={!hasMusicSelection}
                onChange={(e) => setKeepOriginalAudio(e.target.checked)}
              />
              <span>Video sesini koru</span>
            </label>
          </div>
        );
        break;

      case "trim":
        title = "✂️ Kırpma";
        content = (
          <div className="modal-inner-scroll">
            <div className="subtitle-timing">
              <div>
                <label>Başlangıç (sn)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={getTrimInputValue("start")}
                  onFocus={(e) => startEditingTrim("start", e.currentTarget)}
                  onChange={(e) =>
                    handleTrimDraftChange("start", e.target.value)
                  }
                  onBlur={() => commitTrimDraft("start")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
              <div>
                <label>Bitiş (sn)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={getTrimInputValue("end")}
                  onFocus={(e) => startEditingTrim("end", e.currentTarget)}
                  onChange={(e) => handleTrimDraftChange("end", e.target.value)}
                  onBlur={() => commitTrimDraft("end")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.currentTarget.blur();
                    }
                  }}
                />
              </div>
            </div>
            <p style={{ marginTop: "15px", fontSize: "0.85rem", opacity: 0.7 }}>
              Videonun hangi saniyeler arasını almak istediğinizi girin.
            </p>
          </div>
        );
        break;

      case "subtitle":
        title = "📝 Altyazı";
        content = (
          <div className="modal-inner-scroll">
            <div className="subtitle-list">
              {subtitles.map((sub, index) => (
                <div key={sub.id} className="subtitle-card-minimal">
                  <div className="sub-row">
                    <span className="sub-number">#{index + 1}</span>
                    <input
                      className="minimal-input text-input"
                      placeholder="Metin..."
                      value={sub.text}
                      onChange={(e) =>
                        updateSubtitle(sub.id, "text", e.target.value)
                      }
                    />
                    <button
                      className="delete-icon-btn"
                      onClick={() => removeSubtitle(sub.id)}
                    >
                      ×
                    </button>
                  </div>
                  <div className="sub-row timing-row">
                    <input
                      type="text"
                      inputMode="decimal"
                      className="minimal-input time-input"
                      value={getSubtitleTimeInputValue(sub, "start")}
                      onFocus={(e) =>
                        startEditingSubtitleTime(sub, "start", e.currentTarget)
                      }
                      onChange={(e) =>
                        handleSubtitleTimeDraftChange(
                          sub.id,
                          "start",
                          e.target.value,
                        )
                      }
                      onBlur={() => commitSubtitleTimeDraft(sub, "start")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    <span className="sep">-</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className="minimal-input time-input"
                      value={getSubtitleTimeInputValue(sub, "end")}
                      onFocus={(e) =>
                        startEditingSubtitleTime(sub, "end", e.currentTarget)
                      }
                      onChange={(e) =>
                        handleSubtitleTimeDraftChange(
                          sub.id,
                          "end",
                          e.target.value,
                        )
                      }
                      onBlur={() => commitSubtitleTimeDraft(sub, "end")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.currentTarget.blur();
                        }
                      }}
                    />
                    <span className="unit">sn</span>
                  </div>
                </div>
              ))}
              <button className="add-subtitle-minimal" onClick={addSubtitle}>
                + Yeni Ekle
              </button>
            </div>
          </div>
        );
        break;
    }

    return (
      <div className="modal-overlay feature-modal">
        <div className="modal-content">
          <div className="modal-header">
            <h2>{title}</h2>
            <button className="close-btn" onClick={() => setActiveModalId(null)}>×</button>
          </div>
          {content}
          <button className="modal-confirm-btn" onClick={() => setActiveModalId(null)}>
            Kapat
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="container">
      <header>
        <div className="logo-section">
          <h1>
            Video Editor Pro <span className="badge">Premium</span>
          </h1>
          <p>Her anı ölümsüzleştirin, kendi hikayenizi yaratın</p>
        </div>
      </header>

      <main>
        {!videoPath ? (
          <div className="upload-section">
            <div className="upload-layout">
              <div className="drop-zone" onClick={handleSelectFile}>
                <div className="icon">📂</div>
                <p>Video seçmek için tıklayın...</p>
                <button>Video Seç</button>
              </div>

              {isWeb && (
                <div className="desktop-install-card">
                  <div className="install-card-header">
                    <h3>Bilgisayarına İndir</h3>
                    <span className="install-chip">Masaüstü Önerisi</span>
                  </div>
                  <p className="install-card-text">
                    Büyük video dosyalarında en yüksek performansı
                    bilgisayarınıza kurarak alırsınız.
                  </p>
                  <a
                    className="desktop-download-btn"
                    href={desktopDownloadUrl}
                    download
                  >
                    Windows Kurulum Paketi İndir (.rar)
                  </a>
                  <p className="install-card-subtext">
                    RAR dosyasını indirip çıkarın, içindeki setup.exe ile
                    kurulumu başlatın.
                  </p>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="editor-grid">
            <div className="preview-area">
              <div
                className="video-preview-container"
                style={{ aspectRatio: `${videoAspectRatio}` }}
              >
                <video
                  ref={videoRef}
                  src={isWeb ? videoPath || "" : localVideoSrc}
                  className="main-video-player"
                  playsInline
                  preload="metadata"
                  onLoadedMetadata={handleVideoMetadataLoaded}
                  onTimeUpdate={handleTimeUpdate}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onEnded={() => {
                    setIsPlaying(false);
                    if (musicRef.current) {
                      musicRef.current.pause();
                      musicRef.current.currentTime = 0;
                    }
                  }}
                ></video>
                <audio ref={musicRef} src={musicPreviewSrc} preload="auto" />

                {activeSubtitles.map((sub, idx) => (
                  <div
                    key={sub.id}
                    className="subtitle-overlay"
                    style={{ bottom: `${15 + idx * 10}%` }}
                  >
                    {sub.text}
                  </div>
                ))}

                <div className="preview-controls">
                  <div className="time-info">
                    <span>{currentTime.toFixed(1)}s</span>
                    <span>
                      {videoRef.current?.duration?.toFixed(1) || "0.0"}s
                    </span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max={videoRef.current?.duration || 100}
                    step="0.01" /* Daha hassas kontrol */
                    value={currentTime}
                    onMouseDown={() => setIsSeeking(true)}
                    onMouseUp={() => setIsSeeking(false)}
                    onChange={(e) => handleSeek(Number(e.target.value))}
                  />
                  <div className="action-buttons">
                    <button className="play-btn" onClick={handleTogglePlayback}>
                      {isPlaying ? "⏸ Duraklat" : "▶ Oynat"}
                    </button>
                    <button onClick={handleStopPlayback}>⏹ Durdur</button>
                  </div>
                </div>
              </div>

              {processing && (
                <div className="progress-container">
                  <div className="progress-header">
                    <span>{status}</span>
                    <span>%{progress}</span>
                  </div>
                  <div className="progress-bar">
                    <div
                      className="progress-fill"
                      style={{ width: `${progress}%` }}
                    ></div>
                  </div>
                </div>
              )}
            </div>

            <div className="controls-panel">
              <div className="desktop-only-scroll">
                <div className="scroll-content">
                  {isWeb && webRisk && webRisk.level !== "safe" && (
                    <section
                      className={`control-card web-risk-card risk-${webRisk.level}`}
                    >
                      <div className="card-header">
                        <h3>📊 Bilgi</h3>
                        <p>Dosya işlem durumu.</p>
                      </div>

                      {isAnalyzingWebFile && (
                        <p className="risk-summary">Dosya analiz ediliyor...</p>
                      )}

                      {!isAnalyzingWebFile && webRisk && (
                        <>
                          <p className="risk-summary">{webRisk.summary}</p>
                        </>
                      )}
                    </section>
                  )}

                  <section className="control-card">
                    <div className="card-header">
                      <h3>🔊 Ses Ayarla</h3>
                    </div>

                    <div className="slider-block">
                      <div className="slider-head">
                        <span>Video Sesi</span>
                        <span className="value-chip">%{volume}</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="200"
                        value={volume}
                        onChange={(e) => {
                          const next = Number(e.target.value);
                          setVolume(Number.isFinite(next) ? next : 100);
                        }}
                      />
                    </div>
                  </section>

                  <section className="control-card">
                    <div className="card-header">
                      <h3>🎵 Müzik Ekle</h3>
                    </div>
                    <div className="music-picker-row">
                      <button
                        className="secondary-btn compact-btn"
                        onClick={handleSelectMusic}
                        type="button"
                      >
                        Müzik Seç
                      </button>
                      <button
                        className="secondary-btn compact-btn danger-btn"
                        onClick={clearMusic}
                        type="button"
                        disabled={!hasMusicSelection}
                      >
                        Kaldır
                      </button>
                    </div>
                    {selectedMusicLabel ? (
                      <p className="music-file-label is-selected">
                        {selectedMusicLabel}
                      </p>
                    ) : (
                      <p className="music-file-label">Müzik seçilmedi</p>
                    )}
                    <div className="slider-block">
                      <div className="slider-head">
                        <span>Müzik Sesi</span>
                        <span className="value-chip">%{musicVolume}</span>
                      </div>
                      <input
                        type="range"
                        min="0"
                        max="200"
                        value={musicVolume}
                        disabled={!hasMusicSelection}
                        onChange={(e) => {
                          const next = Number(e.target.value);
                          setMusicVolume(Number.isFinite(next) ? next : 70);
                        }}
                      />
                    </div>
                    <label
                      className={`toggle-row ${!hasMusicSelection ? "is-disabled" : ""}`}
                      htmlFor="keep-original"
                    >
                      <input
                        type="checkbox"
                        id="keep-original"
                        checked={keepOriginalAudio}
                        disabled={!hasMusicSelection}
                        onChange={(e) => setKeepOriginalAudio(e.target.checked)}
                      />
                      <span>Video sesini koru</span>
                    </label>
                  </section>

                  <section className="control-card">
                    <div className="card-header">
                      <h3>✂️ Kırp</h3>
                    </div>
                    <div className="subtitle-timing">
                      <div>
                        <label>Başlangıç (sn)</label>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={getTrimInputValue("start")}
                          onFocus={(e) =>
                            startEditingTrim("start", e.currentTarget)
                          }
                          onChange={(e) =>
                            handleTrimDraftChange("start", e.target.value)
                          }
                          onBlur={() => commitTrimDraft("start")}
                        />
                      </div>
                      <div>
                        <label>Bitiş (sn)</label>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={getTrimInputValue("end")}
                          onFocus={(e) =>
                            startEditingTrim("end", e.currentTarget)
                          }
                          onChange={(e) =>
                            handleTrimDraftChange("end", e.target.value)
                          }
                          onBlur={() => commitTrimDraft("end")}
                        />
                      </div>
                    </div>
                  </section>

                  <section className="control-card">
                    <div className="card-header">
                      <h3>📝 Altyazı</h3>
                    </div>
                    <div className="subtitle-list">
                      {subtitles.map((sub, index) => (
                        <div key={sub.id} className="subtitle-card-minimal">
                          <div className="sub-row">
                            <span className="sub-number">#{index + 1}</span>
                            <input
                              className="minimal-input text-input"
                              placeholder="Metin..."
                              value={sub.text}
                              onChange={(e) =>
                                updateSubtitle(sub.id, "text", e.target.value)
                              }
                            />
                            <button
                              className="delete-icon-btn"
                              onClick={() => removeSubtitle(sub.id)}
                            >
                              ×
                            </button>
                          </div>
                          <div className="sub-row timing-row">
                            <input
                              type="text"
                              inputMode="decimal"
                              className="minimal-input time-input"
                              value={getSubtitleTimeInputValue(sub, "start")}
                              onFocus={(e) =>
                                startEditingSubtitleTime(
                                  sub,
                                  "start",
                                  e.currentTarget,
                                )
                              }
                              onChange={(e) =>
                                handleSubtitleTimeDraftChange(
                                  sub.id,
                                  "start",
                                  e.target.value,
                                )
                              }
                              onBlur={() =>
                                commitSubtitleTimeDraft(sub, "start")
                              }
                            />
                            <span className="sep">-</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              className="minimal-input time-input"
                              value={getSubtitleTimeInputValue(sub, "end")}
                              onFocus={(e) =>
                                startEditingSubtitleTime(
                                  sub,
                                  "end",
                                  e.currentTarget,
                                )
                              }
                              onChange={(e) =>
                                handleSubtitleTimeDraftChange(
                                  sub.id,
                                  "end",
                                  e.target.value,
                                )
                              }
                              onBlur={() => commitSubtitleTimeDraft(sub, "end")}
                            />
                            <span className="unit">sn</span>
                          </div>
                        </div>
                      ))}
                      <button
                        className="add-subtitle-minimal"
                        onClick={addSubtitle}
                      >
                        + Yeni Ekle
                      </button>
                    </div>
                  </section>
                </div>
              </div>

              <div className="mobile-toolbar">
                <button
                  className="toolbar-btn"
                  onClick={() => setActiveModalId("info")}
                >
                  <span className="icon">📄</span>
                  <span className="label">Bilgi</span>
                </button>
                <button
                  className="toolbar-btn"
                  onClick={() => setActiveModalId("audio")}
                >
                  <span className="icon">🔊</span>
                  <span className="label">Ses</span>
                </button>
                <button
                  className="toolbar-btn"
                  onClick={() => setActiveModalId("music")}
                >
                  <span className="icon">🎵</span>
                  <span className="label">Müzik</span>
                </button>
                <button
                  className="toolbar-btn"
                  onClick={() => setActiveModalId("trim")}
                >
                  <span className="icon">✂️</span>
                  <span className="label">Kırp</span>
                </button>
                <button
                  className="toolbar-btn"
                  onClick={() => setActiveModalId("subtitle")}
                >
                  <span className="icon">📝</span>
                  <span className="label">Altyazı</span>
                </button>
              </div>

              <div className="settings-panel">
                <section className="control-card slim-card">
                  <div className="card-header">
                    <h3>⚙️ Çıktı Ayarı</h3>
                  </div>
                  <div className="output-options">
                    <label className="toggle-row">
                      <input
                        type="radio"
                        name="optimize"
                        checked={optimize}
                        onChange={() => setOptimize(true)}
                      />
                      <span>H.264 (Hızlı - Orijinal Boyut)</span>
                    </label>
                    <label className="toggle-row">
                      <input
                        type="radio"
                        name="optimize"
                        checked={!optimize}
                        onChange={() => setOptimize(false)}
                      />
                      <span>H.264 (Kaliteli - Orijinal Boyut)</span>
                    </label>
                  </div>
                </section>
              </div>

              <div className="footer-actions">
                <button
                  className="export-btn"
                  onClick={handleProcessVideo}
                  disabled={processing || exportBlockedByRisk}
                >
                  {exportButtonLabel}
                </button>
                <button
                  className="secondary-btn"
                  onClick={clearSelectedVideo}
                  disabled={processing}
                >
                  Kapat ve Yeni Seç
                </button>
              </div>
            </div>
          </div>
        )}
      </main>

      <footer>
        <div className="footer-content">
          <span>&copy; 2026 Video Editor Pro v2.0</span>
          <a
            href="mailto:ferhat.sengonul@mikrokodturkiye.com.tr"
            className="email"
          >
            ferhat.sengonul@mikrokodturkiye.com.tr
          </a>
        </div>
      </footer>

      {renderFeatureModal()}

      <Modal
        isOpen={isModalOpen}
        title={modalTitle}
        message={modalMessage}
        onClose={() => setIsModalOpen(false)}
      />

      <input
        type="file"
        ref={fileInputRef}
        style={{ display: "none" }}
        accept="video/*"
        onChange={handleWebFileChange}
      />

      <input
        type="file"
        ref={musicInputRef}
        style={{ display: "none" }}
        accept="audio/*"
        onChange={handleWebMusicChange}
      />
    </div>
  );
};

export default App;
