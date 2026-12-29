// Preferencias versionadas del Centro de Control, con validación estricta y migración desde prefs-v1.
// Puro, sin I/O ni dependencias externas.

export type ThemeId = 'orca' | 'macos-dark' | 'macos-light' | 'vercel' | 'opencode'
export type GraphStyle = 'area' | 'line' | 'bars'
export type GraphColorMode = 'metric' | 'accent' | 'usage'
export type DensityMode = 'compact' | 'comfortable'
export type LayoutFocus = 'system' | 'music'
export type SystemIntervalSec = 1 | 2 | 5
export type MusicBarFormat = 'title-artist' | 'title'

export type SystemCardsPrefs = {
  cpu: boolean
  memory: boolean
  gpu: boolean
  network: boolean
  disk: boolean
  processes: boolean
}

export type SystemBarMetricsPrefs = {
  cpu: boolean
  ram: boolean
  gpu: boolean
  net: boolean
}

export type MusicPrefs = {
  showInPanel: boolean
  showInStatusBar: boolean
  statusBarFormat: MusicBarFormat
}

export type SystemPrefs = {
  showInPanel: boolean
  showInStatusBar: boolean
  intervalSec: SystemIntervalSec
  cards: SystemCardsPrefs
  statusBarMetrics: SystemBarMetricsPrefs
}

export type AppearancePrefs = {
  theme: ThemeId
  graphStyle: GraphStyle
  graphColor: GraphColorMode
  density: DensityMode
  coverBackdrop: boolean
}

export type LayoutPrefs = {
  /** Qué sección se muestra detallada cuando ambas están visibles; la otra pasa a compacta. */
  focus: LayoutFocus
  /** Fracción del alto para la música cuando `focus` es 'music' (posición del divisor). */
  split: number
}

export type ControlCenterPrefs = {
  version: 2
  appearance: AppearancePrefs
  layout: LayoutPrefs
  music: MusicPrefs
  system: SystemPrefs
}

export type PartialControlCenterPrefs = {
  appearance?: Partial<AppearancePrefs>
  layout?: Partial<LayoutPrefs>
  music?: Partial<MusicPrefs>
  system?: {
    showInPanel?: boolean
    showInStatusBar?: boolean
    intervalSec?: SystemIntervalSec
    cards?: Partial<SystemCardsPrefs>
    statusBarMetrics?: Partial<SystemBarMetricsPrefs>
  }
}

export const PREFS_KEY_V2 = 'prefs-v2'
export const PREFS_KEY_V1 = 'prefs-v1'

export const VALID_THEMES: ReadonlySet<ThemeId> = new Set(['orca', 'macos-dark', 'macos-light', 'vercel', 'opencode'])
const VALID_GRAPH_STYLES: ReadonlySet<GraphStyle> = new Set(['area', 'line', 'bars'])
const VALID_GRAPH_COLORS: ReadonlySet<GraphColorMode> = new Set(['metric', 'accent', 'usage'])
const VALID_DENSITIES: ReadonlySet<DensityMode> = new Set(['compact', 'comfortable'])
const VALID_FOCUSES: ReadonlySet<LayoutFocus> = new Set(['system', 'music'])
const VALID_INTERVALS: ReadonlySet<SystemIntervalSec> = new Set([1, 2, 5])
const VALID_MUSIC_FORMATS: ReadonlySet<MusicBarFormat> = new Set(['title-artist', 'title'])

export function defaultPrefs(): ControlCenterPrefs {
  return {
    version: 2,
    appearance: {
      theme: 'macos-dark',
      graphStyle: 'area',
      graphColor: 'metric',
      density: 'compact',
      coverBackdrop: true
    },
    layout: {
      focus: 'system',
      split: 0.6
    },
    music: {
      showInPanel: true,
      showInStatusBar: true,
      statusBarFormat: 'title-artist'
    },
    system: {
      showInPanel: true,
      showInStatusBar: true,
      intervalSec: 2,
      cards: {
        cpu: true,
        memory: true,
        gpu: true,
        network: true,
        disk: true,
        processes: true
      },
      statusBarMetrics: {
        cpu: true,
        ram: true,
        gpu: false,
        net: false
      }
    }
  }
}

export const DEFAULT_CONTROL_PREFS: ControlCenterPrefs = defaultPrefs()

export function clonePrefs(prefs: ControlCenterPrefs): ControlCenterPrefs {
  return {
    version: 2,
    appearance: { ...prefs.appearance },
    layout: { ...prefs.layout },
    music: { ...prefs.music },
    system: {
      ...prefs.system,
      cards: { ...prefs.system.cards },
      statusBarMetrics: { ...prefs.system.statusBarMetrics }
    }
  }
}

export function isValidTheme(value: unknown): value is ThemeId {
  return typeof value === 'string' && VALID_THEMES.has(value as ThemeId)
}

/**
 * Parsea preferencias guardadas (v2 o migración desde v1).
 * Si el valor no es un objeto plano, devuelve null. Campos inválidos caen a los valores por defecto.
 */
export function parseStoredPrefs(saved: unknown): ControlCenterPrefs | null {
  if (!isPlainObject(saved)) return null
  const base = defaultPrefs()
  const looksV2 =
    saved.version === 2 ||
    isPlainObject(saved.appearance) ||
    isPlainObject(saved.layout) ||
    isPlainObject(saved.music) ||
    isPlainObject(saved.system)
  if (!looksV2) {
    // Migración desde prefs-v1 ({ showStatusBar, compact }):
    // conserva la elección de la barra de música y mantiene la música compacta (focus = 'system').
    if (typeof saved.showStatusBar === 'boolean') {
      base.music.showInStatusBar = saved.showStatusBar
    }
    if (saved.compact === true) {
      base.layout.focus = 'system'
    }
    return base
  }
  return mergePrefs(base, saved)
}

/**
 * Combina un parche parcial (posiblemente sin validar) sobre las preferencias actuales.
 * Ignora tipos inválidos en lugar de fallar o corromper el estado.
 */
export function mergePrefs(current: ControlCenterPrefs, input: unknown): ControlCenterPrefs {
  const next = clonePrefs(current)
  if (!isPlainObject(input)) return next

  // Compatibilidad con parches v1 simples en llamadas heredadas.
  if (typeof input.showStatusBar === 'boolean' && !isPlainObject(input.music)) {
    next.music.showInStatusBar = input.showStatusBar
  }
  if (input.compact === true && !isPlainObject(input.layout)) {
    next.layout.focus = 'system'
  }

  if (isPlainObject(input.appearance)) {
    const a = input.appearance
    if (isValidTheme(a.theme)) next.appearance.theme = a.theme
    if (typeof a.graphStyle === 'string' && VALID_GRAPH_STYLES.has(a.graphStyle as GraphStyle)) {
      next.appearance.graphStyle = a.graphStyle as GraphStyle
    }
    if (typeof a.graphColor === 'string' && VALID_GRAPH_COLORS.has(a.graphColor as GraphColorMode)) {
      next.appearance.graphColor = a.graphColor as GraphColorMode
    }
    if (typeof a.density === 'string' && VALID_DENSITIES.has(a.density as DensityMode)) {
      next.appearance.density = a.density as DensityMode
    }
    if (typeof a.coverBackdrop === 'boolean') next.appearance.coverBackdrop = a.coverBackdrop
  }

  if (isPlainObject(input.layout)) {
    const l = input.layout
    if (typeof l.focus === 'string' && VALID_FOCUSES.has(l.focus as LayoutFocus)) {
      next.layout.focus = l.focus as LayoutFocus
    }
    if (typeof l.split === 'number' && Number.isFinite(l.split)) {
      next.layout.split = Math.min(0.95, Math.max(0.05, l.split))
    }
  }

  if (isPlainObject(input.music)) {
    const m = input.music
    if (typeof m.showInPanel === 'boolean') next.music.showInPanel = m.showInPanel
    if (typeof m.showInStatusBar === 'boolean') next.music.showInStatusBar = m.showInStatusBar
    if (typeof m.statusBarFormat === 'string' && VALID_MUSIC_FORMATS.has(m.statusBarFormat as MusicBarFormat)) {
      next.music.statusBarFormat = m.statusBarFormat as MusicBarFormat
    }
  }

  if (isPlainObject(input.system)) {
    const s = input.system
    if (typeof s.showInPanel === 'boolean') next.system.showInPanel = s.showInPanel
    if (typeof s.showInStatusBar === 'boolean') next.system.showInStatusBar = s.showInStatusBar
    if (typeof s.intervalSec === 'number' && VALID_INTERVALS.has(s.intervalSec as SystemIntervalSec)) {
      next.system.intervalSec = s.intervalSec as SystemIntervalSec
    }
    if (isPlainObject(s.cards)) {
      const c = s.cards
      if (typeof c.cpu === 'boolean') next.system.cards.cpu = c.cpu
      if (typeof c.memory === 'boolean') next.system.cards.memory = c.memory
      if (typeof c.gpu === 'boolean') next.system.cards.gpu = c.gpu
      if (typeof c.network === 'boolean') next.system.cards.network = c.network
      if (typeof c.disk === 'boolean') next.system.cards.disk = c.disk
      if (typeof c.processes === 'boolean') next.system.cards.processes = c.processes
    }
    if (isPlainObject(s.statusBarMetrics)) {
      const bm = s.statusBarMetrics
      if (typeof bm.cpu === 'boolean') next.system.statusBarMetrics.cpu = bm.cpu
      if (typeof bm.ram === 'boolean') next.system.statusBarMetrics.ram = bm.ram
      if (typeof bm.gpu === 'boolean') next.system.statusBarMetrics.gpu = bm.gpu
      if (typeof bm.net === 'boolean') next.system.statusBarMetrics.net = bm.net
    }
  }

  return next
}

/**
 * Calcula qué tamaño efectivo tiene cada sección en el panel (exclusión mutua cuando ambas están visibles).
 */
export function resolvePanelModes(prefs: ControlCenterPrefs, hasDetailOpen = false): {
  musicMode: 'hidden' | 'compact' | 'detailed'
  systemMode: 'hidden' | 'compact' | 'detailed'
} {
  const showMusic = prefs.music.showInPanel
  const showSystem = prefs.system.showInPanel
  if (!showMusic && !showSystem) return { musicMode: 'hidden', systemMode: 'hidden' }
  if (showMusic && !showSystem) return { musicMode: 'detailed', systemMode: 'hidden' }
  if (!showMusic && showSystem) return { musicMode: 'hidden', systemMode: 'detailed' }
  if (hasDetailOpen || prefs.layout.focus === 'system') {
    return { musicMode: 'compact', systemMode: 'detailed' }
  }
  return { musicMode: 'detailed', systemMode: 'compact' }
}

/** Indica si la barra de estado de sistema requiere levantar el helper (GPU o Red habilitados). */
export function systemBarNeedsHelper(prefs: SystemPrefs): boolean {
  return prefs.showInStatusBar && (prefs.statusBarMetrics.gpu || prefs.statusBarMetrics.net)
}

/** Indica si el panel de sistema necesita datos del helper (GPU, Red, Disco E/S o Procesos). */
export function systemPanelNeedsHelper(prefs: SystemPrefs): boolean {
  const c = prefs.cards
  return prefs.showInPanel && (c.gpu || c.network || c.disk || c.processes)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
