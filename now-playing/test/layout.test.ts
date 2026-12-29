import { assert, test } from 'orca/testing'
import { layoutFromDrag, resolveZones, splitForCompactSystem, SYSTEM_MIN } from '../src/core/layout.ts'
import { defaultPrefs, mergePrefs } from '../src/core/prefs.ts'

const withSplit = (split: number) => mergePrefs(defaultPrefs(), { layout: { focus: 'music', split } })

test('resolveZones adapta cada zona al alto que le toca', () => {
  assert.deepEqual(resolveZones(defaultPrefs(), 900), { musicMode: 'compact', systemMode: 'detailed', musicPx: null })
  assert.deepEqual(resolveZones(withSplit(0.4), 900), { musicMode: 'detailed', systemMode: 'detailed', musicPx: 360 })
  assert.deepEqual(resolveZones(withSplit(0.7), 900), { musicMode: 'detailed', systemMode: 'compact', musicPx: 630 })
  assert.equal(resolveZones(withSplit(0.95), 900).musicPx, 900 - SYSTEM_MIN)
  // Panel demasiado bajo para las dos: la música vuelve a la fila compacta.
  assert.equal(resolveZones(withSplit(0.6), 240).musicMode, 'compact')
})

test('resolveZones reserva alto para el detalle de una métrica', () => {
  assert.deepEqual(resolveZones(withSplit(0.8), 900, true), { musicMode: 'detailed', systemMode: 'detailed', musicPx: 570 })
  assert.equal(resolveZones(withSplit(0.8), 450, true).musicMode, 'compact')
})

test('resolveZones ignora el divisor cuando hay una sola sección', () => {
  const solo = mergePrefs(withSplit(0.4), { system: { showInPanel: false } })
  assert.deepEqual(resolveZones(solo, 900), { musicMode: 'detailed', systemMode: 'hidden', musicPx: null })
})

test('layoutFromDrag encaja en compacta y respeta mínimos', () => {
  const current = { focus: 'music' as const, split: 0.5 }
  assert.deepEqual(layoutFromDrag(60, 900, current), { focus: 'system', split: 0.5 })
  assert.deepEqual(layoutFromDrag(450, 900, current), { focus: 'music', split: 0.5 })
  assert.equal(resolveZones(mergePrefs(defaultPrefs(), { layout: layoutFromDrag(2000, 900, current) }), 900).musicPx, 800)
  assert.deepEqual(layoutFromDrag(450, 0, current), current)
})

test('splitForCompactSystem siempre deja el sistema compacto', () => {
  for (const height of [500, 900, 1300, 2000]) {
    assert.equal(resolveZones(withSplit(splitForCompactSystem(height, 0.3)), height).systemMode, 'compact')
  }
})

test('mergePrefs valida layout.split', () => {
  assert.equal(withSplit(0.42).layout.split, 0.42)
  assert.equal(withSplit(7).layout.split, 0.95)
  assert.equal(mergePrefs(defaultPrefs(), { layout: { split: 'x' } }).layout.split, defaultPrefs().layout.split)
  assert.equal(mergePrefs(defaultPrefs(), { layout: { split: Number.NaN } }).layout.split, defaultPrefs().layout.split)
})
