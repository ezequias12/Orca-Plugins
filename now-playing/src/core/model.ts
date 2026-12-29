// Modelo puro de música para el Centro de Control. Ningún archivo de core/ toca disco, procesos ni Orca.
import type { MusicPrefs } from './prefs.ts'

export type PlaybackStatus = 'playing' | 'paused' | 'stopped' | 'closed' | 'unknown'
export type RepeatMode = 'none' | 'list' | 'track'

export type MediaCapabilities = {
  canPlay: boolean
  canPause: boolean
  canNext: boolean
  canPrevious: boolean
  canSeek: boolean
  canShuffle?: boolean
  canRepeat?: boolean
  /** true si el puente nativo puede leer y fijar el volumen de la app en el mezclador de Windows. */
  canVolume?: boolean
}

export type MediaTimeline = {
  positionSec: number
  /** 0 cuando la app no informa duración (radio en vivo, etc.). */
  durationSec: number
  /** Cuándo midió Windows esa posición (epoch ms); 0 si no se sabe. */
  lastUpdatedMs: number
}

export type AppInfo = {
  id: string
  label: string
  accent: string
}

export type MediaSession = {
  id: string
  appId: string
  app: AppInfo
  title: string
  artist: string
  album: string
  status: PlaybackStatus
  timeline: MediaTimeline
  capabilities: MediaCapabilities
  /** null si la app no informa aleatorio. */
  shuffleActive?: boolean | null
  /** null si la app no informa modo de repetición. */
  repeatMode?: RepeatMode | null
  /** Volumen de la app en el mezclador de Windows (0..1), o null si no se puede leer. */
  volume?: number | null
  /** Estado de silencio del mezclador de Windows para la app. */
  muted?: boolean
  /** URL de datos `data:image/...;base64,` o null cuando la app no da carátula. */
  thumbnail: string | null
}

/** Pista vista en esta sesión de Orca (solo en memoria e informativa). */
export type RecentTrack = {
  key: string
  title: string
  artist: string
  appLabel: string
  appAccent: string
  seenAt: number
}

export type NowPlayingPrefs = MusicPrefs

export const DEFAULT_PREFS: NowPlayingPrefs = {
  showInPanel: true,
  showInStatusBar: true,
  statusBarFormat: 'title-artist'
}

export type NowPlayingSnapshot = {
  sessions: MediaSession[]
  activeSessionId: string | null
  recent: RecentTrack[]
  prefs: NowPlayingPrefs
  /** Problema visible para la persona (ej. no-Windows), o null. */
  problem: string | null
  updatedAt: number
}

export type ControlAction =
  | 'toggle'
  | 'play'
  | 'pause'
  | 'next'
  | 'previous'
  | 'seek'
  | 'shuffle'
  | 'repeat'
  | 'volume'
  | 'mute'

export type ControlInput = {
  sessionId?: string | null
  action: ControlAction
  positionSec?: number
  shuffle?: boolean
  repeatMode?: RepeatMode
  /** 0..1 para `action: 'volume'`; un valor > 0 quita el silencio. */
  volume?: number
  /** Para `action: 'mute'`. */
  muted?: boolean
}

export type ControlOutput = { ok: boolean; error?: string }

export type WatchInput = { rev: string | null }
/** `snapshot` es null si no cambió nada desde `rev`. */
export type WatchOutput = { rev: string; snapshot: NowPlayingSnapshot | null }
