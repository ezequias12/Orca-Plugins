import { assert, test } from 'orca/testing'
import { resolveApp } from '../src/core/apps.ts'
import type { MediaSession, NowPlayingSnapshot, PlaybackStatus } from '../src/core/model.ts'
import {
  formatStatusBar,
  interpolatePosition,
  nextRepeatMode,
  pushRecentTrack,
  rankSessions,
  snapshotRevision
} from '../src/core/state.ts'

const session = (id: string, status: PlaybackStatus, extra: Partial<MediaSession> = {}): MediaSession => ({
  id,
  appId: id,
  app: resolveApp(id),
  title: id,
  artist: '',
  album: '',
  status,
  timeline: { positionSec: 10, durationSec: 100, lastUpdatedMs: 1000 },
  capabilities: { canPlay: true, canPause: true, canNext: true, canPrevious: true, canSeek: true },
  thumbnail: null,
  ...extra
})

test('rankSessions ordena sonando, pausado y el resto, en orden estable', () => {
  const ranked = rankSessions(
    [session('a', 'stopped'), session('b', 'paused'), session('c', 'playing'), session('d', 'playing'), session('e', 'closed')],
    null
  )
  assert.deepEqual(ranked.sessions.map((item) => item.id), ['c', 'd', 'b', 'a', 'e'])
  assert.equal(ranked.activeSessionId, 'c')
})

test('rankSessions respeta la preferida si sigue presente', () => {
  const ranked = rankSessions([session('a', 'playing'), session('b', 'paused')], 'b')
  assert.equal(ranked.activeSessionId, 'b')
  assert.deepEqual(ranked.sessions.map((item) => item.id), ['a', 'b'])
})

test('rankSessions sin preferida elige sonando, si no pausado, si no la primera', () => {
  assert.equal(rankSessions([session('a', 'paused'), session('b', 'stopped')], null).activeSessionId, 'a')
  assert.equal(rankSessions([session('a', 'stopped'), session('b', 'unknown')], 'ausente').activeSessionId, 'a')
  assert.deepEqual(rankSessions([], null), { sessions: [], activeSessionId: null })
})

test('interpolatePosition avanza solo mientras suena y se corta en el final', () => {
  const playing = session('a', 'playing')
  assert.equal(interpolatePosition(playing, 6000), 15)
  assert.equal(interpolatePosition(playing, 999_000_000), 100)
  assert.equal(interpolatePosition(session('a', 'paused'), 6000), 10)
  const noStamp = session('a', 'playing', { timeline: { positionSec: 10, durationSec: 100, lastUpdatedMs: 0 } })
  assert.equal(interpolatePosition(noStamp, 6000), 10)
  const live = session('a', 'playing', { timeline: { positionSec: 10, durationSec: 0, lastUpdatedMs: 1000 } })
  assert.equal(interpolatePosition(live, 6000), 15)
})

test('formatStatusBar arma Título y artista o Solo título, el icono y el tooltip', () => {
  const playing = session('s', 'playing', { title: 'Tema Uno', artist: 'Los Pibes', album: 'Disco' })
  assert.deepEqual(formatStatusBar(playing, 'title-artist'), {
    text: 'Tema Uno · Los Pibes',
    icon: 'pause',
    tooltip: 'Tema Uno · Los Pibes · Disco · S'
  })
  assert.equal(formatStatusBar(playing, 'title').text, 'Tema Uno')
  assert.equal(formatStatusBar(session('s', 'paused', { title: 'Tema', artist: 'Los Pibes' })).icon, 'play')
  assert.equal(formatStatusBar(session('s', 'playing', { title: '', artist: 'Los Pibes' })).text, 'Los Pibes')
  assert.equal(formatStatusBar(session('s', 'playing', { title: '', artist: '' })).text, 'S')
  assert.deepEqual(formatStatusBar(null), { text: '', icon: 'play', tooltip: 'Centro de Control' })
})

test('formatStatusBar recorta a 38 caracteres sin partir palabras si se puede', () => {
  const base = session('s', 'playing', {
    title: 'Una cancion con un titulo bastante largo para la barra de estado',
    artist: 'Alguien'
  })
  const { text } = formatStatusBar(base)
  assert.ok(text.length <= 38, text)
  assert.ok(text.endsWith('…'), text)
  assert.ok(!text.endsWith(' …'), text)
})

test('pushRecentTrack y nextRepeatMode mantienen el historial sin duplicar consecutivos', () => {
  assert.equal(nextRepeatMode(null), 'list')
  assert.equal(nextRepeatMode('none'), 'list')
  assert.equal(nextRepeatMode('list'), 'track')
  assert.equal(nextRepeatMode('track'), 'none')

  const s1 = session('s1', 'playing', { title: 'Uno', artist: 'Artista A' })
  const s2 = session('s1', 'playing', { title: 'Dos', artist: 'Artista B' })
  const r1 = pushRecentTrack([], s1, 1000)
  const r2 = pushRecentTrack(r1, s1, 2000)
  assert.equal(r2.length, 1)
  const r3 = pushRecentTrack(r2, s2, 3000)
  assert.deepEqual(r3.map((x) => x.title), ['Dos', 'Uno'])
})

const snapshot = (sessions: MediaSession[], extra: Partial<NowPlayingSnapshot> = {}): NowPlayingSnapshot => ({
  sessions,
  activeSessionId: sessions[0]?.id ?? null,
  recent: [],
  prefs: { showInPanel: true, showInStatusBar: true, statusBarFormat: 'title-artist' },
  problem: null,
  updatedAt: 1000,
  ...extra
})

test('snapshotRevision ignora updatedAt y lastUpdatedMs, pero ve cambios reales', () => {
  const base = snapshot([session('a', 'playing')])
  const same = snapshot(
    [session('a', 'playing', { timeline: { positionSec: 10.4, durationSec: 100, lastUpdatedMs: 9999 } })],
    { updatedAt: 5555 }
  )
  assert.equal(snapshotRevision(base), snapshotRevision(same))

  const newTitle = snapshot([session('a', 'playing', { title: 'Otro tema' })])
  assert.notEqual(snapshotRevision(base), snapshotRevision(newTitle))

  const newPrefs = snapshot([session('a', 'playing')], {
    prefs: { showInPanel: true, showInStatusBar: false, statusBarFormat: 'title' }
  })
  assert.notEqual(snapshotRevision(base), snapshotRevision(newPrefs))

  const withProblem = snapshot([session('a', 'playing')], { problem: 'sin puente' })
  assert.notEqual(snapshotRevision(base), snapshotRevision(withProblem))

  const withVolume = snapshot([
    session('a', 'playing', {
      capabilities: { canPlay: true, canPause: true, canNext: true, canPrevious: true, canSeek: true, canVolume: true },
      volume: 0.7,
      muted: false
    })
  ])
  assert.notEqual(snapshotRevision(base), snapshotRevision(withVolume))

  const louder = snapshot([
    session('a', 'playing', {
      capabilities: { canPlay: true, canPause: true, canNext: true, canPrevious: true, canSeek: true, canVolume: true },
      volume: 0.9,
      muted: false
    })
  ])
  assert.notEqual(snapshotRevision(withVolume), snapshotRevision(louder))

  const muted = snapshot([
    session('a', 'playing', {
      capabilities: { canPlay: true, canPause: true, canNext: true, canPrevious: true, canSeek: true, canVolume: true },
      volume: 0.9,
      muted: true
    })
  ])
  assert.notEqual(snapshotRevision(louder), snapshotRevision(muted))
})

test('snapshotRevision es estable entre ticks normales de posicion', () => {
  const a = snapshot([session('a', 'playing')])
  const ticked = snapshot(
    [session('a', 'playing', { timeline: { positionSec: 42, durationSec: 100, lastUpdatedMs: 777 } })],
    { updatedAt: 9999 }
  )
  assert.equal(snapshotRevision(a), snapshotRevision(ticked))
  const longer = snapshot([
    session('a', 'playing', { timeline: { positionSec: 42, durationSec: 101, lastUpdatedMs: 777 } })
  ])
  assert.notEqual(snapshotRevision(a), snapshotRevision(longer))
})
