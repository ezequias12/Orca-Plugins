// Reparto del alto del panel entre música y sistema según el divisor. Puro, sin DOM.
import { resolvePanelModes, type ControlCenterPrefs, type LayoutPrefs } from './prefs.ts'

/** Alto mínimo de la música detallada; por debajo encaja en la fila compacta. */
export const MUSIC_DETAIL_MIN = 156
/** Al arrastrar, por debajo de este alto encaja en compacta en vez de quedarse en el mínimo. */
export const MUSIC_SNAP = 116
/** Alto mínimo del sistema compacto (una fila de cuatro mosaicos). */
export const SYSTEM_MIN = 100
/** Desde este alto el sistema muestra las tarjetas completas. */
export const SYSTEM_DETAIL_MIN = 330

type Mode = 'hidden' | 'compact' | 'detailed'
export type ZoneLayout = {
  musicMode: Mode
  systemMode: Mode
  /** Alto fijo de la música en px, o null cuando lo define su contenido o el espacio restante. */
  musicPx: number | null
}

export function resolveZones(prefs: ControlCenterPrefs, height: number, hasDetailOpen = false): ZoneLayout {
  const base = resolvePanelModes(prefs, hasDetailOpen)
  if (!prefs.music.showInPanel || !prefs.system.showInPanel || prefs.layout.focus !== 'music') {
    return { ...base, musicPx: null }
  }
  // Un detalle de métrica abierto necesita el alto del sistema detallado.
  const systemMin = hasDetailOpen ? SYSTEM_DETAIL_MIN : SYSTEM_MIN
  const room = height - systemMin
  if (room < MUSIC_DETAIL_MIN) return { musicMode: 'compact', systemMode: 'detailed', musicPx: null }
  const musicPx = Math.round(Math.min(room, Math.max(MUSIC_DETAIL_MIN, prefs.layout.split * height)))
  return {
    musicMode: 'detailed',
    systemMode: height - musicPx >= SYSTEM_DETAIL_MIN ? 'detailed' : 'compact',
    musicPx
  }
}

/** Traduce la posición arrastrada (alto deseado para la música) a preferencias de layout. */
export function layoutFromDrag(desiredPx: number, height: number, current: LayoutPrefs): LayoutPrefs {
  if (height <= 0) return current
  if (desiredPx < MUSIC_SNAP) return { focus: 'system', split: current.split }
  const px = Math.min(height - SYSTEM_MIN, Math.max(MUSIC_DETAIL_MIN, desiredPx))
  return { focus: 'music', split: clampSplit(px / height) }
}

/** Reparto que deja al sistema en compacto (botón «Achicar sistema»). */
export function splitForCompactSystem(height: number, current: number): number {
  if (height <= 0) return current
  return clampSplit(Math.max(current, 1 - Math.min(0.3, (SYSTEM_DETAIL_MIN - 30) / height)))
}

function clampSplit(value: number): number {
  return Math.round(Math.min(0.95, Math.max(0.05, value)) * 10_000) / 10_000
}
