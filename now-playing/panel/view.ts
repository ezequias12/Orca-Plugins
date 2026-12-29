// Funciones puras de formato y datos de ejemplo para el panel. Sin DOM, para poder probarlo.
import { resolveApp } from '../src/core/apps.ts'
import {
  DEFAULT_PREFS,
  type MediaSession,
  type NowPlayingSnapshot,
  type PlaybackStatus,
  type RecentTrack
} from '../src/core/model.ts'
import { defaultPrefs, type ControlCenterPrefs } from '../src/core/prefs.ts'
import { computeHealth } from '../src/system/metrics.ts'
import type { HistorySample, ProcessGroup, SystemSnapshot } from '../src/system/model.ts'

export const STATUS_LABEL: Record<PlaybackStatus, string> = {
  playing: 'Sonando',
  paused: 'Pausado',
  stopped: 'Detenido',
  closed: 'Cerrado',
  unknown: ''
}

export type MetricDetailId = 'cpu' | 'memory' | 'gpu' | 'network' | 'disk' | 'processes'

/** Segundos a reloj: `0:42`, `12:05`, `1:02:33`. Negativo o NaN cae a `0:00`. */
export function formatClock(sec: number): string {
  const total = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  const two = (value: number): string => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${minutes}:${two(seconds)}`
}

/** Fracción de la pista ya reproducida, entre 0 y 1; sin duración conocida es 0. */
export function progressRatio(positionSec: number, durationSec: number): number {
  if (!Number.isFinite(positionSec) || !Number.isFinite(durationSec) || durationSec <= 0) return 0
  return Math.min(1, Math.max(0, positionSec / durationSec))
}

/** `Artista · Álbum`, con lo que haya. */
export function secondaryLine(session: MediaSession): string {
  return [session.artist, session.album].filter(Boolean).join(' · ')
}

/** La sesión activa del snapshot, o null si no hay nada sonando. */
export function activeOf(snapshot: NowPlayingSnapshot): MediaSession | null {
  return snapshot.sessions.find((session) => session.id === snapshot.activeSessionId) ?? snapshot.sessions[0] ?? null
}

/** Hace cuántos segundos fue un punto del historial (`ahora`, `hace 12 s`). */
export function formatAgo(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  return s <= 1 ? 'ahora' : `hace ${s} s`
}

/** Tiempo relativo corto para la lista "Escuchado recién" (`ahora`, `4 min`, `1 h`). */
export function formatRecentAgo(seenAt: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - seenAt) / 1000))
  if (diffSec < 45) return 'ahora'
  const min = Math.round(diffSec / 60)
  if (min < 60) return `${min} min`
  const hours = Math.round(min / 60)
  return `${hours} h`
}

/** Ejemplo realista de música para `?demo=1` (sin datos personales). */
export function demoSnapshot(options: { empty?: boolean; thumbnail?: string | null } = {}): NowPlayingSnapshot {
  const now = Date.now()
  const recent: RecentTrack[] = [
    {
      key: 'midnight city|m83',
      title: 'Midnight City',
      artist: 'M83',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 15_000
    },
    {
      key: 'nightcall|kavinsky',
      title: 'Nightcall',
      artist: 'Kavinsky',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 260_000
    },
    {
      key: 'resonance|home',
      title: 'Resonance',
      artist: 'HOME',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 510_000
    },
    {
      key: 'a real hero|college & electric youth',
      title: 'A Real Hero',
      artist: 'College & Electric Youth',
      appLabel: 'Chrome',
      appAccent: '#4285f4',
      seenAt: now - 820_000
    },
    {
      key: 'sunset|the midnight',
      title: 'Sunset',
      artist: 'The Midnight',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 1_140_000
    },
    {
      key: 'days of thunder|the midnight',
      title: 'Days of Thunder',
      artist: 'The Midnight',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 1_480_000
    },
    {
      key: 'tech noir|gunship',
      title: 'Tech Noir',
      artist: 'GUNSHIP',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 1_860_000
    },
    {
      key: 'turbo killer|carpenter brut',
      title: 'Turbo Killer',
      artist: 'Carpenter Brut',
      appLabel: 'Chrome',
      appAccent: '#4285f4',
      seenAt: now - 2_250_000
    },
    {
      key: 'vampires|the midnight',
      title: 'Vampires',
      artist: 'The Midnight',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 2_640_000
    },
    {
      key: 'odyssey|home',
      title: 'Odyssey',
      artist: 'HOME',
      appLabel: 'Spotify',
      appAccent: '#1db954',
      seenAt: now - 3_120_000
    }
  ]

  if (options.empty) {
    return {
      sessions: [],
      activeSessionId: null,
      recent,
      prefs: { ...DEFAULT_PREFS },
      problem: null,
      updatedAt: now
    }
  }

  const spotify: MediaSession = {
    id: 'spotify-demo',
    appId: 'SpotifyAB.SpotifyMusic_8wekyb3d8bbwe!App',
    app: resolveApp('SpotifyAB.SpotifyMusic_8wekyb3d8bbwe!App'),
    title: 'Midnight City',
    artist: 'M83',
    album: "Hurry Up, We're Dreaming",
    status: 'playing',
    timeline: { positionSec: 84, durationSec: 243, lastUpdatedMs: now },
    capabilities: {
      canPlay: true,
      canPause: true,
      canNext: true,
      canPrevious: true,
      canSeek: true,
      canShuffle: true,
      canRepeat: true,
      canVolume: true
    },
    shuffleActive: true,
    repeatMode: 'list',
    volume: 0.7,
    muted: false,
    thumbnail: options.thumbnail ?? null
  }
  const chrome: MediaSession = {
    id: 'chrome-demo',
    appId: 'Chrome',
    app: resolveApp('Chrome'),
    title: 'Lofi Coding Session',
    artist: 'Radio Sintética',
    album: '',
    status: 'paused',
    timeline: { positionSec: 1250, durationSec: 3723, lastUpdatedMs: now },
    capabilities: {
      canPlay: true,
      canPause: true,
      canNext: true,
      canPrevious: false,
      canSeek: true,
      canShuffle: false,
      canRepeat: false,
      canVolume: true
    },
    shuffleActive: null,
    repeatMode: null,
    volume: 0.35,
    muted: false,
    thumbnail: null
  }
  return {
    sessions: [spotify, chrome],
    activeSessionId: spotify.id,
    recent,
    prefs: { ...DEFAULT_PREFS },
    problem: null,
    updatedAt: now
  }
}

/** Ejemplo realista de sistema para `?demo=1` (sin datos personales). */
export function demoSystemSnapshot(options: { gpu?: boolean | 'integrated'; cores?: number } = {}): SystemSnapshot {
  const now = Date.now()
  const includeGpu = options.gpu !== false
  const integratedGpu = options.gpu === 'integrated'
  const history: HistorySample[] = []
  const count = 60
  for (let i = 0; i < count; i += 1) {
    const t = i / (count - 1)
    const ts = now - (count - 1 - i) * 1000
    const cpu = Math.round((28 + Math.sin(i * 0.28) * 11 + Math.cos(i * 0.13) * 6 + (i > 42 ? 7 : 0)) * 10) / 10
    const mem = Math.round((64 + t * 4 + Math.sin(i * 0.08) * 1.2) * 10) / 10
    const gpu = includeGpu ? Math.round((16 + Math.sin(i * 0.22 + 1) * 9 + (i > 35 && i < 48 ? 14 : 0)) * 10) / 10 : null
    const netRx = Math.max(40_000, Math.round((1_400_000 + Math.sin(i * 0.35) * 900_000 + (i % 13 === 0 ? 1_800_000 : 0))))
    const netTx = Math.max(15_000, Math.round((260_000 + Math.cos(i * 0.29) * 140_000)))
    const diskRead = Math.max(0, Math.round((4_200_000 + Math.sin(i * 0.4) * 3_500_000 + (i % 17 === 0 ? 9_000_000 : 0))))
    const diskWrite = Math.max(0, Math.round((1_800_000 + Math.cos(i * 0.31) * 1_400_000)))
    history.push({ ts, cpu, mem, gpu, netRx, netTx, diskRead, diskWrite })
  }

  const last = history[history.length - 1]!
  const baseCores = [42, 31, 58, 24, 36, 47, 19, 29, 51, 33, 27, 44]
  const coreCount = Math.max(1, Math.min(32, Math.round(options.cores ?? baseCores.length)))
  const cores = Array.from({ length: coreCount }, (_, i) => baseCores[i % baseCores.length]!)
  const totalMem = 16 * 1024 ** 3
  const usedMem = Math.round(totalMem * ((last.mem ?? 68) / 100))

  const procs: ProcessGroup[] = [
    { name: 'Code', cpu: 11.4, memBytes: 1_480 * 1024 ** 2, count: 8 },
    { name: 'Orca', cpu: 8.2, memBytes: 940 * 1024 ** 2, count: 5 },
    { name: 'node', cpu: 6.7, memBytes: 620 * 1024 ** 2, count: 4 },
    { name: 'Chrome', cpu: 4.9, memBytes: 1_920 * 1024 ** 2, count: 12 },
    { name: 'Spotify', cpu: 1.8, memBytes: 340 * 1024 ** 2, count: 4 },
    { name: 'dwm', cpu: 1.4, memBytes: 135 * 1024 ** 2, count: 1 },
    { name: 'explorer', cpu: 0.8, memBytes: 112 * 1024 ** 2, count: 1 },
    { name: 'WindowsTerminal', cpu: 0.6, memBytes: 96 * 1024 ** 2, count: 2 },
    { name: 'git', cpu: 0.4, memBytes: 42 * 1024 ** 2, count: 1 },
    { name: 'SearchHost', cpu: 0.2, memBytes: 88 * 1024 ** 2, count: 1 }
  ]

  const byCpu = procs.slice().sort((a, b) => b.cpu - a.cpu)
  const byMem = procs.slice().sort((a, b) => b.memBytes - a.memBytes)

  return {
    cpu: { total: last.cpu ?? 37, cores, count: cores.length },
    memory: { usedBytes: usedMem, totalBytes: totalMem, percent: last.mem ?? 68 },
    gpu: includeGpu
      ? integratedGpu
        ? {
            name: 'Qualcomm Adreno X1-85 GPU',
            util: last.gpu ?? 22,
            memUsedBytes: Math.round(420 * 1024 ** 2),
            memTotalBytes: null,
            memKind: 'shared',
            sharedLimitBytes: 8 * 1024 ** 3,
            tempC: null,
            source: 'generic-d3dkmt'
          }
        : {
            name: 'NVIDIA GeForce GTX 1650 SUPER',
            util: last.gpu ?? 22,
            memUsedBytes: Math.round(1.4 * 1024 ** 3),
            memTotalBytes: 4 * 1024 ** 3,
            memKind: 'dedicated',
            sharedLimitBytes: null,
            tempC: 48,
            source: 'nvml'
          }
      : null,
    network: { rxBps: last.netRx ?? 1_800_000, txBps: last.netTx ?? 240_000, ifCount: 1 },
    disk: {
      readBps: last.diskRead ?? 5_200_000,
      writeBps: last.diskWrite ?? 1_900_000,
      drives: 2,
      space: {
        mount: 'C:',
        usedBytes: Math.round(312 * 1024 ** 3),
        totalBytes: Math.round(476 * 1024 ** 3),
        percent: 65.5
      }
    },
    processesByCpu: byCpu,
    processesByMem: byMem,
    hasProcesses: true,
    support: {
      gpu: includeGpu ? 'available' : 'unsupported',
      network: 'available',
      diskIo: 'available',
      processes: 'available'
    },
    fallbackNotice: null,
    health: computeHealth(last.cpu ?? 37, last.mem ?? 68),
    history,
    paused: false,
    intervalSec: 2,
    updatedAt: now
  }
}

export function demoPrefs(): ControlCenterPrefs {
  return defaultPrefs()
}
