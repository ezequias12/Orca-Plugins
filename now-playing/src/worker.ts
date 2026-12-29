// Entrada del worker del Centro de Control.
// Coordina un único puente nativo compartido entre música (SMTC) y sistema, dos feeds independientes
// (`watch` y `watchSystem`) para que un tick de sistema nunca reenvíe carátulas, dos ítems de barra
// de estado independientes y las preferencias versionadas (`prefs-v2`, migrando `prefs-v1`).
import type { OrcaWorkerApi } from 'orca/worker'
import type { ControlAction, ControlInput, RepeatMode, WatchInput } from './core/model.ts'
import {
  clonePrefs,
  defaultPrefs,
  mergePrefs,
  parseStoredPrefs,
  PREFS_KEY_V1,
  PREFS_KEY_V2,
  type ControlCenterPrefs
} from './core/prefs.ts'
import { Feed } from './feed.ts'
import { SmtcWindowsBridge, type SmtcSource, type SystemHelperSource } from './sources/smtc-windows.ts'
import { SystemFeed, type SystemFeedOptions } from './system/feed.ts'

const MUSIC_BAR_ID = 'now-playing-bar'
const SYSTEM_BAR_ID = 'system-bar'
const ACTIONS: ReadonlySet<string> = new Set([
  'toggle',
  'play',
  'pause',
  'next',
  'previous',
  'seek',
  'shuffle',
  'repeat',
  'volume',
  'mute'
])
const REPEATS: ReadonlySet<string> = new Set(['none', 'list', 'track'])

let bridge: SmtcWindowsBridge | undefined
let musicFeed: Feed | undefined
let systemFeed: SystemFeed | undefined

export type WorkerTestDeps = {
  makeMusicSource?: (log: (message: string) => void) => SmtcSource
  makeSystemHelper?: (log: (message: string) => void) => SystemHelperSource | undefined
  systemOptions?: Omit<SystemFeedOptions, 'helper' | 'log' | 'onStatusBar' | 'prefs'>
}

export default function activate(orca: OrcaWorkerApi): void {
  const shared = new SmtcWindowsBridge({ log: (message) => orca.log(message) })
  bridge = shared
  activateWith(orca, {
    makeMusicSource: () => shared.musicConsumer(),
    makeSystemHelper: () => shared.systemConsumer()
  })
}

/** Igual que activate, pero con fuentes inyectables para los tests. */
export function activateWith(
  orca: OrcaWorkerApi,
  depsOrSource: WorkerTestDeps | ((log: (message: string) => void) => SmtcSource)
): void {
  musicFeed?.stop()
  systemFeed?.stop()

  const deps: WorkerTestDeps =
    typeof depsOrSource === 'function' ? { makeMusicSource: depsOrSource } : depsOrSource
  const log = (message: string) => orca.log(message)
  const gate = createPrefsGate()
  let prefs: ControlCenterPrefs = defaultPrefs()
  let prefsLoaded = false
  let resetBeforeLoad = false
  const earlyPatches: unknown[] = []

  const broadcastPrefs = (next: ControlCenterPrefs): void => {
    try {
      orca.panels.post?.('prefs', next as any)
    } catch {
      // Si no hay paneles abiertos o el host no soporta post, no interrumpe al worker.
    }
  }

  const applyPrefs = (next: ControlCenterPrefs, notifyPanels = true): ControlCenterPrefs => {
    prefs = clonePrefs(next)
    musicFeed?.setPrefs(prefs.music)
    systemFeed?.setPrefs(prefs.system)
    const copy = clonePrefs(prefs)
    if (notifyPanels) broadcastPrefs(copy)
    return copy
  }

  const updateStatusBar = (params: Record<string, unknown>): void => {
    try {
      void orca.host.call('statusBar.update', params as any).catch(() => undefined)
    } catch {
      // Sin barra de estado el plugin sigue funcionando desde el panel.
    }
  }

  const musicSource = deps.makeMusicSource
    ? deps.makeMusicSource(log)
    : new SmtcWindowsBridge({ log }).musicConsumer()
  const systemHelper = deps.makeSystemHelper ? deps.makeSystemHelper(log) : undefined

  musicFeed = new Feed({
    source: musicSource,
    log,
    prefs: prefs.music,
    onStatusBar: (update) => {
      updateStatusBar(
        update.visible
          ? { id: MUSIC_BAR_ID, text: update.text, icon: update.icon, tooltip: update.tooltip, visible: true }
          : { id: MUSIC_BAR_ID, visible: false }
      )
    }
  })

  systemFeed = new SystemFeed({
    helper: systemHelper,
    log,
    prefs: prefs.system,
    ...deps.systemOptions,
    onStatusBar: (update) => {
      updateStatusBar(
        update.visible
          ? {
              id: SYSTEM_BAR_ID,
              text: update.text,
              icon: update.icon,
              tone: update.tone,
              tooltip: update.tooltip,
              visible: true
            }
          : { id: SYSTEM_BAR_ID, visible: false }
      )
    }
  })

  // Carga preferencias guardadas (prefs-v2, con respaldo/migración desde prefs-v1).
  // Si la persona cambió alguna preferencia antes de que terminara storage.get, fusionamos sus
  // parches encima de lo guardado (P2-4) para no pisar sus cambios ni perder el resto de sus ajustes.
  const prefsReady = loadStoredPrefs(orca)
    .then((loaded) => {
      prefsLoaded = true
      if (!loaded || resetBeforeLoad) return
      if (!gate.dirty) {
        applyPrefs(loaded, true)
        return
      }
      if (earlyPatches.length > 0) {
        let merged = clonePrefs(loaded)
        for (const patch of earlyPatches) merged = mergePrefs(merged, patch)
        earlyPatches.length = 0
        const next = applyPrefs(merged, true)
        void orca.storage.set(PREFS_KEY_V2, next).catch((error) => log(`No pude guardar las preferencias: ${error}`))
      }
    })
    .catch(() => {
      prefsLoaded = true
    })

  orca.panels.handle('watch', (input, { signal }) =>
    musicFeed!.watch((input as WatchInput | undefined)?.rev ?? null, signal)
  )
  orca.panels.handle('watchSystem', (input, { signal }) =>
    systemFeed!.watch((input as WatchInput | undefined)?.rev ?? null, signal)
  )
  orca.panels.handle('control', (input) => musicFeed!.control(parseControl(input)))
  orca.panels.handle('selectSession', (input) => musicFeed!.selectSession(parseSessionId(input)))
  orca.panels.handle('setSystemPaused', (input) => {
    const paused = Boolean(input && typeof input === 'object' && (input as Record<string, unknown>).paused === true)
    return systemFeed!.setPaused(paused)
  })
  orca.panels.handle('getPrefs', () => {
    if (prefsLoaded || gate.dirty) return clonePrefs(prefs)
    return prefsReady.then(() => clonePrefs(prefs))
  })
  orca.panels.handle('setPrefs', (input) => {
    gate.mark()
    if (!prefsLoaded) earlyPatches.push(input)
    const next = applyPrefs(mergePrefs(prefs, input), true)
    void orca.storage.set(PREFS_KEY_V2, next).catch((error) => log(`No pude guardar las preferencias: ${error}`))
    return { prefs: next, music: musicFeed!.getSnapshot(), system: systemFeed!.getSnapshot() }
  })
  orca.panels.handle('resetPrefs', () => {
    gate.mark()
    if (!prefsLoaded) {
      resetBeforeLoad = true
      earlyPatches.length = 0
    }
    const next = applyPrefs(defaultPrefs(), true)
    void orca.storage.set(PREFS_KEY_V2, next).catch((error) => log(`No pude restablecer las preferencias: ${error}`))
    return { prefs: next, music: musicFeed!.getSnapshot(), system: systemFeed!.getSnapshot() }
  })

  orca.commands.register('now-playing.toggle', () => musicFeed!.control({ action: 'toggle' }))
  orca.commands.register('now-playing.next', () => musicFeed!.control({ action: 'next' }))
  orca.commands.register('now-playing.previous', () => musicFeed!.control({ action: 'previous' }))
}

export function deactivate(): void {
  musicFeed?.stop()
  musicFeed = undefined
  systemFeed?.stop()
  systemFeed = undefined
  bridge?.stop()
  bridge = undefined
}

async function loadStoredPrefs(orca: OrcaWorkerApi): Promise<ControlCenterPrefs | null> {
  const v2 = await orca.storage.get(PREFS_KEY_V2)
  const parsedV2 = parseStoredPrefs(v2)
  if (parsedV2) return parsedV2
  const v1 = await orca.storage.get(PREFS_KEY_V1)
  return parseStoredPrefs(v1)
}

/** Marca si la persona ya cambió preferencias: lo que tarde en cargar de storage no la pisa. */
export function createPrefsGate(): { readonly dirty: boolean; mark: () => void } {
  let dirty = false
  return {
    get dirty() {
      return dirty
    },
    mark() {
      dirty = true
    }
  }
}

export function parsePrefs(saved: unknown): ControlCenterPrefs | null {
  return parseStoredPrefs(saved)
}

export function parseSessionId(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const sessionId = (input as Record<string, unknown>).sessionId
  return typeof sessionId === 'string' && sessionId ? sessionId : null
}

export function parseControl(input: unknown): ControlInput {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const action = typeof raw.action === 'string' && ACTIONS.has(raw.action) ? (raw.action as ControlAction) : 'toggle'
  const control: ControlInput = { action }
  if (typeof raw.sessionId === 'string' && raw.sessionId) control.sessionId = raw.sessionId
  if (typeof raw.positionSec === 'number' && Number.isFinite(raw.positionSec)) {
    control.positionSec = Math.max(0, raw.positionSec)
  }
  if (typeof raw.shuffle === 'boolean') control.shuffle = raw.shuffle
  if (typeof raw.repeatMode === 'string' && REPEATS.has(raw.repeatMode)) {
    control.repeatMode = raw.repeatMode as RepeatMode
  }
  if (typeof raw.volume === 'number' && Number.isFinite(raw.volume)) {
    control.volume = Math.min(1, Math.max(0, raw.volume))
  }
  if (typeof raw.muted === 'boolean') control.muted = raw.muted
  return control
}
