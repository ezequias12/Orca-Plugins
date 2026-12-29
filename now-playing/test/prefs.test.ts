import { assert, test } from 'orca/testing'
import {
  defaultPrefs,
  isValidTheme,
  mergePrefs,
  parseStoredPrefs,
  resolvePanelModes,
  systemBarNeedsHelper,
  systemPanelNeedsHelper
} from '../src/core/prefs.ts'

test('migra prefs-v1 conservando la barra de música y dejando música compacta', () => {
  const migratedOff = parseStoredPrefs({ showStatusBar: false, compact: true })
  assert.ok(migratedOff)
  assert.equal(migratedOff.version, 2)
  assert.equal(migratedOff.music.showInStatusBar, false)
  assert.equal(migratedOff.layout.focus, 'system')
  assert.equal(migratedOff.appearance.theme, 'macos-dark')

  const migratedOn = parseStoredPrefs({ showStatusBar: true, compact: false })
  assert.ok(migratedOn)
  assert.equal(migratedOn.music.showInStatusBar, true)
  assert.equal(migratedOn.layout.focus, 'system')
})

test('parseStoredPrefs rechaza valores no objeto y sanea entradas inválidas a valores por defecto', () => {
  assert.equal(parseStoredPrefs(null), null)
  assert.equal(parseStoredPrefs([1, 2]), null)
  assert.equal(parseStoredPrefs('texto'), null)

  const sanitized = parseStoredPrefs({
    version: 2,
    appearance: {
      theme: 'neon-falso',
      graphStyle: 'pie',
      graphColor: 'rainbow',
      density: 'huge',
      coverBackdrop: 'si'
    },
    layout: { focus: 'ambos' },
    music: { showInPanel: 'no', showInStatusBar: false, statusBarFormat: 'todo' },
    system: {
      showInPanel: true,
      showInStatusBar: true,
      intervalSec: 3,
      cards: { cpu: false, gpu: 'si' },
      statusBarMetrics: { cpu: true, ram: 'no', gpu: true, net: false }
    }
  })

  const def = defaultPrefs()
  assert.ok(sanitized)
  assert.equal(sanitized.appearance.theme, def.appearance.theme)
  assert.equal(sanitized.appearance.graphStyle, def.appearance.graphStyle)
  assert.equal(sanitized.appearance.graphColor, def.appearance.graphColor)
  assert.equal(sanitized.appearance.density, def.appearance.density)
  assert.equal(sanitized.appearance.coverBackdrop, def.appearance.coverBackdrop)
  assert.equal(sanitized.layout.focus, def.layout.focus)
  assert.equal(sanitized.music.showInPanel, def.music.showInPanel)
  assert.equal(sanitized.music.showInStatusBar, false)
  assert.equal(sanitized.music.statusBarFormat, def.music.statusBarFormat)
  assert.equal(sanitized.system.intervalSec, def.system.intervalSec)
  assert.equal(sanitized.system.cards.cpu, false)
  assert.equal(sanitized.system.cards.gpu, true)
  assert.equal(sanitized.system.statusBarMetrics.ram, true)
  assert.equal(sanitized.system.statusBarMetrics.gpu, true)
})

test('isValidTheme valida exactamente los 5 temas permitidos (incluido opencode)', () => {
  assert.equal(isValidTheme('macos-dark'), true)
  assert.equal(isValidTheme('macos-light'), true)
  assert.equal(isValidTheme('vercel'), true)
  assert.equal(isValidTheme('opencode'), true)
  assert.equal(isValidTheme('orca'), true)
  assert.equal(isValidTheme('dark'), false)
  assert.equal(isValidTheme(''), false)
  assert.equal(isValidTheme(null), false)
  assert.equal(isValidTheme(42), false)

  const merged = mergePrefs(defaultPrefs(), { appearance: { theme: 'opencode' } })
  assert.equal(merged.appearance.theme, 'opencode')
  const stored = parseStoredPrefs({ version: 2, appearance: { theme: 'opencode' } })
  assert.equal(stored?.appearance.theme, 'opencode')
})

test('resolvePanelModes aplica exclusión mutua entre música y sistema', () => {
  const base = defaultPrefs()
  assert.deepEqual(resolvePanelModes(base, false), { musicMode: 'compact', systemMode: 'detailed' })

  const bigMusic = mergePrefs(base, { layout: { focus: 'music' } })
  assert.deepEqual(resolvePanelModes(bigMusic, false), { musicMode: 'detailed', systemMode: 'compact' })

  // Abrir detalle de una métrica vuelve la música a compacta.
  assert.deepEqual(resolvePanelModes(bigMusic, true), { musicMode: 'compact', systemMode: 'detailed' })

  // Si se oculta el sistema, la música pasa a detallada automáticamente.
  const onlyMusic = mergePrefs(base, { system: { showInPanel: false } })
  assert.deepEqual(resolvePanelModes(onlyMusic, false), { musicMode: 'detailed', systemMode: 'hidden' })

  // Si se oculta la música, el sistema queda detallado.
  const onlySystem = mergePrefs(bigMusic, { music: { showInPanel: false } })
  assert.deepEqual(resolvePanelModes(onlySystem, false), { musicMode: 'hidden', systemMode: 'detailed' })

  // Ambos ocultos -> ambos hidden.
  const none = mergePrefs(base, { music: { showInPanel: false }, system: { showInPanel: false } })
  assert.deepEqual(resolvePanelModes(none, false), { musicMode: 'hidden', systemMode: 'hidden' })
})

test('systemBarNeedsHelper y systemPanelNeedsHelper deciden cuándo hace falta el helper nativo', () => {
  const def = defaultPrefs().system
  // Por defecto la barra solo tiene CPU y RAM -> no necesita helper.
  assert.equal(systemBarNeedsHelper(def), false)
  // Con GPU o Red en la barra sí justifica levantar helper.
  assert.equal(systemBarNeedsHelper({ ...def, statusBarMetrics: { ...def.statusBarMetrics, gpu: true } }), true)
  assert.equal(systemBarNeedsHelper({ ...def, statusBarMetrics: { ...def.statusBarMetrics, net: true } }), true)
  // Con la barra apagada nunca necesita helper.
  assert.equal(
    systemBarNeedsHelper({ ...def, showInStatusBar: false, statusBarMetrics: { cpu: true, ram: true, gpu: true, net: true } }),
    false
  )

  // Panel solo con CPU + Memoria -> no necesita helper.
  assert.equal(
    systemPanelNeedsHelper({
      ...def,
      cards: { cpu: true, memory: true, gpu: false, network: false, disk: false, processes: false }
    }),
    false
  )
  assert.equal(systemPanelNeedsHelper(def), true)
})
