import { afterEach, assert, test } from 'orca/testing'
import { defaultPrefs } from '../src/core/prefs.ts'
import type { SystemHelperReply, SystemHelperRequest, SystemHelperSource } from '../src/sources/smtc-windows.ts'
import { SystemFeed } from '../src/system/feed.ts'
import type { SystemStatusBarUpdate } from '../src/system/model.ts'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

class FakeHelper implements SystemHelperSource {
  calls: SystemHelperRequest[] = []
  stops = 0
  ts = 1000
  rx = 10_000
  tx = 5_000
  readB = 20_000
  writeB = 10_000
  gpuMissing = false
  unsupported = false

  async sample(req: SystemHelperRequest): Promise<SystemHelperReply | null> {
    this.calls.push({ ...req })
    if (this.unsupported) return { unsupported: true, ts: this.ts, cpuCount: 4 }
    this.ts += 1000
    this.rx += 2048
    this.tx += 1024
    this.readB += 8192
    this.writeB += 4096
    return {
      ts: this.ts,
      cpuCount: 4,
      net: req.net ? { rxBytes: this.rx, txBytes: this.tx, ifCount: 1 } : undefined,
      disk: req.disk ? { readBytes: this.readB, writeBytes: this.writeB, drives: 1 } : undefined,
      gpu: req.gpu
        ? this.gpuMissing
          ? null
          : { name: 'Demo GPU', util: 20, memUsed: 512_000_000, memTotal: 4_000_000_000, temp: 45 }
        : undefined,
      sysTotalTicks: this.ts * 1000,
      processes: req.processes ? [{ p: 10, c: 1, n: 'node.exe', t: this.ts * 100, m: 120_000_000 }] : undefined
    }
  }

  stop(): void {
    this.stops += 1
  }
}

let feed: SystemFeed | undefined

afterEach(() => {
  feed?.stop()
  feed = undefined
})

test('con solo la barra de CPU/RAM encendida NO levanta el helper', async () => {
  const helper = new FakeHelper()
  const bars: SystemStatusBarUpdate[] = []
  let osCalls = 0
  let fakeNow = 10_000
  const prefs = {
    ...defaultPrefs().system,
    showInPanel: true,
    showInStatusBar: true,
    statusBarMetrics: { cpu: true, ram: true, gpu: false, net: false }
  }
  feed = new SystemFeed({
    helper,
    prefs,
    now: () => (fakeNow += 4000),
    readOs: () => {
      osCalls += 1
      return {
        cpus: [{ user: osCalls * 200, nice: 0, sys: 0, idle: osCalls * 800, irq: 0 }],
        totalMem: 16 * 1024 ** 3,
        freeMem: 8 * 1024 ** 3
      }
    },
    readDiskSpace: async () => null,
    onStatusBar: (u) => bars.push(u),
    intervalScale: 0.005,
    idleGraceMs: 10,
    holdMs: 50
  })

  await wait(45)
  assert.ok(osCalls >= 2, `osCalls=${osCalls}`)
  assert.equal(helper.calls.length, 0)
  assert.ok(bars.some((b) => b.visible && b.text.includes('CPU') && b.text.includes('RAM')))
})

test('habilitar GPU o Red en la barra sí consulta al helper con el panel cerrado', async () => {
  const helper = new FakeHelper()
  const prefs = {
    ...defaultPrefs().system,
    showInPanel: false,
    showInStatusBar: true,
    statusBarMetrics: { cpu: true, ram: true, gpu: true, net: false }
  }
  feed = new SystemFeed({
    helper,
    prefs,
    readOs: () => ({
      cpus: [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }],
      totalMem: 16 * 1024 ** 3,
      freeMem: 8 * 1024 ** 3
    }),
    readDiskSpace: async () => null,
    intervalScale: 0.005,
    idleGraceMs: 10
  })

  await wait(40)
  assert.ok(helper.calls.length >= 1)
  assert.equal(helper.calls[0]!.gpu, true)
  assert.equal(helper.calls[0]!.processes, false)
})

test('ciclo de vida: arranca con watch, pausa detiene sondeos y libera helper, deshabilitado no sondea', async () => {
  const helper = new FakeHelper()
  let osCalls = 0
  const prefs = {
    ...defaultPrefs().system,
    showInPanel: true,
    showInStatusBar: false
  }
  feed = new SystemFeed({
    helper,
    prefs,
    readOs: () => {
      osCalls += 1
      return {
        cpus: [{ user: osCalls * 100, nice: 0, sys: 0, idle: osCalls * 900, irq: 0 }],
        totalMem: 16 * 1024 ** 3,
        freeMem: 8 * 1024 ** 3
      }
    },
    readDiskSpace: async () => ({ mount: 'C:', usedBytes: 100, totalBytes: 200, percent: 50 }),
    intervalScale: 0.005,
    idleGraceMs: 15,
    holdMs: 60
  })

  // Sin watcher y barra apagada -> cero sondeos.
  await wait(35)
  assert.equal(osCalls, 0)
  assert.equal(helper.calls.length, 0)

  // Con watch -> arranca y devuelve snapshot con GPU y procesos.
  const first = await feed.watch(null)
  assert.ok(first.snapshot)
  assert.ok(osCalls >= 1)
  assert.ok(helper.calls.length >= 1)

  // Pausar -> cero sondeos nuevos y libera helper tras gracia.
  feed.setPaused(true)
  await wait(45)
  const frozenOs = osCalls
  const frozenHelper = helper.calls.length
  assert.ok(helper.stops >= 1)
  await wait(35)
  assert.equal(osCalls, frozenOs)
  assert.equal(helper.calls.length, frozenHelper)

  // Reanudar + watcher vuelve a muestrear.
  feed.setPaused(false)
  const unpaused = await feed.watch(first.rev)
  assert.ok(unpaused.snapshot)
  const sampled = await feed.watch(unpaused.rev)
  assert.ok(sampled.snapshot)
  assert.ok(osCalls > frozenOs)
})

test('watch consecutivo respeta intervalSec y no dispara un bucle acelerado', async () => {
  let osCalls = 0
  feed = new SystemFeed({
    prefs: { ...defaultPrefs().system, showInPanel: true, showInStatusBar: false, intervalSec: 2 },
    readOs: () => {
      osCalls += 1
      return {
        cpus: [{ user: osCalls * 100, nice: 0, sys: 0, idle: osCalls * 900, irq: 0 }],
        totalMem: 16 * 1024 ** 3,
        freeMem: 8 * 1024 ** 3
      }
    },
    readDiskSpace: async () => null,
    intervalScale: 0.04, // 2s * 0.04 = 80ms por tick
    idleGraceMs: 200,
    holdMs: 30
  })

  const first = await feed.watch(null)
  // Esperar la calibración inicial (tick 2 con primer delta de CPU).
  const calibrated = await feed.watch(first.rev)
  assert.ok(calibrated.snapshot)
  assert.notEqual(calibrated.snapshot.cpu?.total, null)
  const callsAfterCalibration = osCalls
  // Llamar watch dentro de los primeros 30ms (antes del próximo tick de 80ms)
  // NO debe disparar nuevos ticks inmediatos.
  const quiet = await feed.watch(calibrated.rev)
  assert.equal(quiet.snapshot, null)
  assert.equal(osCalls, callsAfterCalibration)
})

test('intervalSec=1 y 2 se respetan con la barra de estado de sistema activa (regresión P0 #2)', async () => {
  let osCalls = 0
  feed = new SystemFeed({
    prefs: { ...defaultPrefs().system, showInPanel: true, showInStatusBar: true, intervalSec: 1 },
    readOs: () => {
      osCalls += 1
      return {
        cpus: [{ user: osCalls * 120, nice: 0, sys: 0, idle: osCalls * 880, irq: 0 }],
        totalMem: 16 * 1024 ** 3,
        freeMem: 8 * 1024 ** 3
      }
    },
    readDiskSpace: async () => null,
    // intervalSec=1 => 50ms en modo panel vs 150ms en modo barra (3s * 0.05)
    intervalScale: 0.05,
    calibrationDelayMs: 350,
    idleGraceMs: 200,
    holdMs: 500
  })

  // Calentar barra + calibración inicial.
  let out = await feed.watch(null)
  out = await feed.watch(out.rev)

  // Medir 3 ticks seguidos con watch() mientras la barra sigue activa:
  // si quedara clavado en 3 s (150ms), cada tick tardaría ~150ms; a 1 s real tarda ~50ms.
  const dts: number[] = []
  for (let i = 0; i < 3; i += 1) {
    const t0 = Date.now()
    out = await feed.watch(out.rev)
    dts.push(Date.now() - t0)
    assert.ok(out.snapshot)
  }
  const avgDt = dts.reduce((a, b) => a + b, 0) / dts.length
  assert.ok(avgDt < 105, `esperaba ~50ms (1 s escalado) y no ~150ms (3 s): dts=${JSON.stringify(dts)}`)
})

test('apertura desde barra-only dispara helper inmediato, sin ceros falsos en tick 1 y calibra rápido (regresión P0 #3/#4)', async () => {
  const helper = new FakeHelper()
  let osCalls = 0
  feed = new SystemFeed({
    helper,
    prefs: {
      ...defaultPrefs().system,
      showInPanel: true,
      showInStatusBar: true,
      intervalSec: 5, // lento a propósito para probar que al abrir el panel no espera 5 s
      statusBarMetrics: { cpu: true, ram: true, gpu: false, net: false }
    },
    readOs: () => {
      osCalls += 1
      return {
        cpus: [{ user: osCalls * 100, nice: 0, sys: 0, idle: osCalls * 900, irq: 0 }],
        totalMem: 16 * 1024 ** 3,
        freeMem: 8 * 1024 ** 3
      }
    },
    readDiskSpace: async () => ({ mount: 'C:', usedBytes: 100, totalBytes: 200, percent: 50 }),
    intervalScale: 0.08, // 5s -> 400ms, calibración 350ms -> 28ms
    calibrationDelayMs: 350,
    idleGraceMs: 20,
    holdMs: 500
  })

  // Arranca solo barra: al menos 1 lectura de os, 0 del helper, soporte en pending.
  await wait(30)
  assert.ok(osCalls >= 1)
  assert.equal(helper.calls.length, 0)
  assert.equal(feed.getSnapshot().support.gpu, 'pending')
  assert.equal(feed.getSnapshot().support.network, 'pending')

  // Abre panel: watch(null) devuelve el snapshot actual sin bloquear y dispara el helper al instante.
  const tOpen = Date.now()
  const initial = await feed.watch(null)
  assert.ok(initial.snapshot)

  // Siguiente watch trae tick 1 del helper: soporte available, GPU ya con dato, red/disco/proc.cpu en null (NUNCA 0 falso).
  const tick1 = await feed.watch(initial.rev)
  assert.ok(tick1.snapshot)
  assert.equal(tick1.snapshot.support.gpu, 'available')
  assert.equal(tick1.snapshot.support.network, 'available')
  assert.equal(tick1.snapshot.gpu?.util, 20)
  assert.equal(tick1.snapshot.network?.rxBps, null)
  assert.equal(tick1.snapshot.network?.txBps, null)
  assert.equal(tick1.snapshot.disk?.readBps, null)
  assert.equal(tick1.snapshot.processesByCpu[0]?.cpu, null)
  const lastHist1 = tick1.snapshot.history.at(-1)!
  assert.equal(lastHist1.netRx, null)
  assert.equal(lastHist1.diskRead, null)

  // Calibración rápida (< 150ms, mucho antes del intervalo de 400ms): ya hay deltas reales no nulos.
  const tick2 = await feed.watch(tick1.rev)
  const totalElapsed = Date.now() - tOpen
  assert.ok(tick2.snapshot)
  assert.ok(totalElapsed < 250, `calibración tardó ${totalElapsed}ms`)
  assert.equal(tick2.snapshot.network?.rxBps, 2048)
  assert.equal(tick2.snapshot.disk?.readBps, 8192)
  assert.notEqual(tick2.snapshot.processesByCpu[0]?.cpu, null)
})

test('al cerrar el panel y detener el helper no quedan valores congelados ni mesetas en el historial (regresión P0 #4)', async () => {
  const helper = new FakeHelper()
  let osCalls = 0
  feed = new SystemFeed({
    helper,
    prefs: {
      ...defaultPrefs().system,
      showInPanel: true,
      showInStatusBar: true,
      intervalSec: 1,
      statusBarMetrics: { cpu: true, ram: true, gpu: false, net: false }
    },
    readOs: () => {
      osCalls += 1
      return {
        cpus: [{ user: osCalls * 100, nice: 0, sys: 0, idle: osCalls * 900, irq: 0 }],
        totalMem: 16 * 1024 ** 3,
        freeMem: 8 * 1024 ** 3
      }
    },
    readDiskSpace: async () => null,
    intervalScale: 0.01,
    idleGraceMs: 10,
    holdMs: 200
  })

  // Abrir panel y calibrar hasta tener red/disco reales.
  let out = await feed.watch(null)
  while (!out.snapshot?.network || out.snapshot.network.rxBps === null) {
    out = await feed.watch(out.rev)
  }
  assert.ok((out.snapshot.network.rxBps ?? 0) > 0)

  // Cerrar panel (no hay más watch) mientras la barra sigue muestreando CPU/RAM.
  await wait(80)
  assert.ok(helper.stops >= 1)
  const afterIdle = feed.getSnapshot()
  assert.equal(afterIdle.network, null)
  assert.equal(afterIdle.disk, null)
  // Las últimas entradas del historial mientras el panel estuvo cerrado deben ser null (hueco), no mesetas repetidas.
  const tail = afterIdle.history.slice(-2)
  assert.ok(tail.length >= 1)
  for (const sample of tail) {
    assert.equal(sample.netRx, null)
    assert.equal(sample.diskRead, null)
  }
})

test('helper que confirma GPU ausente o plataforma sin soporte actualiza support a unsupported', async () => {
  const helper = new FakeHelper()
  helper.gpuMissing = true
  feed = new SystemFeed({
    helper,
    prefs: { ...defaultPrefs().system, showInPanel: true, showInStatusBar: false },
    readOs: () => ({
      cpus: [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }],
      totalMem: 16 * 1024 ** 3,
      freeMem: 8 * 1024 ** 3
    }),
    readDiskSpace: async () => null,
    intervalScale: 0.01,
    idleGraceMs: 10,
    holdMs: 200
  })

  const out = await feed.watch(null)
  assert.equal(out.snapshot?.support.gpu, 'unsupported')
  assert.equal(out.snapshot?.support.network, 'available')
  assert.equal(out.snapshot?.gpu, null)
})

test('P1-C: SystemFeed se recupera si el helper devuelve unsupported recuperable y luego vuelve a responder', async () => {
  const helper = new FakeHelper()
  helper.unsupported = true
  let retryable = true
  const origSample = helper.sample.bind(helper)
  helper.sample = async (req) => {
    const res = await origSample(req)
    if (res && res.unsupported) return { ...res, retryable, fallback: true }
    return res
  }
  let fakeNow = 1000
  feed = new SystemFeed({
    helper,
    prefs: { ...defaultPrefs().system, showInPanel: true, showInStatusBar: false, intervalSec: 1 },
    now: () => fakeNow,
    readOs: () => ({
      cpus: [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }],
      totalMem: 16 * 1024 ** 3,
      freeMem: 8 * 1024 ** 3
    }),
    readDiskSpace: async () => null,
    helperRetryIntervalMs: 1000,
    intervalScale: 0.02, // retry interval escalado = 20ms en fakeNow
    idleGraceMs: 10,
    holdMs: 200
  })

  const w1 = await feed.watch(null)
  assert.equal(w1.snapshot?.support.gpu, 'unsupported')
  assert.ok(w1.snapshot?.fallbackNotice)

  // Se resuelve el problema del helper y avanza el tiempo más allá del enfriamiento.
  helper.unsupported = false
  retryable = false
  fakeNow += 500
  const w2 = await feed.watch(w1.rev)
  assert.equal(w2.snapshot?.support.gpu, 'available')
  assert.equal(w2.snapshot?.support.network, 'available')
  assert.equal(w2.snapshot?.gpu?.util, 20)
  assert.equal(w2.snapshot?.fallbackNotice, null)
})

test('P2-3: activar GPU o Red en la barra emite apenas llega la primera lectura sin esperar el throttle de 3 s', async () => {
  const helper = new FakeHelper()
  const bars: SystemStatusBarUpdate[] = []
  let fakeNow = 10_000
  feed = new SystemFeed({
    helper,
    prefs: {
      ...defaultPrefs().system,
      showInPanel: false,
      showInStatusBar: true,
      statusBarMetrics: { cpu: true, ram: true, gpu: false, net: false }
    },
    now: () => fakeNow,
    readOs: () => ({
      cpus: [{ user: 200, nice: 0, sys: 0, idle: 800, irq: 0 }],
      totalMem: 16 * 1024 ** 3,
      freeMem: 8 * 1024 ** 3
    }),
    readDiskSpace: async () => null,
    onStatusBar: (u) => bars.push(u),
    statusBarMinIntervalMs: 3000,
    intervalScale: 0.005,
    idleGraceMs: 10
  })

  await wait(35)
  assert.ok(bars.some((b) => b.visible && b.text.includes('RAM') && !b.text.includes('GPU')))

  // Avanza solo 200 ms (< 3000 ms de throttle) y la persona activa GPU en la barra.
  fakeNow += 200
  feed.setPrefs({
    ...defaultPrefs().system,
    showInPanel: false,
    showInStatusBar: true,
    statusBarMetrics: { cpu: true, ram: true, gpu: true, net: false }
  })
  fakeNow += 200 // todavía muy por debajo de 3000 ms
  await wait(45)
  assert.ok(bars.some((b) => b.visible && b.text.includes('GPU 20%')), `bars=${JSON.stringify(bars)}`)
})
