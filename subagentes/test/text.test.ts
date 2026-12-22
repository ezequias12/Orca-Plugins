import { assert, test } from 'orca/testing'
import { chatPrint, clip, folderName, modelName, providerOf, purposeOf, timeOf } from '../src/core/text.ts'

test('el propósito sale de la sección Goal cuando el prompt la tiene', () => {
  const prompt = 'Task G1\n\n## Context\n\nYou are a worker.\n\n## Goal\n\nMake the `13` tests\npass.\n\n## Files\n\n- a.rs'
  assert.equal(purposeOf(prompt, 'Task G1'), 'Make the 13 tests pass.')
  assert.equal(purposeOf('# Objetivo\nArreglar el login', 'x'), 'Arreglar el login')
})

test('sin sección, el propósito es el comienzo del prompt sin repetir el título', () => {
  assert.equal(purposeOf('Fix login: the button is dead', 'Fix login'), 'the button is dead')
  assert.equal(purposeOf('Read these pages', 'Fetch pages'), 'Read these pages')
  assert.equal(purposeOf('', 'x'), '')
})

test('recorta en una palabra entera', () => {
  assert.equal(clip('uno dos tres', 9), 'uno dos…')
  assert.equal(clip('corto', 9), 'corto')
})

test('nombres de modelo legibles', () => {
  assert.equal(modelName('claude-haiku-5-5'), 'Haiku 5.5')
  assert.equal(modelName('claude-haiku-4-5-20251001'), 'Haiku 4.5')
  assert.equal(modelName('claude-opus-5'), 'Opus 5')
  assert.equal(modelName('opencode/muse-ember-1.1-free#max'), 'muse-ember-1.1-free max')
  assert.equal(modelName('gemini-helium', 'xhigh'), 'gemini-helium xhigh')
  assert.equal(modelName(null), '')
})

test('las fechas sin zona de Orca son UTC', () => {
  assert.equal(timeOf('2026-12-19 16:36:48'), Date.UTC(2026, 11, 19, 16, 36, 48))
  assert.equal(timeOf('2026-12-19T16:43:48.968Z'), Date.UTC(2026, 11, 19, 16, 43, 48, 968))
  assert.equal(timeOf('nada'), null)
  assert.equal(timeOf(null), null)
})

test('carpeta de una ruta de Windows o Unix', () => {
  assert.equal(folderName('D:\\PROYECTOS\\web\\'), 'web')
  assert.equal(folderName('/home/a/api'), 'api')
})

test('detecta el proveedor desde el agente, el modelo o la fuente', () => {
  assert.equal(providerOf('claude'), 'claude')
  assert.equal(providerOf('antigravity'), 'antigravity')
  assert.equal(providerOf('agy'), 'antigravity')
  assert.equal(providerOf('opencode'), 'opencode')
  assert.equal(providerOf('opencode2'), 'opencode')
  assert.equal(providerOf('codex'), 'codex')
  assert.equal(providerOf('web-fetch', null, 'claude'), 'claude')
  assert.equal(providerOf('', 'gemini-helium', 'orca'), 'antigravity')
  assert.equal(providerOf('', 'opencode/muse-ember-1.1-free#max', 'orca'), 'opencode')
  assert.equal(providerOf('', 'claude-opus-5-5', 'orca'), 'claude')
  assert.equal(providerOf('', '', 'orca'), 'other')
})

test('la huella une el panel de un chat con su carpeta', () => {
  assert.equal(chatPrint('aaaabbbb-cccc-4ddd-8eee-ffff00001111'), chatPrint('aaaabbbbcccc7ddd1eeeffff00001111'))
  assert.notEqual(chatPrint('aaaabbbb-cccc-4ddd-8eee-ffff00001111'), chatPrint('baaabbbbcccc7ddd1eeeffff00001111'))
  assert.equal(chatPrint('terminal-1'), '')
})
