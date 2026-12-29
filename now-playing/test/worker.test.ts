import { afterEach, assert, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ControlCenterPrefs } from '../src/core/prefs.ts'
import type { PollResult, SmtcSource } from '../src/sources/smtc-windows.ts'
import { activateWith, createPrefsGate, deactivate, parseControl, parsePrefs } from '../src/worker.ts'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

class FakeSource implements SmtcSource {
  async poll(): Promise<PollResult> {
    return { sessions: [], problem: null }
  }
  async control() {
    return { ok: true }
  }
  stop(): void {}
}

type Handler = (input: unknown, context: { signal: AbortSignal }) => unknown

function fakeOrca(storageMap: Record<string, unknown> | (() => Promise<unknown>)) {
  const handlers = new Map<string, Handler>()
  const savedWrites: Array<{ key: string; value: unknown }> = []
  const posted: Array<{ event: string; payload: unknown }> = []
  const orca = {
    storage: {
      get: async (key: string) => {
        if (typeof storageMap === 'function') return key === 'prefs-v2' ? storageMap() : null
        return storageMap[key] ?? null
      },
      set: async (key: string, value: unknown) => {
        savedWrites.push({ key, value })
      }
    },
    panels: {
      handle: (name: string, handler: Handler) => {
        handlers.set(name, handler)
        return { dispose() {} }
      },
      post: (event: string, payload: unknown) => {
        posted.push({ event, payload })
      }
    },
    commands: { register: () => ({ dispose() {} }) },
    host: { call: async () => ({ ok: true }) },
    log: () => undefined
  }
  return { orca: orca as unknown as OrcaWorkerApi, handlers, savedWrites, posted }
}

afterEach(() => deactivate())

test('parseControl recorta la posición a cero y valida acciones incluidas shuffle y repeat', () => {
  assert.deepEqual(parseControl({ action: 'seek', positionSec: -12 }), { action: 'seek', positionSec: 0 })
  assert.deepEqual(parseControl({ action: 'seek', positionSec: 12.5, sessionId: 's1' }), {
    action: 'seek',
    sessionId: 's1',
    positionSec: 12.5
  })
  assert.deepEqual(parseControl({ action: 'shuffle', shuffle: true }), { action: 'shuffle', shuffle: true })
  assert.deepEqual(parseControl({ action: 'repeat', repeatMode: 'track' }), { action: 'repeat', repeatMode: 'track' })
  assert.deepEqual(parseControl({ action: 'repeat', repeatMode: 'invalido' }), { action: 'repeat' })
  assert.deepEqual(parseControl({ action: 'volume', volume: 0.43 }), { action: 'volume', volume: 0.43 })
  assert.deepEqual(parseControl({ action: 'volume', volume: 2, sessionId: 's1' }), {
    action: 'volume',
    sessionId: 's1',
    volume: 1
  })
  assert.deepEqual(parseControl({ action: 'volume', volume: -1 }), { action: 'volume', volume: 0 })
  assert.deepEqual(parseControl({ action: 'volume', volume: '0.5' }), { action: 'volume' })
  assert.deepEqual(parseControl({ action: 'volume', volume: Number.NaN }), { action: 'volume' })
  assert.deepEqual(parseControl({ action: 'mute', muted: true }), { action: 'mute', muted: true })
  assert.deepEqual(parseControl({ action: 'mute', muted: 'si' }), { action: 'mute' })
  assert.deepEqual(parseControl({ action: 'bogus' }), { action: 'toggle' })
  assert.deepEqual(parseControl(null), { action: 'toggle' })
  assert.deepEqual(parseControl({ action: 'next', sessionId: '' }), { action: 'next' })
})

test('parsePrefs migra v1, completa con fábrica y rechaza no-objetos', () => {
  const fromV1 = parsePrefs({ showStatusBar: false, compact: true })
  assert.equal(fromV1?.music.showInStatusBar, false)
  assert.equal(fromV1?.layout.focus, 'system')
  assert.equal(parsePrefs(null), null)
  assert.equal(parsePrefs([1, 2]), null)
  assert.equal(parsePrefs('texto'), null)
})

test('la puerta de preferencias se marca al primer cambio', () => {
  const gate = createPrefsGate()
  assert.equal(gate.dirty, false)
  gate.mark()
  assert.equal(gate.dirty, true)
})

test('lo guardado que llega tarde no pisa un setPrefs de la persona', async () => {
  let resolveSaved: (value: unknown) => void = () => undefined
  const saved = new Promise<unknown>((resolve) => {
    resolveSaved = resolve
  })
  const { orca, handlers } = fakeOrca(() => saved)
  activateWith(orca, {
    makeMusicSource: () => new FakeSource(),
    systemOptions: {
      readOs: () => ({ cpus: [{ user: 1, nice: 0, sys: 0, idle: 9, irq: 0 }], totalMem: 1000, freeMem: 500 }),
      readDiskSpace: async () => null
    }
  })
  const signal = new AbortController().signal
  const setPrefs = handlers.get('setPrefs')!
  const changed = setPrefs({ appearance: { theme: 'vercel' } }, { signal }) as { prefs: ControlCenterPrefs }
  assert.equal(changed.prefs.appearance.theme, 'vercel')
  resolveSaved({ version: 2, appearance: { theme: 'macos-light' }, layout: { focus: 'music' } })
  await wait(30)
  const getPrefs = handlers.get('getPrefs')!
  const current = getPrefs(undefined, { signal }) as ControlCenterPrefs
  assert.equal(current.appearance.theme, 'vercel')
  // P2-4: conserva las demás preferencias guardadas (layout.focus) al fusionar el parche temprano.
  assert.equal(current.layout.focus, 'music')
})

test('worker migra prefs-v1 desde storage y expone resetPrefs y setSystemPaused', async () => {
  const { orca, handlers } = fakeOrca({ 'prefs-v1': { showStatusBar: false, compact: true } })
  activateWith(orca, {
    makeMusicSource: () => new FakeSource(),
    systemOptions: {
      readOs: () => ({ cpus: [{ user: 1, nice: 0, sys: 0, idle: 9, irq: 0 }], totalMem: 1000, freeMem: 500 }),
      readDiskSpace: async () => null
    }
  })
  await wait(30)
  const signal = new AbortController().signal
  const loaded = handlers.get('getPrefs')!(undefined, { signal }) as ControlCenterPrefs
  assert.equal(loaded.music.showInStatusBar, false)
  assert.equal(loaded.layout.focus, 'system')

  const paused = handlers.get('setSystemPaused')!({ paused: true }, { signal }) as { paused: boolean }
  assert.equal(paused.paused, true)

  const reset = handlers.get('resetPrefs')!(undefined, { signal }) as { prefs: ControlCenterPrefs }
  assert.equal(reset.prefs.music.showInStatusBar, true)
  assert.equal(reset.prefs.appearance.theme, 'macos-dark')
})

test('getPrefs espera a loadStoredPrefs en arranque frío y setPrefs/resetPrefs emiten evento prefs (regresión P1 #7)', async () => {
  let resolveSaved: (value: unknown) => void = () => undefined
  const saved = new Promise<unknown>((resolve) => {
    resolveSaved = resolve
  })
  const { orca, handlers, posted } = fakeOrca(() => saved)
  activateWith(orca, {
    makeMusicSource: () => new FakeSource(),
    systemOptions: {
      readOs: () => ({ cpus: [{ user: 1, nice: 0, sys: 0, idle: 9, irq: 0 }], totalMem: 1000, freeMem: 500 }),
      readDiskSpace: async () => null
    }
  })
  const signal = new AbortController().signal
  // Llamar getPrefs inmediatamente antes de que termine storage.get: debe esperar y devolver lo guardado.
  const pendingPrefs = Promise.resolve(handlers.get('getPrefs')!(undefined, { signal })) as Promise<ControlCenterPrefs>
  resolveSaved({ version: 2, appearance: { theme: 'macos-light' }, layout: { focus: 'music' } })
  const loaded = await pendingPrefs
  assert.equal(loaded.appearance.theme, 'macos-light')
  assert.equal(loaded.layout.focus, 'music')
  assert.ok(posted.some((p) => p.event === 'prefs' && (p.payload as ControlCenterPrefs).appearance.theme === 'macos-light'))

  // setPrefs externo emite evento prefs para sincronizar paneles abiertos.
  handlers.get('setPrefs')!({ appearance: { theme: 'vercel' } }, { signal })
  const lastPost = posted.at(-1)
  assert.equal(lastPost?.event, 'prefs')
  assert.equal((lastPost?.payload as ControlCenterPrefs).appearance.theme, 'vercel')

  // resetPrefs también emite evento prefs.
  handlers.get('resetPrefs')!(undefined, { signal })
  const afterReset = posted.at(-1)
  assert.equal(afterReset?.event, 'prefs')
  assert.equal((afterReset?.payload as ControlCenterPrefs).appearance.theme, 'macos-dark')
})
