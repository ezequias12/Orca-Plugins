import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cleanupStaleBinaries,
  parseSystemReply,
  SmtcWindowsBridge,
  toSession,
  validThumbnailDataUrl,
  verifyCompiledExe
} from '../src/sources/smtc-windows.ts'

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=='
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='

const raw = (extra: Record<string, unknown> = {}) => ({
  sessionId: 's',
  appId: 's',
  title: 'Tema',
  artist: 'Artista',
  album: '',
  status: 'playing',
  positionSec: 12,
  durationSec: 100,
  lastUpdatedMs: 5000,
  canPlay: true,
  canPause: true,
  canNext: false,
  canPrevious: false,
  canSeek: true,
  canShuffle: true,
  canRepeat: true,
  canVolume: false,
  shuffleActive: true,
  repeatMode: 'list',
  volume: null,
  muted: false,
  thumbnail: null,
  thumbnailKey: '',
  thumbnailUnchanged: false,
  ...extra
})

test('validThumbnailDataUrl acepta PNG/JPEG/WebP bien formados y rechaza el resto', () => {
  assert.equal(validThumbnailDataUrl(PNG), true)
  assert.equal(validThumbnailDataUrl(JPEG), true)
  assert.equal(validThumbnailDataUrl('data:image/webp;base64,UklGRg=='), true)
  assert.equal(validThumbnailDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false)
  assert.equal(validThumbnailDataUrl('https://example.com/cover.jpg'), false)
  assert.equal(validThumbnailDataUrl('data:image/png;base64,%%%'), false)
  assert.equal(validThumbnailDataUrl('data:image/png;base64,abc'), false)
  assert.equal(validThumbnailDataUrl('data:image/png;base64,'), false)
  assert.equal(validThumbnailDataUrl(`data:image/png;base64,${'A'.repeat(3_100_000)}`), false)
  assert.equal(validThumbnailDataUrl(''), false)
})

test('toSession traduce campos, shuffle/repeat, valida la carátula y normaliza números y estado', () => {
  const session = toSession(raw({ thumbnail: PNG, positionSec: '12.5', status: 'Paused' }))
  assert.equal(session?.thumbnail, PNG)
  assert.equal(session?.status, 'paused')
  assert.equal(session?.timeline.positionSec, 12.5)
  assert.equal(session?.capabilities.canNext, false)
  assert.equal(session?.capabilities.canShuffle, true)
  assert.equal(session?.capabilities.canRepeat, true)
  assert.equal(session?.shuffleActive, true)
  assert.equal(session?.repeatMode, 'list')
  assert.equal(toSession(raw({ thumbnail: 'data:image/gif;base64,R0lGODlh' }))?.thumbnail, null)
  assert.equal(toSession(raw({ positionSec: -3, durationSec: 'x' }))?.timeline.positionSec, 0)
  assert.equal(toSession(raw({ positionSec: -3, durationSec: 'x' }))?.timeline.durationSec, 0)
  assert.equal(toSession(raw({ status: 'Opened', repeatMode: 'bogus' }))?.repeatMode, null)
  assert.equal(toSession(null), null)
  assert.equal(toSession({ title: 'sin ids' }), null)
  assert.equal(toSession(raw({ sessionId: '', appId: '' })), null)
})

test('parseSystemReply normaliza red, disco, gpu y procesos', () => {
  const parsed = parseSystemReply({
    ts: 123456,
    cpuCount: 8,
    net: { rxBytes: 1000, txBytes: 500, ifCount: 1 },
    disk: { readBytes: 2000, writeBytes: 1500, drives: 2 },
    gpu: { name: 'GTX 1650 SUPER', util: 45, memUsed: 1024, memTotal: 4096, temp: 52 },
    sysTotalTicks: 999999,
    processes: [{ p: 42, c: 100, n: 'node.exe', t: 5000, m: 65536 }]
  })
  assert.equal(parsed.cpuCount, 8)
  assert.equal(parsed.net?.rxBytes, 1000)
  assert.equal(parsed.disk?.drives, 2)
  assert.equal(parsed.gpu?.temp, 52)
  assert.equal(parsed.processes?.length, 1)
  assert.equal(parsed.processes?.[0]?.n, 'node.exe')
})

test('toSession lee volumen y silencio del mezclador solo si canVolume y el número es válido', () => {
  const withVolume = toSession(raw({ canVolume: true, volume: 0.43, muted: true }))
  assert.equal(withVolume?.capabilities.canVolume, true)
  assert.equal(withVolume?.volume, 0.43)
  assert.equal(withVolume?.muted, true)

  assert.equal(toSession(raw({ canVolume: true, volume: 1.7 }))?.volume, 1)
  assert.equal(toSession(raw({ canVolume: true, volume: -0.4 }))?.volume, 0)
  assert.equal(toSession(raw({ canVolume: true, volume: 0.5 }))?.muted, false)

  const badType = toSession(raw({ canVolume: true, volume: '0.5', muted: true }))
  assert.equal(badType?.capabilities.canVolume, false)
  assert.equal(badType?.volume, null)
  assert.equal(badType?.muted, false)

  const nan = toSession(raw({ canVolume: true, volume: Number.NaN }))
  assert.equal(nan?.capabilities.canVolume, false)
  assert.equal(nan?.volume, null)

  const unsupported = toSession(raw({ canVolume: false, volume: 0.5, muted: true }))
  assert.equal(unsupported?.capabilities.canVolume, false)
  assert.equal(unsupported?.volume, null)
  assert.equal(unsupported?.muted, false)

  const legacy = toSession(raw())
  assert.equal(legacy?.capabilities.canVolume, false)
  assert.equal(legacy?.volume, null)
  assert.equal(legacy?.muted, false)
})

test('control valida y reenvía volume/mute al puente (acotando el volumen a 0..1)', async () => {
  const script = tempScript([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $cmd = $line | ConvertFrom-Json',
    "  if ($cmd.cmd -eq 'control') {",
    "    $ok = $false",
    "    if ($cmd.action -eq 'volume' -and $cmd.volume -ne $null -and $cmd.volume -ge 0 -and $cmd.volume -le 1) { $ok = $true }",
    "    if ($cmd.action -eq 'mute' -and $cmd.muted -is [bool]) { $ok = $true }",
    "    $out = '{\"id\":' + $cmd.id + ',\"ok\":' + $ok.ToString().ToLower() + '}'",
    '  } else {',
    '    $out = \'{"id":\' + $cmd.id + \',"ok":true,"sessions":[]}\'',
    '  }',
    '  [Console]::Out.WriteLine($out)',
    '  [Console]::Out.Flush()',
    '}'
  ])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 10_000 })
  try {
    assert.deepEqual(await bridge.control({ action: 'volume', volume: 0.42 }), { ok: true })
    assert.deepEqual(await bridge.control({ action: 'volume', volume: 1.7 }), { ok: true })
    assert.deepEqual(await bridge.control({ action: 'volume', volume: -3 }), { ok: true })
    assert.deepEqual(await bridge.control({ action: 'mute', muted: true }), { ok: true })
    assert.deepEqual(await bridge.control({ action: 'mute', muted: false }), { ok: true })
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('toSession resuelve la carátula sin cambios desde la caché por clave', () => {
  const unchanged = raw({ thumbnail: null, thumbnailKey: 'K1', thumbnailUnchanged: true })
  assert.equal(toSession(unchanged, (key) => (key === 'K1' ? PNG : null))?.thumbnail, PNG)
  assert.equal(toSession(unchanged, () => null)?.thumbnail, null)
  assert.equal(toSession(unchanged)?.thumbnail, null)
  assert.equal(toSession(unchanged, () => 'data:image/png;base64,%%%')?.thumbnail, null)
})

test('sin Windows no spawnea nada: problema claro, control rechazado y system null', async () => {
  const bridge = new SmtcWindowsBridge({ platform: 'linux' })
  assert.deepEqual(await bridge.poll(), { sessions: [], problem: 'Solo disponible en Windows (SMTC)' })
  assert.deepEqual(await bridge.control({ action: 'toggle' }), { ok: false, error: 'Solo disponible en Windows (SMTC)' })
  assert.equal(await bridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true }), null)
  bridge.stop()
})

function tempScript(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'now-playing-test-'))
  const file = join(dir, 'bridge.ps1')
  writeFileSync(file, lines.join('\n'), 'utf8')
  return file
}

const cleanup = (file: string) => rmSync(dirname(file), { recursive: true, force: true })

test('la carátula viaja una vez y después se resuelve desde la caché del cliente', async () => {
  const sessionJson = (thumb: string, unchanged: boolean) =>
    '{"sessionId":"s","appId":"s","title":"T","artist":"A","album":"","status":"playing","positionSec":1,' +
    '"durationSec":10,"lastUpdatedMs":1,"canPlay":true,"canPause":true,"canNext":true,"canPrevious":true,' +
    `"canSeek":true,"thumbnail":${thumb},"thumbnailKey":"K1","thumbnailUnchanged":${unchanged}}`
  const script = tempScript([
    '$n = 0',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $n++',
    '  $cmd = $line | ConvertFrom-Json',
    "  if ($cmd.cmd -eq 'poll') {",
    `    $body = if ($n -eq 1) { '${sessionJson(`"${PNG}"`, false)}' } else { '${sessionJson('null', true)}' }`,
    `    $out = '{"id":' + $cmd.id + ',"ok":true,"sessions":[' + $body + ']}'`,
    '    [Console]::Out.WriteLine($out)',
    '    [Console]::Out.Flush()',
    '  }',
    '}'
  ])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 10_000 })
  try {
    const first = await bridge.poll()
    assert.equal(first.sessions[0]?.thumbnail, PNG)
    const second = await bridge.poll()
    assert.equal(second.sessions[0]?.thumbnail, PNG)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('un puente que no responde vence por timeout y se corta limpio', async () => {
  const script = tempScript(['while ($null -ne [Console]::In.ReadLine()) { Start-Sleep -Seconds 30 }'])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 300 })
  try {
    let message = ''
    try {
      await bridge.poll()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    assert.match(message, /tardó demasiado/)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('una salida corrupta gigante corta el puente en vez de crecer sin límite', async () => {
  const script = tempScript([
    'while ($null -ne [Console]::In.ReadLine()) {',
    "  [Console]::Out.Write(('x' * 7000000))",
    '  [Console]::Out.Flush()',
    '  Start-Sleep -Seconds 30',
    '}'
  ])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 10_000 })
  try {
    let message = ''
    try {
      await bridge.poll()
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    assert.match(message, /superó el límite/)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('si el .exe existe pero falla al arrancar, cae al script PowerShell en el próximo sondeo', async () => {
  const script = tempScript([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $cmd = $line | ConvertFrom-Json',
    '  $out = \'{"id":\' + $cmd.id + \',"ok":true,"sessions":[]}\'',
    '  [Console]::Out.WriteLine($out)',
    '  [Console]::Out.Flush()',
    '}'
  ])
  const badExe = join(dirname(script), 'broken.exe')
  writeFileSync(badExe, 'not-a-pe-executable', 'utf8')
  const logs: string[] = []
  const bridge = new SmtcWindowsBridge({
    platform: 'win32',
    exePath: badExe,
    scriptPath: script,
    timeoutMs: 10_000,
    log: (m) => logs.push(m)
  })
  try {
    const recovered = await bridge.poll()
    assert.deepEqual(recovered, { sessions: [], problem: null })
    assert.equal(logs.length, 1)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('música y sistema comparten un solo proceso helper y solo lo cierran cuando ambos se detienen', async () => {
  const script = tempScript([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $cmd = $line | ConvertFrom-Json',
    "  if ($cmd.cmd -eq 'system') {",
    '    $out = \'{"id":\' + $cmd.id + \',"ok":true,"ts":1000,"cpuCount":4,"net":{"rxBytes":10,"txBytes":20,"ifCount":1}}\'',
    '  } else {',
    '    $out = \'{"id":\' + $cmd.id + \',"ok":true,"sessions":[]}\'',
    '  }',
    '  [Console]::Out.WriteLine($out)',
    '  [Console]::Out.Flush()',
    '}'
  ])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 10_000 })
  const music = bridge.musicConsumer()
  const sys = bridge.systemConsumer()
  try {
    const [mRes, sRes] = await Promise.all([
      music.poll(),
      sys.sample({ net: true, disk: false, gpu: false, processes: false })
    ])
    assert.deepEqual(mRes, { sessions: [], problem: null })
    assert.equal(sRes?.net?.rxBytes, 10)
    assert.equal(bridge.isRunning, true)

    // Soltar música NO apaga el proceso porque sistema sigue activo.
    music.stop()
    assert.equal(bridge.isRunning, true)

    // Soltar sistema sí apaga el proceso compartido.
    sys.stop()
    assert.equal(bridge.isRunning, false)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('releaseConsumer con pedido en vuelo cierra el helper apenas responde sin dejar huérfanos (regresión P1 #8)', async () => {
  const script = tempScript([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $cmd = $line | ConvertFrom-Json',
    '  Start-Sleep -Milliseconds 150',
    '  $out = \'{"id":\' + $cmd.id + \',"ok":true,"sessions":[]}\'',
    '  [Console]::Out.WriteLine($out)',
    '  [Console]::Out.Flush()',
    '}'
  ])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 10_000 })
  const music = bridge.musicConsumer()
  try {
    const inflight = music.poll()
    // Soltar consumidor mientras el pedido sigue en vuelo.
    await new Promise((r) => setTimeout(r, 40))
    music.stop()
    const res = await inflight
    assert.deepEqual(res, { sessions: [], problem: null })
    // Apenas se resolvió el pedido pendiente, el proceso debe haberse cerrado automáticamente.
    assert.equal(bridge.isRunning, false)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('verifyCompiledExe valida cabecera PE + SHA-256 y cleanupStaleBinaries borra solo ejecutables viejos propios (regresión P1 #9)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'now-playing-bin-test-'))
  try {
    const keepName = 'orca-centro-control-bridge-abcdef123456.exe'
    const oldName = 'orca-centro-control-bridge-000000111111.exe'
    const otherName = 'otro-archivo.exe'
    const keepPath = join(dir, keepName)
    const keepHash = `${keepPath}.sha256`
    const oldPath = join(dir, oldName)
    const oldHash = `${oldPath}.sha256`
    const otherPath = join(dir, otherName)

    const fakePe = Buffer.alloc(8192, 0x90)
    fakePe[0] = 0x4d // M
    fakePe[1] = 0x5a // Z
    const sha = createHash('sha256').update(fakePe).digest('hex')

    writeFileSync(keepPath, fakePe)
    writeFileSync(keepHash, `abcdef123456:${sha}\n`, 'utf8')
    assert.equal(verifyCompiledExe(keepPath, keepHash, 'abcdef123456'), true)
    // Hash de fuente distinto -> rechazado.
    assert.equal(verifyCompiledExe(keepPath, keepHash, '999999999999'), false)

    // Binario alterado -> rechazado.
    writeFileSync(oldPath, Buffer.alloc(8192, 0x00))
    writeFileSync(oldHash, `000000111111:${sha}\n`, 'utf8')
    assert.equal(verifyCompiledExe(oldPath, oldHash, '000000111111'), false)

    // Archivo ajeno que no coincide con el patrón exacto -> nunca se borra.
    writeFileSync(otherPath, fakePe)
    const removed = cleanupStaleBinaries(dir, keepName, false)
    assert.equal(removed, 2) // oldPath + oldHash
    assert.equal(existsSync(keepPath), true)
    assert.equal(existsSync(keepHash), true)
    assert.equal(existsSync(oldPath), false)
    assert.equal(existsSync(oldHash), false)
    assert.equal(existsSync(otherPath), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('WindowsBridge.cs compila con verificación atómica y responde 35 sondeos SMTC seguidos sin fallar', async () => {
  if (process.platform !== 'win32') return
  const binDir = mkdtempSync(join(tmpdir(), 'now-playing-smoke-'))
  const bridge = new SmtcWindowsBridge({ platform: 'win32', binDir, timeoutMs: 15_000 })
  try {
    for (let i = 0; i < 35; i += 1) {
      const res = await bridge.poll()
      assert.equal(res.problem, null)
      assert.ok(Array.isArray(res.sessions))
    }
    const sys = await bridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true })
    assert.ok(sys)
    assert.ok(sys.cpuCount >= 1)
  } finally {
    bridge.stop()
    await new Promise((r) => setTimeout(r, 80))
    rmSync(binDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P1-A: poll()+stop() y bridge.stop() en el mismo tick nunca lanzan ERR_STREAM_WRITE_AFTER_END ni mueren sin capturar', async () => {
  const script = tempScript([
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'while ($null -ne ($line = [Console]::In.ReadLine())) {',
    '  $cmd = $line | ConvertFrom-Json',
    "  if ($cmd.cmd -eq 'system') {",
    '    $out = \'{"id":\' + $cmd.id + \',"ok":true,"ts":1000,"cpuCount":4,"net":{"rxBytes":10,"txBytes":20,"ifCount":1}}\'',
    '  } else {',
    '    $out = \'{"id":\' + $cmd.id + \',"ok":true,"sessions":[]}\'',
    '  }',
    '  [Console]::Out.WriteLine($out)',
    '  [Console]::Out.Flush()',
    '}'
  ])
  const bridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, scriptPath: script, timeoutMs: 10_000 })
  const music = bridge.musicConsumer()
  const sys = bridge.systemConsumer()
  try {
    // Levantar el proceso primero para reproducir exactamente la carrera del juez 2 (caso 3B).
    await music.poll()
    assert.equal(bridge.isRunning, true)

    // Caso 1: music.poll() + sys.sample() + music.stop() + sys.stop() en el mismo tick (antes del microtask de write).
    const p1 = music.poll()
    const p2 = sys.sample({ net: true, disk: false, gpu: false, processes: false })
    music.stop()
    sys.stop()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(r1, { sessions: [], problem: null })
    assert.equal(r2?.net?.rxBytes, 10)
    assert.equal(bridge.isRunning, false)

    // Caso 2: hard bridge.stop() en el mismo tick que un request sobre proceso levantado -> rechaza limpio sin crash.
    await music.poll()
    assert.equal(bridge.isRunning, true)
    const aborted = music.poll()
    bridge.stop()
    let rejectedMsg = ''
    try {
      await aborted
    } catch (error) {
      rejectedMsg = error instanceof Error ? error.message : String(error)
    }
    assert.match(rejectedMsg, /detenido|cerró/i)
    assert.equal(bridge.isRunning, false)
  } finally {
    bridge.stop()
    cleanup(script)
  }
})

test('P1-B: compilaciones concurrentes y .exe bloqueado nunca corrompen .sha256 en disco', async () => {
  if (process.platform !== 'win32') return
  const baseDir = mkdtempSync(join(tmpdir(), 'now-playing-p1b-'))
  const concDir = join(baseDir, 'conc')
  const raceDir = join(baseDir, 'race')
  mkdirSync(concDir, { recursive: true })
  mkdirSync(raceDir, { recursive: true })
  const logs1: string[] = []
  const logs2: string[] = []
  const c1 = new SmtcWindowsBridge({ platform: 'win32', binDir: concDir, timeoutMs: 20_000, log: (m) => logs1.push(m) })
  const c2 = new SmtcWindowsBridge({ platform: 'win32', binDir: concDir, timeoutMs: 20_000, log: (m) => logs2.push(m) })
  const bA = new SmtcWindowsBridge({ platform: 'win32', binDir: raceDir, timeoutMs: 20_000 })
  const logsB: string[] = []
  const bB = new SmtcWindowsBridge({ platform: 'win32', binDir: raceDir, timeoutMs: 20_000, log: (m) => logsB.push(m) })
  try {
    // 1. Dos instancias compilando al mismo tiempo sobre binDir vacío.
    const [r1, r2] = await Promise.all([c1.poll(), c2.poll()])
    assert.equal(r1.problem, null)
    assert.equal(r2.problem, null)
    assert.equal(c1.isUsingNativeHelper, true)
    assert.equal(c2.isUsingNativeHelper, true)
    assert.equal(logs1.some((l) => l.includes('PowerShell')), false)
    assert.equal(logs2.some((l) => l.includes('PowerShell')), false)

    const exeFiles = readdirSync(concDir).filter((f) => f.endsWith('.exe'))
    assert.equal(exeFiles.length, 1)
    const exePath = join(concDir, exeFiles[0]!)
    const hashPath = `${exePath}.sha256`
    const storedKey = readFileSync(hashPath, 'utf8').trim().split(':')[0]!
    assert.equal(verifyCompiledExe(exePath, hashPath, storedKey), true)

    // 2. Carrera exacta del juez (Test 3b): A tiene .exe bloqueado; .sha256 se borra justo antes de B y vuelve 50 ms después.
    await bA.poll()
    assert.equal(bA.isUsingNativeHelper, true)
    const raceExe = join(raceDir, readdirSync(raceDir).find((f) => f.endsWith('.exe'))!)
    const raceHash = `${raceExe}.sha256`
    const validHash = readFileSync(raceHash, 'utf8')
    const raceKey = validHash.trim().split(':')[0]!
    rmSync(raceHash)
    const pB = bB.poll()
    setTimeout(() => writeFileSync(raceHash, validHash, 'utf8'), 50)
    await pB
    assert.equal(readFileSync(raceHash, 'utf8').trim(), validHash.trim())
    assert.equal(verifyCompiledExe(raceExe, raceHash, raceKey), true)
    assert.equal(bB.isUsingNativeHelper, true)
    assert.equal(logsB.some((l) => l.includes('PowerShell')), false)
  } finally {
    c1.stop()
    c2.stop()
    bA.stop()
    bB.stop()
    await new Promise((r) => setTimeout(r, 120))
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('P1-C: fallo transitorio de csc recupera tras enfriamiento, reintento es acotado y cancelación por stop() no cuenta como fallo', async () => {
  if (process.platform !== 'win32') return
  const baseDir = mkdtempSync(join(tmpdir(), 'now-playing-p1c-'))
  const realCs = fileURLToPath(new URL('../src/sources/WindowsBridge.cs', import.meta.url))
  const tmpCs = join(baseDir, 'TransientBridge.cs')
  writeFileSync(tmpCs, 'this is invalid C#;', 'utf8')
  let fakeNow = 1000
  const logs: string[] = []
  const b1 = new SmtcWindowsBridge({
    platform: 'win32',
    csPath: tmpCs,
    binDir: join(baseDir, 'bin1'),
    retryDelaysMs: [100, 200],
    now: () => fakeNow,
    timeoutMs: 15_000,
    log: (m) => logs.push(m)
  })
  const bCancel = new SmtcWindowsBridge({
    platform: 'win32',
    binDir: join(baseDir, 'bin-cancel'),
    retryDelaysMs: [5000],
    timeoutMs: 15_000
  })
  const bBound = new SmtcWindowsBridge({
    platform: 'win32',
    csPath: tmpCs,
    binDir: join(baseDir, 'bin-bound'),
    retryDelaysMs: [50],
    now: () => fakeNow,
    timeoutMs: 15_000
  })
  try {
    // 1. Fallo transitorio: cae a PowerShell y registra 1 fallo transitorio.
    await b1.poll()
    assert.equal(b1.isUsingNativeHelper, false)
    assert.equal(b1.getDiagnostics().transientFailures, 1)

    // Arreglar el fuente mientras sigue dentro del enfriamiento -> todavía no reintenta.
    writeFileSync(tmpCs, readFileSync(realCs, 'utf8'), 'utf8')
    fakeNow += 40
    await b1.poll()
    assert.equal(b1.isUsingNativeHelper, false)

    // Vencido el enfriamiento -> recupera automáticamente el helper nativo C# sin reiniciar.
    fakeNow += 100
    const sys = await b1.sampleSystem({ net: true, disk: false, gpu: false, processes: false })
    assert.ok(sys)
    assert.equal(b1.isUsingNativeHelper, true)
    assert.equal(b1.getDiagnostics().transientFailures, 0)

    // 2. Cancelación por stop() durante compilación NO cuenta como fallo ni degrada el siguiente arranque.
    const interrupted = bCancel.poll().catch((e) => (e instanceof Error ? e.message : String(e)))
    await new Promise((r) => setTimeout(r, 40))
    bCancel.stop()
    await interrupted
    assert.equal(bCancel.getDiagnostics().transientFailures, 0)
    const afterCancel = await bCancel.sampleSystem({ net: true, disk: false, gpu: false, processes: false })
    assert.ok(afterCancel)
    assert.equal(bCancel.isUsingNativeHelper, true)

    // 3. Reintento acotado: si sigue fallando, agota retryDelaysMs y deja de reintentar en bucle.
    writeFileSync(tmpCs, 'still invalid C#;', 'utf8')
    await bBound.poll() // fallo 1 (programa retry a +50ms)
    assert.equal(bBound.getDiagnostics().transientFailures, 1)
    fakeNow += 100
    await bBound.poll() // fallo 2 (> retryDelaysMs.length=1, acotado!)
    assert.equal(bBound.getDiagnostics().transientFailures, 2)
    fakeNow += 100_000
    await bBound.poll() // ya agotado: no vuelve a incrementar fallos
    assert.equal(bBound.getDiagnostics().transientFailures, 2)
  } finally {
    b1.stop()
    bCancel.stop()
    bBound.stop()
    await new Promise((r) => setTimeout(r, 120))
    rmSync(baseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
