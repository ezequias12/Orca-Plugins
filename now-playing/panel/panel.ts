// Coordinador del panel Centro de Control: conecta Música, Sistema, Ajustes, pie, temas y
// dos canales long-poll independientes (`watch` y `watchSystem`) que respetan `document.hidden`.
import type { ControlAction, NowPlayingSnapshot, RepeatMode, WatchOutput } from '../src/core/model.ts'
import {
  defaultPrefs,
  mergePrefs,
  type ControlCenterPrefs,
  type LayoutPrefs,
  type PartialControlCenterPrefs
} from '../src/core/prefs.ts'
import { layoutFromDrag, MUSIC_DETAIL_MIN, resolveZones, splitForCompactSystem, type ZoneLayout } from '../src/core/layout.ts'
import type { SystemSnapshot, SystemWatchOutput } from '../src/system/model.ts'
import { MusicView } from './music.ts'
import { SettingsView } from './settings.ts'
import { SystemView } from './system.ts'
import { demoPrefs, demoSnapshot, demoSystemSnapshot, type MetricDetailId } from './view.ts'

declare const orca:
  | {
      plugin: {
        request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<unknown>
        on?: (event: string, handler: (payload: unknown) => void) => { dispose(): void }
      }
      on?: (event: string, handler: (payload: unknown) => void) => { dispose(): void }
    }
  | undefined

const params = new URLSearchParams(window.location.search)
const demo = params.has('demo')
if (params.get('orcaTheme') === 'dark') document.documentElement.classList.add('dark')
else if (params.get('orcaTheme') === 'light') document.documentElement.classList.add('light')

const byId = (id: string): HTMLElement => document.getElementById(id)!
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

let prefs: ControlCenterPrefs = defaultPrefs()
let musicSnap: NowPlayingSnapshot | null = null
let systemSnap: SystemSnapshot | null = null
let musicOffline = false
let systemOffline = false
let musicLoopActive = false
let systemLoopActive = false
let controlBannerTimer: ReturnType<typeof setTimeout> | undefined
let visibilityWaiters: Array<() => void> = []
/** Alto útil para las dos zonas, mantenido por ResizeObserver para no forzar layout en cada tick. */
let zonesHeight = 0
/** Reparto en vivo mientras se arrastra; se guarda en preferencias recién al soltar. */
let dragLayout: LayoutPrefs | null = null
let zoneLayout: ZoneLayout = { musicMode: 'hidden', systemMode: 'hidden', musicPx: null }

function waitVisible(): Promise<void> {
  if (!document.hidden) return Promise.resolve()
  return new Promise((resolve) => visibilityWaiters.push(resolve))
}

function showControlMsg(text: string): void {
  const node = byId('banner-control')
  node.textContent = text.length > 140 ? `${text.slice(0, 139)}…` : text
  node.hidden = false
  if (controlBannerTimer) clearTimeout(controlBannerTimer)
  controlBannerTimer = setTimeout(() => {
    node.hidden = true
    controlBannerTimer = undefined
  }, 3000)
}

function applyThemeAndDensity(): void {
  document.documentElement.dataset.theme = prefs.appearance.theme
  document.documentElement.dataset.density = prefs.appearance.density
}

const musicView = new MusicView(byId('music-zone'), {
  onControl: (action, extra) => void sendControl(action, extra),
  onSelectSession: (sessionId) => void selectSession(sessionId),
  onToggleExpand: () => {
    const nextFocus = zoneLayout.musicMode === 'detailed' ? 'system' : 'music'
    if (nextFocus === 'music') systemView.openDetail(null)
    void updatePrefs({ layout: { focus: nextFocus } })
  }
})

const systemView = new SystemView(byId('system-zone'), {
  onToggleExpand: () => {
    void updatePrefs({
      layout:
        zoneLayout.systemMode === 'compact'
          ? { focus: 'system' }
          : { focus: 'music', split: splitForCompactSystem(zonesHeight, prefs.layout.split) }
    })
  },
  onDetailChange: () => {
    renderAll()
  }
})

const settingsView = new SettingsView(byId('settings-sheet'), {
  onClose: () => {
    settingsView.setOpen(false)
    renderAll()
  },
  onChange: (patch) => void updatePrefs(patch),
  onReset: () => void resetPrefs()
})

function renderBanner(): void {
  const node = byId('banner-problem')
  const anyOffline = (prefs.music.showInPanel && musicOffline) || (prefs.system.showInPanel && systemOffline)
  const text = anyOffline
    ? 'El plugin no responde. Reintentando…'
    : prefs.music.showInPanel && musicSnap?.problem
      ? `${musicSnap.problem}.`
      : ''
  node.hidden = !text
  if (node.textContent !== text) node.textContent = text
}

function renderFooter(): void {
  const footer = byId('footer')
  footer.hidden = settingsView.isOpen

  const healthEl = byId('health-pill')
  const healthLabel = byId('health-label')
  const pauseBtn = byId('btn-pause')

  const showSystem = prefs.system.showInPanel
  healthEl.hidden = !showSystem
  pauseBtn.hidden = !showSystem

  if (showSystem) {
    const paused = systemSnap?.paused === true
    pauseBtn.classList.toggle('paused', paused)
    pauseBtn.setAttribute('aria-label', paused ? 'Reanudar monitor' : 'Pausar monitor')
    pauseBtn.title = paused ? 'Reanudar monitor' : 'Pausar monitor'
    if (paused) {
      healthEl.dataset.level = 'pausado'
      if (healthLabel.textContent !== 'Pausado') healthLabel.textContent = 'Pausado'
    } else {
      const health = systemSnap?.health ?? { level: 'tranquilo', label: 'Tranquilo' }
      healthEl.dataset.level = health.level
      if (healthLabel.textContent !== health.label) healthLabel.textContent = health.label
    }
  }
}

function computeZones(): ZoneLayout {
  return resolveZones(
    dragLayout ? { ...prefs, layout: dragLayout } : prefs,
    zonesHeight,
    Boolean(systemView.activeDetail)
  )
}

/** Aplica solo el reparto; vuelve a renderizar las vistas únicamente si alguna cambia de modo. */
function applyLayout(): void {
  const next = computeZones()
  if (next.musicMode !== zoneLayout.musicMode || next.systemMode !== zoneLayout.systemMode) {
    renderAll()
    return
  }
  zoneLayout = next
  paintLayout()
}

function paintLayout(): void {
  const { musicPx } = zoneLayout
  const height = musicPx === null ? '' : `${musicPx}px`
  const zone = byId('music-zone')
  if (zone.style.height !== height) zone.style.height = height
  const pct = musicPx === null || zonesHeight <= 0 ? 0 : Math.round((musicPx / zonesHeight) * 100)
  byId('splitter').setAttribute('aria-valuenow', String(pct))
}

function renderAll(): void {
  applyThemeAndDensity()
  renderBanner()
  renderFooter()
  settingsView.setPrefs(prefs)

  if (zonesHeight <= 0) zonesHeight = byId('zones').clientHeight
  zoneLayout = computeZones()
  const { musicMode, systemMode } = zoneLayout
  const bothVisible = prefs.music.showInPanel && prefs.system.showInPanel
  const emptyAll = musicMode === 'hidden' && systemMode === 'hidden'

  byId('empty-all').hidden = !emptyAll || settingsView.isOpen

  byId('zones').hidden = emptyAll || settingsView.isOpen
  byId('splitter').hidden = !bothVisible
  if (settingsView.isOpen) return
  paintLayout()

  musicView.setState({
    snapshot: musicSnap,
    mode: musicMode,
    canToggleSize: bothVisible,
    coverBackdrop: prefs.appearance.coverBackdrop
  })

  systemView.setState({
    snapshot: systemSnap,
    prefs,
    mode: systemMode,
    canToggleSize: bothVisible
  })
}

async function sendControl(
  action: ControlAction,
  extra: { positionSec?: number; shuffle?: boolean; repeatMode?: RepeatMode; volume?: number; muted?: boolean } = {}
): Promise<void> {
  const active = musicView.activeSession
  if (!active) return
  if (demo) {
    if (!musicSnap) return
    const nextSessions = musicSnap.sessions.map((s) => {
      if (s.id !== active.id) return s
      if (action === 'toggle') return { ...s, status: s.status === 'playing' ? ('paused' as const) : ('playing' as const) }
      if (action === 'shuffle' && typeof extra.shuffle === 'boolean') return { ...s, shuffleActive: extra.shuffle }
      if (action === 'repeat' && extra.repeatMode) return { ...s, repeatMode: extra.repeatMode }
      if (action === 'seek' && typeof extra.positionSec === 'number') {
        return { ...s, timeline: { ...s.timeline, positionSec: extra.positionSec, lastUpdatedMs: Date.now() } }
      }
      if (action === 'volume' && typeof extra.volume === 'number' && Number.isFinite(extra.volume)) {
        const volume = Math.min(1, Math.max(0, extra.volume))
        return { ...s, volume, muted: volume > 0 ? false : s.muted === true }
      }
      if (action === 'mute' && typeof extra.muted === 'boolean') return { ...s, muted: extra.muted }
      return s
    })
    musicSnap = { ...musicSnap, sessions: nextSessions }
    renderAll()
    return
  }
  if (!orca) return
  const input: Record<string, unknown> = { sessionId: active.id, action }
  if (extra.positionSec !== undefined) input.positionSec = Math.max(0, extra.positionSec)
  if (extra.shuffle !== undefined) input.shuffle = extra.shuffle
  if (extra.repeatMode !== undefined) input.repeatMode = extra.repeatMode
  if (extra.volume !== undefined && Number.isFinite(extra.volume)) input.volume = Math.min(1, Math.max(0, extra.volume))
  if (extra.muted !== undefined) input.muted = extra.muted
  try {
    const answer = (await orca.plugin.request('control', input, { timeoutMs: 10_000 })) as {
      ok?: unknown
      error?: unknown
    } | null
    if (answer && answer.ok === false) {
      showControlMsg(typeof answer.error === 'string' && answer.error ? answer.error : 'La app no aceptó el control')
    }
  } catch (error) {
    console.warn('control', error)
    showControlMsg(error instanceof Error && error.message ? error.message : 'No se pudo aplicar el control')
  }
}

async function selectSession(sessionId: string): Promise<void> {
  if (demo) {
    if (musicSnap) musicSnap = { ...musicSnap, activeSessionId: sessionId }
    renderAll()
    return
  }
  if (!orca) return
  try {
    await orca.plugin.request('selectSession', { sessionId }, { timeoutMs: 10_000 })
  } catch (error) {
    console.warn('selectSession', error)
  }
}

async function updatePrefs(patch: PartialControlCenterPrefs): Promise<void> {
  prefs = mergePrefs(prefs, patch)
  renderAll()
  ensureLoops()
  if (demo || !orca) return
  try {
    const res = (await orca.plugin.request('setPrefs', patch, { timeoutMs: 10_000 })) as {
      prefs?: ControlCenterPrefs
      music?: NowPlayingSnapshot
      system?: SystemSnapshot
    } | null
    if (res?.prefs) prefs = res.prefs
    if (res?.music) musicSnap = res.music
    if (res?.system) systemSnap = res.system
    renderAll()
    ensureLoops()
  } catch (error) {
    console.warn('setPrefs', error)
  }
}

async function resetPrefs(): Promise<void> {
  prefs = defaultPrefs()
  systemView.openDetail(null)
  renderAll()
  ensureLoops()
  if (demo || !orca) return
  try {
    const res = (await orca.plugin.request('resetPrefs', undefined, { timeoutMs: 10_000 })) as {
      prefs?: ControlCenterPrefs
      music?: NowPlayingSnapshot
      system?: SystemSnapshot
    } | null
    if (res?.prefs) prefs = res.prefs
    if (res?.music) musicSnap = res.music
    if (res?.system) systemSnap = res.system
    renderAll()
    ensureLoops()
  } catch (error) {
    console.warn('resetPrefs', error)
  }
}

async function toggleSystemPause(): Promise<void> {
  const nextPaused = !(systemSnap?.paused === true)
  if (demo) {
    if (systemSnap) systemSnap = { ...systemSnap, paused: nextPaused }
    renderAll()
    return
  }
  if (!orca) return
  try {
    const updated = (await orca.plugin.request('setSystemPaused', { paused: nextPaused }, { timeoutMs: 10_000 })) as
      | SystemSnapshot
      | null
    if (updated) systemSnap = updated
    renderAll()
  } catch (error) {
    console.warn('setSystemPaused', error)
  }
}

// Divisor entre música y sistema ----------------------------------------------------------------

function bindSplitter(): void {
  const splitter = byId('splitter')
  const zone = byId('music-zone')
  let grabOffset = 0
  let pointerY = 0
  let frame = 0

  const applyDrag = (): void => {
    frame = 0
    if (!dragLayout) return
    dragLayout = layoutFromDrag(pointerY - grabOffset, zonesHeight, dragLayout)
    applyLayout()
  }
  const finish = (): void => {
    if (!dragLayout) return
    if (frame) {
      cancelAnimationFrame(frame)
      applyDrag()
    }
    const layout = dragLayout
    dragLayout = null
    splitter.classList.remove('dragging')
    systemView.setResizing(false)
    if (layout.focus !== prefs.layout.focus || layout.split !== prefs.layout.split) void updatePrefs({ layout })
  }

  splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    grabOffset = event.clientY - zone.getBoundingClientRect().height
    pointerY = event.clientY
    dragLayout = { ...prefs.layout }
    splitter.setPointerCapture(event.pointerId)
    splitter.classList.add('dragging')
    systemView.setResizing(true)
  })
  splitter.addEventListener('pointermove', (event) => {
    if (!dragLayout || event.clientY === pointerY) return
    pointerY = event.clientY
    if (!frame) frame = requestAnimationFrame(applyDrag)
  })
  splitter.addEventListener('pointerup', finish)
  splitter.addEventListener('lostpointercapture', finish)
  splitter.addEventListener('dblclick', () => {
    void updatePrefs({ layout: { focus: 'music', split: defaultPrefs().layout.split } })
  })
  splitter.addEventListener('keydown', (event) => {
    const current = zoneLayout.musicPx ?? 0
    let desired: number
    if (event.key === 'ArrowDown') desired = zoneLayout.musicPx === null ? MUSIC_DETAIL_MIN : current + 32
    else if (event.key === 'ArrowUp') desired = current <= MUSIC_DETAIL_MIN ? 0 : Math.max(MUSIC_DETAIL_MIN, current - 32)
    else if (event.key === 'Home') desired = 0
    else if (event.key === 'End') desired = zonesHeight
    else return
    event.preventDefault()
    void updatePrefs({ layout: layoutFromDrag(desired, zonesHeight, prefs.layout) })
  })

  new ResizeObserver((entries) => {
    const height = Math.round(entries[0]!.contentRect.height)
    if (height <= 0 || height === zonesHeight) return
    zonesHeight = height
    applyLayout()
  }).observe(byId('zones'))
}
bindSplitter()

// Botones del pie y vacío
byId('btn-settings').addEventListener('click', () => {
  settingsView.setOpen(true)
  renderAll()
})
byId('btn-empty-settings').addEventListener('click', () => {
  settingsView.setOpen(true)
  renderAll()
})
byId('btn-pause').addEventListener('click', () => void toggleSystemPause())

// Atajos de teclado (filtrando event.repeat para no saturar pedidos)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (event.repeat) return
    if (settingsView.isOpen) {
      event.preventDefault()
      settingsView.setOpen(false)
      renderAll()
      return
    }
    if (systemView.activeDetail) {
      event.preventDefault()
      systemView.openDetail(null)
      return
    }
  }
  if (settingsView.isOpen) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const target = event.target as HTMLElement | null
  if (
    target &&
    typeof target.closest === 'function' &&
    target.closest('input, textarea, select, button, [contenteditable="true"], .m-progress, .vol-slider, [role="button"], [role="separator"]')
  ) {
    return
  }
  if (event.key === ' ') {
    event.preventDefault()
    if (!event.repeat) void sendControl('toggle')
  } else if (event.key === 'ArrowLeft') {
    if (!event.repeat) void sendControl('previous')
  } else if (event.key === 'ArrowRight') {
    if (!event.repeat) void sendControl('next')
  }
})

document.addEventListener('visibilitychange', () => {
  musicView.syncVisibility()
  if (!document.hidden) {
    const waiters = visibilityWaiters
    visibilityWaiters = []
    for (const wake of waiters) wake()
    systemView.redrawCanvases()
  }
})

if (!demo && typeof orca !== 'undefined') {
  orca?.on?.('theme', () => {
    systemView.redrawCanvases()
  })
  // Sincroniza preferencias cambiadas externamente (otro panel, CLI o carga diferida de storage).
  orca?.plugin?.on?.('prefs', (incoming) => {
    if (!incoming || typeof incoming !== 'object') return
    const next = mergePrefs(defaultPrefs(), incoming)
    const focusSwitchedToMusic = prefs.layout.focus !== 'music' && next.layout.focus === 'music'
    prefs = next
    if (focusSwitchedToMusic || !prefs.system.showInPanel) {
      systemView.openDetail(null)
    }
    renderAll()
    ensureLoops()
  })
}

// Canales long-poll independientes ---------------------------------------------------------------

function ensureLoops(): void {
  if (demo || !orca) return
  if (prefs.music.showInPanel && !musicLoopActive) void followMusic()
  if (prefs.system.showInPanel && !systemLoopActive) void followSystem()
}

async function followMusic(): Promise<void> {
  if (musicLoopActive || !orca) return
  musicLoopActive = true
  let rev: string | null = null
  try {
    while (prefs.music.showInPanel) {
      await waitVisible()
      if (!prefs.music.showInPanel) break
      try {
        const answer = (await orca.plugin.request('watch', { rev }, { timeoutMs: 60_000 })) as WatchOutput
        rev = answer.rev
        const recovered = musicOffline
        musicOffline = false
        if (answer.snapshot) musicSnap = answer.snapshot
        if (answer.snapshot || recovered) renderAll()
      } catch (error) {
        console.warn('watch', error)
        musicOffline = true
        renderAll()
        const retryMs = Number((error as { retryAfterMs?: number } | null)?.retryAfterMs) || 2500
        await sleep(Math.max(2000, retryMs))
      }
    }
  } finally {
    musicLoopActive = false
  }
}

async function followSystem(): Promise<void> {
  if (systemLoopActive || !orca) return
  systemLoopActive = true
  let rev: string | null = null
  try {
    while (prefs.system.showInPanel) {
      await waitVisible()
      if (!prefs.system.showInPanel) break
      try {
        const answer = (await orca.plugin.request('watchSystem', { rev }, { timeoutMs: 60_000 })) as SystemWatchOutput
        rev = answer.rev
        const recovered = systemOffline
        systemOffline = false
        if (answer.snapshot) systemSnap = answer.snapshot
        if (answer.snapshot || recovered) renderAll()
      } catch (error) {
        console.warn('watchSystem', error)
        systemOffline = true
        renderAll()
        const retryMs = Number((error as { retryAfterMs?: number } | null)?.retryAfterMs) || 2500
        await sleep(Math.max(2000, retryMs))
      }
    }
  } finally {
    systemLoopActive = false
  }
}

/** Tapa sintética limpia para `?demo=1` (sin archivos externos ni datos personales). */
function makeDemoCover(): string | null {
  try {
    const cv = document.createElement('canvas')
    cv.width = 180
    cv.height = 180
    const ctx = cv.getContext('2d')
    if (!ctx) return null
    const bg = ctx.createLinearGradient(0, 0, 180, 180)
    bg.addColorStop(0, '#1e1b4b')
    bg.addColorStop(0.5, '#7c2d6e')
    bg.addColorStop(1, '#ea580c')
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, 180, 180)

    const sun = ctx.createRadialGradient(118, 64, 6, 118, 64, 52)
    sun.addColorStop(0, 'rgba(254, 240, 138, 0.96)')
    sun.addColorStop(0.55, 'rgba(251, 146, 60, 0.65)')
    sun.addColorStop(1, 'rgba(251, 146, 60, 0)')
    ctx.fillStyle = sun
    ctx.beginPath()
    ctx.arc(118, 64, 52, 0, Math.PI * 2)
    ctx.fill()

    ctx.fillStyle = 'rgba(15, 23, 42, 0.42)'
    ctx.beginPath()
    ctx.moveTo(0, 132)
    ctx.quadraticCurveTo(56, 102, 116, 126)
    ctx.quadraticCurveTo(150, 138, 180, 114)
    ctx.lineTo(180, 180)
    ctx.lineTo(0, 180)
    ctx.closePath()
    ctx.fill()

    ctx.fillStyle = 'rgba(10, 12, 24, 0.68)'
    ctx.beginPath()
    ctx.moveTo(0, 150)
    ctx.quadraticCurveTo(78, 128, 180, 146)
    ctx.lineTo(180, 180)
    ctx.lineTo(0, 180)
    ctx.closePath()
    ctx.fill()

    return cv.toDataURL('image/png')
  } catch {
    return null
  }
}

async function boot(): Promise<void> {
  if (demo) {
    prefs = demoPrefs()
    const themeParam = params.get('theme')
    const focusParam = params.get('focus')
    const splitParam = Number(params.get('split'))
    const graphParam = params.get('graph')
    const gcolorParam = params.get('gcolor')
    const densityParam = params.get('density')
    const patch: PartialControlCenterPrefs = {}
    if (themeParam || graphParam || gcolorParam || densityParam) {
      patch.appearance = {}
      if (themeParam) patch.appearance.theme = themeParam as any
      if (graphParam) patch.appearance.graphStyle = graphParam as any
      if (gcolorParam) patch.appearance.graphColor = gcolorParam as any
      if (densityParam) patch.appearance.density = densityParam as any
    }
    if (focusParam === 'music' || focusParam === 'system') {
      patch.layout = { focus: focusParam }
      if (splitParam > 0) patch.layout.split = splitParam
    }
    if (params.get('music') === 'off') patch.music = { showInPanel: false }
    if (params.get('system') === 'off') patch.system = { showInPanel: false }
    prefs = mergePrefs(prefs, patch)

    const emptyMusic = params.get('music') === 'empty'
    const cover = emptyMusic ? null : makeDemoCover()
    musicSnap = demoSnapshot({ empty: emptyMusic, thumbnail: cover })
    const gpuParam = params.get('gpu')
    const coresParam = Number(params.get('cores'))
    systemSnap = demoSystemSnapshot({
      gpu: gpuParam === 'off' ? false : gpuParam === 'integrated' ? 'integrated' : true,
      cores: Number.isFinite(coresParam) && coresParam > 0 ? coresParam : undefined
    })

    const detailParam = params.get('detail') as MetricDetailId | null
    if (detailParam && ['cpu', 'memory', 'gpu', 'network', 'disk', 'processes'].includes(detailParam)) {
      systemView.openDetail(detailParam)
    }
    if (params.get('view') === 'settings') {
      settingsView.setOpen(true)
    }
    renderAll()
    return
  }

  renderAll()
  if (orca) {
    try {
      const saved = (await orca.plugin.request('getPrefs', undefined, { timeoutMs: 10_000 })) as ControlCenterPrefs | null
      if (saved) prefs = mergePrefs(defaultPrefs(), saved)
    } catch (error) {
      console.warn('getPrefs', error)
    }
  }
  renderAll()
  ensureLoops()
}

void boot()
