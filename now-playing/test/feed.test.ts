import { afterEach, assert, test } from 'orca/testing'
import { resolveApp } from '../src/core/apps.ts'
import type { ControlInput, ControlOutput, MediaSession, NowPlayingPrefs, NowPlayingSnapshot, PlaybackStatus } from '../src/core/model.ts'
import { Feed, type StatusBarUpdate } from '../src/feed.ts'
import type { PollResult, SmtcSource } from '../src/sources/smtc-windows.ts'

const media = (id: string, status: PlaybackStatus, extra: Partial<MediaSession> = {}): MediaSession => ({
  id,
  appId: id,
  app: resolveApp(id),
  title: `Tema ${id}`,
  artist: 'Artista',
  album: '',
  status,
  timeline: { positionSec: 10, durationSec: 100, lastUpdatedMs: Date.now() },
  capabilities: { canPlay: true, canPause: true, canNext: true, canPrevious: true, canSeek: true },
  thumbnail: null,
  ...extra
})

class FakeSource implements SmtcSource {
  sessions: MediaSession[] = []
  broken = false
  polls = 0
  controls: ControlInput[] = []
  stops = 0
  get stopped(): boolean {
    return this.stops > 0
  }
  controlResult: ControlOutput = { ok: true }
  controlDelayMs = 0

  async poll(): Promise<PollResult> {
    this.polls += 1
    if (this.broken) throw new Error('sin puente')
    return { sessions: this.sessions.map((session) => JSON.parse(JSON.stringify(session)) as MediaSession), problem: null }
  }

  async control(input: ControlInput): Promise<ControlOutput> {
    this.controls.push({ ...input })
    if (this.controlDelayMs > 0) await wait(this.controlDelayMs)
    return this.controlResult
  }

  stop(): void {
    this.stops += 1
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let feed: Feed | undefined
let source: FakeSource
let logs: string[]
let bars: StatusBarUpdate[]

const make = (options: { liveMs?: number; idleMs?: number; holdMs?: number; idleGraceMs?: number; prefs?: Partial<NowPlayingPrefs>; now?: () => number } = {}) => {
  source = new FakeSource()
  logs = []
  bars = []
  feed = new Feed({
    source,
    log: (message) => logs.push(message),
    onStatusBar: (update) => bars.push(update),
    prefs: options.prefs,
    now: options.now,
    liveMs: options.liveMs ?? 5,
    idleMs: options.idleMs ?? 5,
    holdMs: options.holdMs ?? 60,
    idleGraceMs: options.idleGraceMs ?? 25
  })
  return feed
}

afterEach(() => {
  feed?.stop()
  feed = undefined
})

async function until(check: (snapshot: NowPlayingSnapshot) => boolean) {
  let rev: string | null = null
  for (let i = 0; i < 100; i += 1) {
    const answer = await feed!.watch(rev)
    rev = answer.rev
    if (answer.snapshot && check(answer.snapshot)) return { rev, snapshot: answer.snapshot }
  }
  throw new Error('nunca llegó')
}

test('publica la sesión activa, guarda historial reciente y responde apenas cambia la pista', async () => {
  make()
  source.sessions = [media('s1', 'playing')]
  const { rev } = await until((snap) => snap.activeSessionId === 's1')
  const pending = feed!.watch(rev)
  source.sessions = [media('s1', 'playing', { title: 'Tema nuevo' })]
  const answer = await pending
  assert.equal(answer.snapshot?.sessions[0]?.title, 'Tema nuevo')
  assert.deepEqual(answer.snapshot?.recent.map((r) => r.title), ['Tema nuevo', 'Tema s1'])
})

test('sin novedades no vuelve a publicar y la barra no se repite', async () => {
  make()
  source.sessions = [media('s1', 'playing')]
  const { rev } = await until((snap) => snap.activeSessionId === 's1')
  assert.equal(bars.length, 1)
  assert.equal(bars[0]?.visible, true)
  assert.equal(bars[0]?.icon, 'pause')
  assert.match(bars[0]?.text ?? '', /Tema s1/)
  assert.deepEqual(await feed!.watch(rev), { rev, snapshot: null })
  assert.equal(bars.length, 1)
})

test('control usa la sesión activa y relee al instante y a los 250 ms', async () => {
  make({ liveMs: 60_000, idleMs: 60_000 })
  source.sessions = [media('s1', 'playing')]
  await until((snap) => snap.activeSessionId === 's1')
  await wait(40)
  const before = source.polls
  const answer = await feed!.control({ action: 'next' })
  assert.deepEqual(answer, { ok: true })
  assert.deepEqual(source.controls, [{ action: 'next', sessionId: 's1' }])
  for (let i = 0; i < 100 && source.polls < before + 2; i += 1) await wait(10)
  assert.ok(source.polls >= before + 2, `polls=${source.polls} before=${before}`)
})

test('control reenvía volumen y silencio a la sesión activa', async () => {
  make({ liveMs: 60_000, idleMs: 60_000 })
  source.sessions = [media('s1', 'playing')]
  await until((snap) => snap.activeSessionId === 's1')
  await feed!.control({ action: 'volume', volume: 0.42 })
  await feed!.control({ action: 'mute', muted: true })
  assert.deepEqual(source.controls, [
    { action: 'volume', volume: 0.42, sessionId: 's1' },
    { action: 'mute', muted: true, sessionId: 's1' }
  ])
})

test('un control fallido no relee', async () => {
  make({ liveMs: 60_000, idleMs: 60_000 })
  source.sessions = [media('s1', 'paused')]
  await until((snap) => snap.activeSessionId === 's1')
  source.controlResult = { ok: false, error: 'la app no quiso' }
  await wait(40)
  const before = source.polls
  const answer = await feed!.control({ action: 'next' })
  assert.deepEqual(answer, { ok: false, error: 'la app no quiso' })
  await wait(350)
  assert.equal(source.polls, before)
})

test('selectSession cambia la activa y setPrefs controla barra y formato', async () => {
  make()
  source.sessions = [media('s1', 'playing'), media('s2', 'paused')]
  await until((snap) => snap.activeSessionId === 's1')
  const selected = feed!.selectSession('s2')
  assert.equal(selected.activeSessionId, 's2')
  assert.equal(bars.at(-1)?.icon, 'play')
  const titleOnly = feed!.setPrefs({ statusBarFormat: 'title' })
  assert.equal(titleOnly.prefs.statusBarFormat, 'title')
  assert.equal(bars.at(-1)?.text, 'Tema s2')
  const hidden = feed!.setPrefs({ showInStatusBar: false })
  assert.equal(hidden.prefs.showInStatusBar, false)
  assert.equal(bars.at(-1)?.visible, false)
})

test('si la fuente se cae conserva las sesiones, avisa una vez y se recupera', async () => {
  make()
  source.sessions = [media('s1', 'playing')]
  await until((snap) => snap.activeSessionId === 's1')
  source.broken = true
  const { snapshot } = await until((snap) => snap.problem === 'No pude leer la música de Windows')
  assert.equal(snapshot.activeSessionId, 's1')
  assert.deepEqual(logs, ['No pude leer la música de Windows: sin puente'])
  source.broken = false
  await until((snap) => snap.problem === null)
  assert.deepEqual(logs, ['No pude leer la música de Windows: sin puente'])
})

test('música deshabilitada en panel y barra produce cero sondeos SMTC', async () => {
  make({ prefs: { showInPanel: false, showInStatusBar: false }, idleGraceMs: 10 })
  source.sessions = [media('s1', 'playing')]
  await wait(35)
  assert.equal(source.polls, 0)
  // Incluso si un watcher llama watch(), con showInPanel=false no despierta SMTC.
  await feed!.watch(null)
  assert.equal(source.polls, 0)
})

test('en reposo frío no sondea hasta que watch lo despierta, y vuelve a dormir al soltarse', async () => {
  make({ prefs: { showInPanel: true, showInStatusBar: false }, idleGraceMs: 25 })
  source.sessions = [media('s1', 'playing')]
  await wait(40)
  assert.equal(source.polls, 0)
  const { rev } = await until((snap) => snap.activeSessionId === 's1')
  await wait(60)
  const frozen = source.polls
  assert.ok(frozen >= 1, `polls=${frozen}`)
  assert.equal(source.stopped, true)
  await wait(40)
  assert.equal(source.polls, frozen)
  const pending = feed!.watch(rev)
  for (let i = 0; i < 50 && source.polls === frozen; i += 1) await wait(5)
  assert.ok(source.polls > frozen, `polls=${source.polls} frozen=${frozen}`)
  await pending
})

test('re-watch continuo con la barra apagada no apaga el puente entre pedidos', async () => {
  make({ prefs: { showInPanel: true, showInStatusBar: false }, holdMs: 20, idleGraceMs: 80 })
  source.sessions = [media('s1', 'playing')]
  let { rev } = await until((snap) => snap.activeSessionId === 's1')
  for (let i = 0; i < 4; i += 1) {
    await wait(5)
    const answer = await feed!.watch(rev)
    rev = answer.rev
  }
  assert.equal(source.stops, 0)
})

test('un control en vuelo con la barra apagada no es cortado por maybeIdle', async () => {
  make({ prefs: { showInPanel: true, showInStatusBar: false }, idleGraceMs: 0 })
  source.sessions = [media('s1', 'paused')]
  source.controlDelayMs = 40
  const pending = feed!.control({ action: 'play', sessionId: 's1' })
  await wait(15)
  assert.equal(source.stops, 0)
  assert.deepEqual(await pending, { ok: true })
})

test('un seek real publica al instante; un timeline SMTC quieto mientras suena no dispara drift', async () => {
  let fakeNow = 10_000
  make({ now: () => fakeNow })
  const fixedTimeline = media('s1', 'playing', { timeline: { positionSec: 10, durationSec: 100, lastUpdatedMs: 10_000 } })
  source.sessions = [fixedTimeline]
  const { rev } = await until((snap) => snap.activeSessionId === 's1')
  fakeNow = 16_000
  source.sessions = [fixedTimeline]
  assert.equal((await feed!.watch(rev)).snapshot, null)
  source.sessions = [media('s1', 'playing', { timeline: { positionSec: 45, durationSec: 100, lastUpdatedMs: 16_000 } })]
  const answer = await feed!.watch(rev)
  assert.equal(answer.snapshot?.sessions[0]?.timeline.positionSec, 45)
})

test('reactivar la barra de estado despierta el feed dormido', async () => {
  make({ prefs: { showInPanel: true, showInStatusBar: false } })
  source.sessions = [media('s1', 'playing')]
  await wait(40)
  assert.equal(source.polls, 0)
  feed!.setPrefs({ showInStatusBar: true })
  await until((snap) => snap.activeSessionId === 's1')
  assert.ok(source.polls >= 1)
})

test('stop apaga la fuente y suelta los pedidos en espera', async () => {
  make({ holdMs: 5000 })
  source.sessions = [media('s1', 'playing')]
  const { rev } = await until((snap) => snap.activeSessionId === 's1')
  const pending = feed!.watch(rev)
  feed!.stop()
  assert.equal((await pending).snapshot, null)
  assert.equal(source.stopped, true)
})
