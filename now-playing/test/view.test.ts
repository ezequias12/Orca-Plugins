import { assert, test } from 'orca/testing'
import { resolveApp } from '../src/core/apps.ts'
import type { MediaSession } from '../src/core/model.ts'
import {
  activeOf,
  demoSnapshot,
  demoSystemSnapshot,
  formatAgo,
  formatClock,
  formatRecentAgo,
  progressRatio,
  secondaryLine,
  STATUS_LABEL
} from '../panel/view.ts'

const media = (extra: Partial<MediaSession> = {}): MediaSession => ({
  id: 's',
  appId: 's',
  app: resolveApp('s'),
  title: 'Tema',
  artist: 'Artista',
  album: 'Álbum',
  status: 'playing',
  timeline: { positionSec: 30, durationSec: 100, lastUpdatedMs: 1 },
  capabilities: { canPlay: true, canPause: true, canNext: true, canPrevious: true, canSeek: true },
  thumbnail: null,
  ...extra
})

test('formatClock muestra minutos, horas y recorta a cero lo inválido', () => {
  assert.equal(formatClock(0), '0:00')
  assert.equal(formatClock(42.9), '0:42')
  assert.equal(formatClock(65), '1:05')
  assert.equal(formatClock(3600), '1:00:00')
  assert.equal(formatClock(3725.8), '1:02:05')
  assert.equal(formatClock(-5), '0:00')
  assert.equal(formatClock(Number.NaN), '0:00')
})

test('progressRatio se queda entre 0 y 1 y vale 0 sin duración', () => {
  assert.equal(progressRatio(50, 100), 0.5)
  assert.equal(progressRatio(150, 100), 1)
  assert.equal(progressRatio(-1, 100), 0)
  assert.equal(progressRatio(10, 0), 0)
  assert.equal(progressRatio(Number.NaN, 100), 0)
})

test('secondaryLine junta artista y álbum con lo que haya', () => {
  assert.equal(secondaryLine(media()), 'Artista · Álbum')
  assert.equal(secondaryLine(media({ album: '' })), 'Artista')
  assert.equal(secondaryLine(media({ artist: '', album: '' })), '')
})

test('activeOf encuentra la activa, cae a la primera y a null', () => {
  const demo = demoSnapshot()
  assert.equal(activeOf(demo)?.id, demo.activeSessionId)
  assert.equal(activeOf({ ...demo, activeSessionId: 'ausente' })?.id, demo.sessions[0]!.id)
  assert.equal(activeOf({ ...demo, sessions: [], activeSessionId: null }), null)
})

test('demoSnapshot y demoSystemSnapshot devuelven ejemplos completos y válidos', () => {
  const demo = demoSnapshot()
  assert.equal(demo.sessions.length, 2)
  assert.equal(demo.problem, null)
  assert.ok(demo.recent.length >= 2)
  assert.deepEqual(demo.prefs, { showInPanel: true, showInStatusBar: true, statusBarFormat: 'title-artist' })
  assert.equal(demo.sessions.find((item) => item.id === demo.activeSessionId)?.status, 'playing')
  const demoSpotify = demo.sessions.find((item) => item.id === 'spotify-demo')
  const demoChrome = demo.sessions.find((item) => item.id === 'chrome-demo')
  assert.equal(demoSpotify?.capabilities.canVolume, true)
  assert.equal(demoSpotify?.volume, 0.7)
  assert.equal(demoSpotify?.muted, false)
  assert.equal(demoChrome?.capabilities.canVolume, true)
  assert.equal(demoChrome?.volume, 0.35)
  assert.equal(STATUS_LABEL.playing, 'Sonando')
  assert.equal(STATUS_LABEL.paused, 'Pausado')
  assert.equal(formatAgo(0), 'ahora')
  assert.equal(formatAgo(14), 'hace 14 s')
  assert.equal(formatRecentAgo(10_000, 20_000), 'ahora')
  assert.equal(formatRecentAgo(0, 240_000), '4 min')
  assert.equal(formatRecentAgo(0, 7_200_000), '2 h')

  const sysWithGpu = demoSystemSnapshot({ gpu: true })
  assert.equal(sysWithGpu.history.length, 60)
  assert.ok(sysWithGpu.gpu)
  assert.equal(sysWithGpu.support.gpu, 'available')
  assert.ok(sysWithGpu.processesByCpu.length >= 5)

  const sysNoGpu = demoSystemSnapshot({ gpu: false })
  assert.equal(sysNoGpu.gpu, null)
  assert.equal(sysNoGpu.support.gpu, 'unsupported')
})
