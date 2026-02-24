type Primitive = string | number | boolean | null

type JsonLike =
  | Primitive
  | JsonLike[]
  | {
      [key: string]: JsonLike
    }

const LOG_ENDPOINT = './api/log.php'
const SESSION_KEY = 'video_edit_telemetry_session_id'

const clampString = (value: string, max = 1000): string =>
  value.length > max ? `${value.slice(0, max)}...(truncated)` : value

const toSafeJsonLike = (value: unknown, depth = 0): JsonLike => {
  if (depth > 4) return '[max-depth]'
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return clampString(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value

  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => toSafeJsonLike(item, depth + 1))
  }

  if (typeof value === 'object') {
    const out: Record<string, JsonLike> = {}
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 60)
    for (const [key, entryValue] of entries) {
      out[key] = toSafeJsonLike(entryValue, depth + 1)
    }
    return out
  }

  return clampString(String(value))
}

const generateSessionId = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch {
    // Fallback below.
  }

  return `session-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
}

const getSessionId = (): string => {
  if (typeof window === 'undefined') return 'server'
  try {
    const existing = window.sessionStorage.getItem(SESSION_KEY)
    if (existing) return existing

    const next = generateSessionId()
    window.sessionStorage.setItem(SESSION_KEY, next)
    return next
  } catch {
    return generateSessionId()
  }
}

const collectClientSnapshot = (): Record<string, JsonLike> => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { environment: 'unknown' }
  }

  const nav = navigator as Navigator & {
    deviceMemory?: number
    connection?: {
      effectiveType?: string
      downlink?: number
      rtt?: number
      saveData?: boolean
    }
    userAgentData?: {
      platform?: string
      mobile?: boolean
      brands?: Array<{ brand: string; version: string }>
    }
  }

  return {
    page: {
      href: window.location.href,
      origin: window.location.origin,
      path: window.location.pathname,
      search: window.location.search,
      referrer: document.referrer
    },
    locale: {
      language: navigator.language,
      languages: navigator.languages,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
    },
    userAgent: {
      raw: navigator.userAgent,
      platform: navigator.platform,
      userAgentData: nav.userAgentData || null
    },
    hardware: {
      deviceMemory: nav.deviceMemory ?? null,
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      maxTouchPoints: navigator.maxTouchPoints ?? null
    },
    network: {
      onLine: navigator.onLine,
      connection: nav.connection
        ? {
            effectiveType: nav.connection.effectiveType ?? null,
            downlink: nav.connection.downlink ?? null,
            rtt: nav.connection.rtt ?? null,
            saveData: nav.connection.saveData ?? null
          }
        : null
    },
    display: {
      screenWidth: window.screen?.width ?? null,
      screenHeight: window.screen?.height ?? null,
      availWidth: window.screen?.availWidth ?? null,
      availHeight: window.screen?.availHeight ?? null,
      colorDepth: window.screen?.colorDepth ?? null,
      pixelDepth: window.screen?.pixelDepth ?? null,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio
    },
    browserFlags: {
      cookieEnabled: navigator.cookieEnabled,
      doNotTrack: navigator.doNotTrack
    }
  }
}

export const logClientEvent = async (
  event: string,
  payload: Record<string, unknown> = {}
): Promise<void> => {
  if (typeof window === 'undefined') return

  const body = {
    event: clampString(event, 120),
    sessionId: getSessionId(),
    clientTs: new Date().toISOString(),
    snapshot: toSafeJsonLike(collectClientSnapshot()),
    payload: toSafeJsonLike(payload)
  }

  const serialized = JSON.stringify(body)
  const endpoint = new URL(LOG_ENDPOINT, window.location.href).toString()

  try {
    if (typeof navigator.sendBeacon === 'function') {
      const ok = navigator.sendBeacon(endpoint, new Blob([serialized], { type: 'application/json' }))
      if (ok) return
    }

    await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: serialized,
      keepalive: true,
      cache: 'no-store'
    })
  } catch {
    // No-op: telemetry failures must never break the app flow.
  }
}

