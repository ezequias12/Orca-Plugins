// Orden de sesiones, posición interpolada, historial reciente, texto de barra de estado y revisión.
// Puro, sin I/O: lo prueban los tests.
import type { MediaSession, NowPlayingSnapshot, PlaybackStatus, RecentTrack, RepeatMode } from './model.ts'
import type { MusicBarFormat } from './prefs.ts'

const STATUS_RANK: Record<PlaybackStatus, number> = {
  playing: 0,
  paused: 1,
  stopped: 2,
  unknown: 3,
  closed: 4
}

export const RECENT_MAX = 10

export type RankedSessions = { sessions: MediaSession[]; activeSessionId: string | null }

/**
 * Ordena las sesiones (sonando primero, después pausadas, el resto en su orden) y elige la activa:
 * la preferida si sigue presente, si no la que suena, si no la primera pausada, si no la primera.
 */
export function rankSessions(
  sessions: readonly MediaSession[],
  preferredId: string | null | undefined
): RankedSessions {
  const decorated = sessions.map((session, index) => ({ session, index }))
  decorated.sort(
    (a, b) =>
      STATUS_RANK[a.session.status] - STATUS_RANK[b.session.status] ||
      Number(b.session.id === preferredId) - Number(a.session.id === preferredId) ||
      a.index - b.index
  )
  const sorted = decorated.map((entry) => entry.session)
  const active =
    (preferredId ? sorted.find((session) => session.id === preferredId) : undefined) ??
    sorted.find((session) => session.status === 'playing') ??
    sorted.find((session) => session.status === 'paused') ??
    sorted[0] ??
    null
  return { sessions: sorted, activeSessionId: active?.id ?? null }
}

/** Posición actual estimada: si está sonando, avanza desde la última medición de Windows. */
export function interpolatePosition(session: MediaSession, nowMs: number): number {
  const { positionSec, durationSec, lastUpdatedMs } = session.timeline
  let pos = Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0
  if (session.status === 'playing' && lastUpdatedMs > 0 && Number.isFinite(nowMs)) {
    pos += Math.max(0, nowMs - lastUpdatedMs) / 1000
  }
  if (Number.isFinite(durationSec) && durationSec > 0) pos = Math.min(pos, durationSec)
  return Math.max(0, pos)
}

/** Siguiente modo de repetición al tocar el botón. */
export function nextRepeatMode(current: RepeatMode | null | undefined): RepeatMode {
  if (current === 'list') return 'track'
  if (current === 'track') return 'none'
  return 'list'
}

/** Registra una pista vista en la lista en memoria "Escuchado recién", sin duplicar la más reciente. */
export function pushRecentTrack(
  list: readonly RecentTrack[],
  session: MediaSession | null | undefined,
  nowMs: number,
  max = RECENT_MAX
): RecentTrack[] {
  if (!session || !session.title.trim()) return [...list]
  const key = `${session.title.trim().toLowerCase()}|${session.artist.trim().toLowerCase()}`
  if (list[0]?.key === key) return [...list]
  const entry: RecentTrack = {
    key,
    title: session.title.trim(),
    artist: session.artist.trim(),
    appLabel: session.app.label,
    appAccent: session.app.accent,
    seenAt: nowMs
  }
  const rest = list.filter((item) => item.key !== key)
  return [entry, ...rest].slice(0, max)
}

export type StatusBarText = { text: string; icon: 'play' | 'pause'; tooltip: string }

/** Texto corto para la barra de estado de música (`Título · Artista` o `Solo título`, <= 64 chars). */
export function formatStatusBar(
  session: MediaSession | null | undefined,
  format: MusicBarFormat = 'title-artist'
): StatusBarText {
  const icon = session?.status === 'playing' ? 'pause' : 'play'
  if (!session) return { text: '', icon, tooltip: 'Centro de Control' }
  const parts = format === 'title' ? [session.title].filter(Boolean) : [session.title, session.artist].filter(Boolean)
  const head = parts.length ? parts.join(' · ') : session.app.label
  const tooltipParts = [...new Set([session.title, session.artist, session.album, session.app.label].filter(Boolean))]
  return {
    text: truncate(head, 38),
    icon,
    tooltip: truncate(tooltipParts.join(' · ') || 'Centro de Control', 250)
  }
}

/**
 * Revisión determinista del snapshot, sin `updatedAt`, sin `lastUpdatedMs` y sin la posición
 * cruda: el tick normal de cada segundo no cuenta como cambio (el panel interpola solo), y un
 * sondeo repetido sin novedades no vuelve a dibujar.
 */
export function snapshotRevision(snapshot: NowPlayingSnapshot): string {
  const data = {
    active: snapshot.activeSessionId,
    problem: snapshot.problem,
    prefs: snapshot.prefs,
    recent: snapshot.recent.map((item) => item.key),
    sessions: snapshot.sessions.map((session) => [
      session.id,
      session.appId,
      session.title,
      session.artist,
      session.album,
      session.status,
      Math.round(session.timeline.durationSec),
      session.capabilities.canPlay ? 1 : 0,
      session.capabilities.canPause ? 1 : 0,
      session.capabilities.canNext ? 1 : 0,
      session.capabilities.canPrevious ? 1 : 0,
      session.capabilities.canSeek ? 1 : 0,
      session.capabilities.canShuffle ? 1 : 0,
      session.capabilities.canRepeat ? 1 : 0,
      session.capabilities.canVolume ? 1 : 0,
      session.shuffleActive ?? null,
      session.repeatMode ?? null,
      session.volume ?? null,
      session.muted ?? null,
      session.thumbnail ? `${session.thumbnail.length}:${session.thumbnail.slice(0, 24)}` : ''
    ])
  }
  return JSON.stringify(data)
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}
