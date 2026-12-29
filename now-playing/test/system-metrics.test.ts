import { assert, test } from 'orca/testing'
import {
  cleanProcessName,
  computeCpuDelta,
  computeHealth,
  computeProcessGroups,
  computeRateDelta,
  computeSustainedTone,
  formatBytes,
  formatGbPair,
  formatRate,
  formatRateShort,
  formatSystemStatusBar
} from '../src/system/metrics.ts'
import { HistoryRing, seriesWithGaps } from '../src/system/ring.ts'

test('computeCpuDelta calcula porcentaje total y por núcleo y tolera deltas cero o distintos', () => {
  const t0 = [
    { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 },
    { user: 200, nice: 0, sys: 100, idle: 700, irq: 0 }
  ]
  const t1 = [
    { user: 150, nice: 0, sys: 75, idle: 925, irq: 0 }, // +75 busy / +150 total = 50%
    { user: 210, nice: 0, sys: 110, idle: 780, irq: 0 } // +20 busy / +100 total = 20%
  ]
  const delta = computeCpuDelta(t0, t1)
  assert.equal(delta.count, 2)
  assert.equal(Math.round(delta.cores[0]!), 50)
  assert.equal(Math.round(delta.cores[1]!), 20)
  // totalBusy = 95, totalAll = 250 => 38%
  assert.equal(Math.round(delta.total), 38)

  // Sin lectura previa o distinta cantidad de núcleos -> null (nunca 0 inventado).
  const first = computeCpuDelta(null, t1)
  assert.equal(first.total, null)
  assert.deepEqual(first.cores, [null, null])
  assert.equal(first.count, 2)
  assert.equal(computeCpuDelta([t0[0]!], t1).total, null)
  // Lecturas idénticas con misma base -> 0 sin NaN.
  assert.equal(computeCpuDelta(t1, t1).total, 0)
})

test('computeRateDelta devuelve tasa normal y null si el contador se reinició o dt <= 0', () => {
  assert.equal(computeRateDelta(1000, 3000, 2), 1000)
  assert.equal(computeRateDelta(5000, 200, 1), null) // reinicio de contador
  assert.equal(computeRateDelta(1000, 2000, 0), null)
  assert.equal(computeRateDelta(1000, 2000, -1), null)
})

test('computeProcessGroups excluye Idle, agrupa por ejecutable y detecta PID reutilizado', () => {
  const prev = new Map([
    ['100:111', { cpuTicks: 1000 }],
    ['101:222', { cpuTicks: 2000 }],
    ['200:333', { cpuTicks: 5000 }]
  ])
  const next = [
    { p: 0, c: 0, n: 'System Idle Process', t: 999999, m: 4096 },
    { p: 100, c: 111, n: 'chrome.exe', t: 2000, m: 300_000_000 }, // +1000 / 10000 = 10%
    { p: 101, c: 222, n: 'Chrome.EXE', t: 2500, m: 200_000_000 }, // +500 / 10000 = 5% => suma 15%
    // Mismo PID 200 pero hora de creación distinta (PID reutilizado): NO debe restar 5000
    { p: 200, c: 999, n: 'node.exe', t: 6000, m: 150_000_000 }
  ]
  const res = computeProcessGroups(prev, next, 10_000)
  assert.equal(res.byCpu.length, 2)
  assert.equal(res.byCpu[0]!.name, 'chrome')
  assert.equal(res.byCpu[0]!.count, 2)
  assert.equal(Math.round(res.byCpu[0]!.cpu!), 15)
  assert.equal(res.byCpu[0]!.memBytes, 500_000_000)
  // PID reutilizado sin lectura previa -> cpu null (se muestra "–", nunca 0 falso).
  const nodeProc = res.byCpu.find((p) => p.name === 'node')
  assert.ok(nodeProc)
  assert.equal(nodeProc.cpu, null)
  assert.equal(cleanProcessName('Orca.EXE'), 'Orca')

  // Primera lectura de procesos sin prevMap -> cpu null en todos, ordenados por memoria.
  const cold = computeProcessGroups(null, next, 0)
  assert.equal(cold.byCpu.length, 2)
  assert.equal(cold.byCpu[0]!.cpu, null)
  assert.equal(cold.byCpu[1]!.cpu, null)
  assert.equal(cold.byCpu[0]!.name, 'chrome')
})

test('computeHealth y computeSustainedTone clasifican estados y evitan falsos avisos por picos breves', () => {
  assert.equal(computeHealth(10, 40).level, 'tranquilo')
  assert.equal(computeHealth(35, 50).level, 'normal')
  assert.equal(computeHealth(75, 60).level, 'exigido')
  assert.equal(computeHealth(20, 85).level, 'exigido')
  assert.equal(computeHealth(92, 60).level, 'critico')
  assert.equal(computeHealth(15, 95).level, 'critico')

  assert.equal(computeSustainedTone(1, 0), 'neutral')
  assert.equal(computeSustainedTone(2, 0), 'neutral')
  assert.equal(computeSustainedTone(3, 0), 'warning')
  assert.equal(computeSustainedTone(3, 2), 'warning')
  assert.equal(computeSustainedTone(3, 3), 'danger')
})

test('formatSystemStatusBar arma cada combinación y respeta el máximo de 64 caracteres', () => {
  const snap = {
    cpu: { total: 18.4, cores: [18], count: 8 },
    memory: { usedBytes: 8.6 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, percent: 54.2 },
    gpu: { name: 'GTX 1650 SUPER', util: 22.1, memUsedBytes: 1024 ** 3, memTotalBytes: 4 * 1024 ** 3, tempC: 48 },
    network: { rxBps: 1_250_000, txBps: 245_000, ifCount: 1 },
    health: computeHealth(18, 54)
  }

  const cpuRam = formatSystemStatusBar(snap, { cpu: true, ram: true, gpu: false, net: false }, 'neutral', true)
  assert.equal(cpuRam.visible, true)
  assert.equal(cpuRam.text, 'CPU 18% · RAM 54%')
  assert.equal(cpuRam.tone, 'neutral')

  const allFour = formatSystemStatusBar(snap, { cpu: true, ram: true, gpu: true, net: true }, 'warning', true)
  assert.equal(allFour.visible, true)
  assert.equal(allFour.tone, 'warning')
  assert.ok(allFour.text.includes('CPU 18%'))
  assert.ok(allFour.text.includes('RAM 54%'))
  assert.ok(allFour.text.includes('GPU 22%'))
  assert.ok(allFour.text.includes('↓'))
  assert.ok(allFour.text.length <= 64, allFour.text)

  const onlyGpuNet = formatSystemStatusBar(snap, { cpu: false, ram: false, gpu: true, net: true }, 'neutral', true)
  assert.equal(onlyGpuNet.visible, true)
  assert.ok(!onlyGpuNet.text.includes('CPU'))
  assert.ok(onlyGpuNet.text.includes('GPU 22%'))

  const noneSelected = formatSystemStatusBar(snap, { cpu: false, ram: false, gpu: false, net: false }, 'neutral', true)
  assert.equal(noneSelected.visible, false)

  const disabled = formatSystemStatusBar(snap, { cpu: true, ram: true, gpu: false, net: false }, 'danger', false)
  assert.equal(disabled.visible, false)

  // Sin dato (null) en CPU o Red no inventa "CPU 0%" ni "↓0B ↑0B".
  const nullSnap = {
    ...snap,
    cpu: { total: null, cores: [null], count: 8 },
    network: { rxBps: null, txBps: null, ifCount: 1 }
  }
  const barNoFakeZero = formatSystemStatusBar(nullSnap, { cpu: true, ram: true, gpu: false, net: true }, 'neutral', true)
  assert.equal(barNoFakeZero.visible, true)
  assert.equal(barNoFakeZero.text, 'RAM 54%')
})

test('formatos de bytes, pares GB, velocidades y anillo con huecos largos', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1,5 KB')
  assert.equal(formatGbPair(11.2 * 1024 ** 3, 16 * 1024 ** 3), '11,2 / 16 GB')
  assert.equal(formatRate(0), '0 B/s')
  assert.equal(formatRate(1024 * 512), '512 KB/s')
  assert.equal(formatRateShort(240 * 1024), '240K')
  assert.equal(formatRateShort(1.5 * 1024 * 1024), '1,5M')

  const ring = new HistoryRing(3)
  ring.push({ ts: 1000, cpu: 10, mem: 50, gpu: null, netRx: null, netTx: null, diskRead: null, diskWrite: null })
  ring.push({ ts: 2000, cpu: 30, mem: 50, gpu: null, netRx: null, netTx: null, diskRead: null, diskWrite: null })
  ring.push({ ts: 20_000, cpu: 50, mem: 50, gpu: null, netRx: null, netTx: null, diskRead: null, diskWrite: null })
  assert.equal(ring.length, 3)
  assert.equal(ring.averageRecent(10_000, 20_000, (s) => s.cpu), 50)
  const gapped = seriesWithGaps(ring.snapshot(), (s) => s.cpu, 5000)
  // Entre 2000 y 20_000 hay un hueco -> inserta null en el medio.
  assert.equal(gapped.length, 4)
  assert.equal(gapped[2], null)
})
