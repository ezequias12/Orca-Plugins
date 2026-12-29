// Feed independiente para métricas de sistema (CPU, memoria, GPU, red, disco y procesos).
// Mismo patrón long-poll (`watch`) que música, pero separado para no reenviar carátulas jamás.
// Respeta consumo: sin panel visible ni barra encendida (o en pausa), 0 sondeos y helper apagado.
// Con solo la barra de CPU/RAM encendida, lee únicamente `os` de Node cada 3-5 s y NO levanta el helper.
import { statfs } from 'node:fs/promises'
import os from 'node:os'
import { defaultPrefs, systemBarNeedsHelper, systemPanelNeedsHelper, type SystemPrefs } from '../core/prefs.ts'
import type { SystemHelperReply, SystemHelperSource } from '../sources/smtc-windows.ts'
import {
  computeCpuDelta,
  computeHealth,
  computeProcessGroups,
  computeRateDelta,
  computeSustainedTone,
  formatSystemStatusBar,
  type CpuCoreTimes,
  type ProcessPrevEntry
} from './metrics.ts'
import type {
  CpuSnapshot,
  DiskSnapshot,
  DiskSpaceSnapshot,
  GpuSnapshot,
  MemorySnapshot,
  NetworkSnapshot,
  ProcessGroup,
  SystemSnapshot,
  SystemStatusBarUpdate,
  SystemSupport,
  SystemWatchOutput
} from './model.ts'
import { HISTORY_CAPACITY, HistoryRing } from './ring.ts'

export type OsSnapshot = {
  cpus: CpuCoreTimes[]
  totalMem: number
  freeMem: number
}

export type SystemFeedOptions = {
  helper?: SystemHelperSource
  log?: (message: string) => void
  onStatusBar?: (update: SystemStatusBarUpdate) => void
  prefs?: SystemPrefs
  readOs?: () => OsSnapshot
  readDiskSpace?: () => Promise<DiskSpaceSnapshot | null>
  now?: () => number
  holdMs?: number
  idleGraceMs?: number
  statusBarMinIntervalMs?: number
  processIntervalMs?: number
  diskSpaceIntervalMs?: number
  /** Espera corta para calibrar la primera delta (CPU/red/disco/procesos) al abrir en frío. */
  calibrationDelayMs?: number
  /** Espera para reintentar al helper si reportó `unsupported` recuperable (P1-C). */
  helperRetryIntervalMs?: number
  /** Para tests: permite acelerar los intervalos de sondeo sin esperar segundos reales. */
  intervalScale?: number
}

function defaultReadOs(): OsSnapshot {
  const cpus = os.cpus().map((c) => ({ ...c.times }))
  return { cpus, totalMem: os.totalmem(), freeMem: os.freemem() }
}

async function defaultReadDiskSpace(): Promise<DiskSpaceSnapshot | null> {
  const mount = process.platform === 'win32' ? 'C:\\' : '/'
  try {
    const info = await statfs(mount)
    const bsize = Number(info.bsize) || 0
    const blocks = Number(info.blocks) || 0
    const bfree = Number(info.bfree) || 0
    const totalBytes = blocks * bsize
    if (totalBytes <= 0) return null
    const freeBytes = bfree * bsize
    const usedBytes = Math.max(0, totalBytes - freeBytes)
    const percent = Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100))
    return { mount: process.platform === 'win32' ? 'C:' : '/', usedBytes, totalBytes, percent }
  } catch {
    return null
  }
}

export class SystemFeed {
  private readonly helper: SystemHelperSource | undefined
  private readonly log: (message: string) => void
  private readonly onStatusBar: SystemFeedOptions['onStatusBar']
  private readonly readOs: () => OsSnapshot
  private readonly readDiskSpace: () => Promise<DiskSpaceSnapshot | null>
  private readonly now: () => number
  private readonly holdMs: number
  private readonly idleGraceMs: number
  private readonly statusBarMinIntervalMs: number
  private readonly processIntervalMs: number
  private readonly diskSpaceIntervalMs: number
  private readonly calibrationDelayMs: number
  private readonly helperRetryIntervalMs: number
  private readonly intervalScale: number
  private readonly boot = Date.now().toString(36)
  private readonly ring = new HistoryRing(HISTORY_CAPACITY)
  private readonly waiting = new Set<() => void>()

  private prefs: SystemPrefs
  private paused = false
  private watchers = 0
  private version = 0
  private stopped = false
  private busy = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private timerForPanel = false
  private timerDueRealAt = 0
  private panelGraceUntil = 0
  private panelGraceTimer: ReturnType<typeof setTimeout> | undefined
  private calibrationPending = false
  private helperIdleTimer: ReturnType<typeof setTimeout> | undefined
  private helperUsed = false
  private helperUnsupported = false
  private helperRetryAfter = 0
  private fallbackNotice: string | null = null
  private loggedError: string | null = null

  private prevCpus: CpuCoreTimes[] | null = null
  private prevNet: { rx: number; tx: number; ts: number } | null = null
  private prevDisk: { read: number; write: number; ts: number } | null = null
  private prevProcs: Map<string, ProcessPrevEntry> | null = null
  private prevSysTotalTicks: number | null = null
  private procSamples = 0
  private lastProcAt = 0
  private lastDiskSpaceAt = 0
  private lastSampleAt = 0
  private lastSampleRealAt = 0

  private cpu: CpuSnapshot | null = null
  private memory: MemorySnapshot | null = null
  private gpu: GpuSnapshot | null = null
  private network: NetworkSnapshot | null = null
  private diskSpace: DiskSpaceSnapshot | null = null
  private diskIo: { readBps: number | null; writeBps: number | null; drives: number } | null = null
  private processesByCpu: ProcessGroup[] = []
  private processesByMem: ProcessGroup[] = []
  private hasProcesses = false
  private support: SystemSupport

  private warnStreak = 0
  private dangerStreak = 0
  private lastBarKey = ''
  private lastBarEmitAt = 0
  private lastBarVisible = false
  private pendingBarGpu = false
  private pendingBarNet = false

  private snapshot: SystemSnapshot

  constructor(options: SystemFeedOptions = {}) {
    this.helper = options.helper
    this.log = options.log ?? (() => undefined)
    this.onStatusBar = options.onStatusBar
    this.readOs = options.readOs ?? defaultReadOs
    this.readDiskSpace = options.readDiskSpace ?? defaultReadDiskSpace
    this.now = options.now ?? Date.now
    this.holdMs = options.holdMs ?? 20_000
    this.idleGraceMs = options.idleGraceMs ?? 4000
    this.statusBarMinIntervalMs = options.statusBarMinIntervalMs ?? 3000
    this.processIntervalMs = options.processIntervalMs ?? 3000
    this.diskSpaceIntervalMs = options.diskSpaceIntervalMs ?? 30_000
    this.calibrationDelayMs = options.calibrationDelayMs ?? 350
    this.helperRetryIntervalMs = options.helperRetryIntervalMs ?? 30_000
    this.intervalScale = options.intervalScale ?? 1
    const def = defaultPrefs().system
    this.prefs = options.prefs
      ? {
          ...def,
          ...options.prefs,
          cards: { ...def.cards, ...options.prefs.cards },
          statusBarMetrics: { ...def.statusBarMetrics, ...options.prefs.statusBarMetrics }
        }
      : def
    const initialSupport = this.helper ? 'pending' : 'unsupported'
    this.support = {
      gpu: initialSupport,
      network: initialSupport,
      diskIo: initialSupport,
      processes: initialSupport
    }
    this.snapshot = this.compose()
    if (this.wantPolling) this.schedule(0, this.panelActive)
  }

  async watch(rev: string | null, signal?: AbortSignal): Promise<SystemWatchOutput> {
    const wasPolling = this.wantPolling
    this.watchers += 1
    this.clearPanelGrace()
    // Si el panel acaba de abrirse (incluso desde modo barra-only), dispara muestra inmediata
    // para poblar las tarjetas del helper/disco en < 1 s y reprograma cualquier timer lento de barra.
    const needsImmediate = this.version === 0 || !wasPolling || this.panelNeedsInitialData()
    this.syncLifecycle(needsImmediate, true)
    try {
      if (this.version === 0 || rev === this.rev) await this.waitChange(signal)
      return { rev: this.rev, snapshot: this.version > 0 && rev !== this.rev ? this.snapshot : null }
    } finally {
      this.watchers -= 1
      if (signal?.aborted) {
        this.clearPanelGrace()
      } else if (this.watchers === 0 && !this.stopped && !this.paused && this.prefs.showInPanel) {
        // Mantiene el estado activo de panel durante el breve relevo entre pedidos long-poll consecutivos
        // para no perder referencias de delta ni caer al ritmo de 3 s de la barra entre ticks.
        this.armPanelGrace()
      }
      this.syncLifecycle(false, false)
    }
  }

  setPaused(paused: boolean): SystemSnapshot {
    if (this.paused === paused) return this.snapshot
    this.paused = paused
    if (this.paused) {
      this.clearPanelGrace()
      // Al pausar, reseteamos referencias de delta para evitar saltos al reanudar.
      this.prevCpus = null
      this.prevNet = null
      this.prevDisk = null
      this.prevProcs = null
      this.prevSysTotalTicks = null
      this.procSamples = 0
      this.lastProcAt = 0
      this.calibrationPending = false
    }
    this.publish(this.compose())
    this.syncLifecycle(!this.paused, !this.paused)
    return this.snapshot
  }

  setPrefs(next: SystemPrefs): SystemSnapshot {
    const normalized: SystemPrefs = {
      ...next,
      cards: { ...next.cards },
      statusBarMetrics: { ...next.statusBarMetrics }
    }
    if (sameSystemPrefs(this.prefs, normalized)) return this.snapshot
    const prevPanel = this.prefs.showInPanel
    const prevBar = this.prefs.showInStatusBar
    const prevBarGpu = this.prefs.statusBarMetrics.gpu
    const prevBarNet = this.prefs.statusBarMetrics.net
    const intervalChanged = this.prefs.intervalSec !== normalized.intervalSec
    this.prefs = normalized
    // P2-3: si acaban de habilitar GPU o Red en la barra y todavía no hay lectura, marcarlas pendientes
    // para emitir la barra apenas llegue el primer valor real sin esperar el throttle de 3 s.
    if (this.prefs.showInStatusBar) {
      if (this.prefs.statusBarMetrics.gpu && (!prevBar || !prevBarGpu) && !this.gpu) {
        this.pendingBarGpu = true
      } else if (!this.prefs.statusBarMetrics.gpu) {
        this.pendingBarGpu = false
      }
      if (this.prefs.statusBarMetrics.net && (!prevBar || !prevBarNet) && (!this.network || this.network.rxBps === null)) {
        this.pendingBarNet = true
      } else if (!this.prefs.statusBarMetrics.net) {
        this.pendingBarNet = false
      }
    } else {
      this.pendingBarGpu = false
      this.pendingBarNet = false
    }
    this.publish(this.compose())
    this.emitStatusBar(true)
    const wakeNow =
      (!prevPanel && this.prefs.showInPanel) ||
      (!prevBar && this.prefs.showInStatusBar) ||
      this.pendingBarGpu ||
      this.pendingBarNet ||
      this.panelNeedsInitialData()
    this.syncLifecycle(wakeNow, wakeNow || intervalChanged)
    return this.snapshot
  }

  getSnapshot(): SystemSnapshot {
    return this.snapshot
  }

  stop(): void {
    this.stopped = true
    this.clearTimer()
    this.clearPanelGrace()
    if (this.helperIdleTimer) clearTimeout(this.helperIdleTimer)
    this.helperIdleTimer = undefined
    for (const wake of [...this.waiting]) wake()
    this.stopHelperNow()
  }

  private get panelActive(): boolean {
    if (this.paused || !this.prefs.showInPanel) return false
    return this.watchers > 0 || (this.panelGraceUntil > 0 && Date.now() < this.panelGraceUntil)
  }

  private panelRewatchGraceMs(): number {
    const scaled = Math.round(1500 * this.intervalScale)
    if (this.intervalScale < 1) return Math.min(250, Math.max(15, scaled))
    return 1500
  }

  private clearPanelGrace(): void {
    this.panelGraceUntil = 0
    if (this.panelGraceTimer) {
      clearTimeout(this.panelGraceTimer)
      this.panelGraceTimer = undefined
    }
  }

  private armPanelGrace(): void {
    const ms = this.panelRewatchGraceMs()
    this.panelGraceUntil = Date.now() + ms
    if (this.panelGraceTimer) clearTimeout(this.panelGraceTimer)
    this.panelGraceTimer = setTimeout(() => {
      this.panelGraceTimer = undefined
      if (this.watchers === 0) {
        this.panelGraceUntil = 0
        this.syncLifecycle(false, false)
      }
    }, ms + 5)
  }

  private get barActive(): boolean {
    return this.prefs.showInStatusBar && !this.paused
  }

  private get wantPolling(): boolean {
    return !this.stopped && (this.panelActive || this.barActive)
  }

  private get wantHelper(): boolean {
    if (!this.helper || this.paused || this.stopped) return false
    if (this.helperUnsupported) {
      if (this.helperRetryAfter <= 0 || this.now() < this.helperRetryAfter) return false
    }
    if (this.panelActive) {
      return systemPanelNeedsHelper(this.prefs) || systemBarNeedsHelper(this.prefs)
    }
    if (this.barActive) {
      return systemBarNeedsHelper(this.prefs)
    }
    return false
  }

  private get rev(): string {
    return `${this.boot}:${this.version}`
  }

  private panelNeedsInitialData(): boolean {
    if (!this.panelActive) return false
    if (this.prefs.cards.disk && this.lastDiskSpaceAt === 0) return true
    if (!this.wantHelper) return false
    if (!this.helperUsed) return true
    if (this.prefs.cards.gpu && this.support.gpu === 'pending') return true
    if (this.prefs.cards.network && this.support.network !== 'unsupported' && (this.support.network === 'pending' || this.prevNet === null)) {
      return true
    }
    if (this.prefs.cards.disk && this.support.diskIo !== 'unsupported' && (this.support.diskIo === 'pending' || this.prevDisk === null)) {
      return true
    }
    if (this.prefs.cards.processes && this.support.processes !== 'unsupported' && (this.support.processes === 'pending' || this.prevProcs === null)) {
      return true
    }
    return false
  }

  private needsCalibrationTick(sampledForPanel: boolean): boolean {
    if (!sampledForPanel || this.paused || this.stopped) return false
    if (this.prefs.cards.cpu && this.cpu && this.cpu.total === null && this.prevCpus !== null) return true
    if (this.prefs.cards.network && this.support.network === 'available' && this.network?.rxBps === null && this.prevNet !== null) {
      return true
    }
    if (this.prefs.cards.disk && this.support.diskIo === 'available' && this.diskIo?.readBps === null && this.prevDisk !== null) {
      return true
    }
    if (this.prefs.cards.processes && this.support.processes === 'available' && this.procSamples === 1 && this.prevProcs !== null) {
      return true
    }
    return false
  }

  private syncLifecycle(forceNow: boolean, allowReconcile = false): void {
    if (this.stopped) return
    if (this.wantHelper && this.helperIdleTimer) {
      clearTimeout(this.helperIdleTimer)
      this.helperIdleTimer = undefined
    } else if (!this.wantHelper && this.helperUsed) {
      this.scheduleHelperRelease()
    }

    if (!this.wantPolling) {
      this.clearTimer()
      return
    }
    if (this.busy) return

    if (forceNow) {
      const delay = this.panelNeedsInitialData() || this.version === 0 ? 0 : this.desiredDelayMs()
      this.reschedule(delay, this.panelActive)
      return
    }

    if (this.timer) {
      // Si el timer existente se programó en modo barra (3 s) y ahora el panel está activo
      // (o bajó intervalSec, o falta una calibración rápida), lo acortamos al tiempo real pendiente.
      if (allowReconcile) {
        const target = this.desiredDelayMs()
        const currentRemaining = Math.max(0, this.timerDueRealAt - Date.now())
        if ((!this.timerForPanel && this.panelActive) || target + 2 < currentRemaining) {
          this.reschedule(target, this.panelActive)
        }
      }
      return
    }

    this.schedule(this.desiredDelayMs(), this.panelActive)
  }

  private desiredDelayMs(): number {
    if (this.calibrationPending && this.panelActive) {
      return this.remainingDelayMs(this.scaledCalibrationMs())
    }
    return this.remainingDelayMs()
  }

  private scaledCalibrationMs(): number {
    const scaled = Math.round(this.calibrationDelayMs * this.intervalScale)
    return Math.min(this.nextDelayMs(), Math.max(1, scaled))
  }

  private remainingDelayMs(interval = this.nextDelayMs()): number {
    if (this.lastSampleAt === 0 && this.lastSampleRealAt === 0) return 0
    const elapsed = Math.max(0, Date.now() - this.lastSampleRealAt)
    return elapsed >= interval ? 0 : interval - elapsed
  }

  private scheduleHelperRelease(): void {
    if (this.stopped || !this.helperUsed || this.wantHelper) return
    if (this.idleGraceMs <= 0) {
      this.stopHelperNow()
      return
    }
    if (this.helperIdleTimer) return
    this.helperIdleTimer = setTimeout(() => {
      this.helperIdleTimer = undefined
      if (!this.stopped && !this.wantHelper) this.stopHelperNow()
    }, this.idleGraceMs)
  }

  private stopHelperNow(): void {
    if (!this.helperUsed) return
    this.helperUsed = false
    this.prevNet = null
    this.prevDisk = null
    this.prevProcs = null
    this.prevSysTotalTicks = null
    this.procSamples = 0
    this.lastProcAt = 0
    // Limpiar también las lecturas cacheadas para que el historial nunca genere mesetas congeladas.
    this.network = null
    this.diskIo = null
    this.gpu = null
    this.processesByCpu = []
    this.processesByMem = []
    this.hasProcesses = false
    try {
      this.helper?.stop()
    } catch {
      // Apagar el helper es secundario.
    }
  }

  private nextDelayMs(forPanel = this.panelActive): number {
    const baseMs = forPanel
      ? this.prefs.intervalSec * 1000
      : Math.max(3000, this.prefs.intervalSec * 1000)
    return Math.max(1, Math.round(baseMs * this.intervalScale))
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.timerForPanel = false
    this.timerDueRealAt = 0
  }

  private reschedule(ms: number, forPanel: boolean): void {
    this.clearTimer()
    this.schedule(ms, forPanel)
  }

  private schedule(ms: number, forPanel: boolean): void {
    if (this.stopped || !this.wantPolling || this.timer) return
    const delay = Math.max(0, Math.round(ms))
    this.timerForPanel = forPanel
    this.timerDueRealAt = Date.now() + delay
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.timerForPanel = false
      this.timerDueRealAt = 0
      void this.tick()
    }, delay)
  }

  private waitChange(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(limit)
        signal?.removeEventListener('abort', done)
        this.waiting.delete(done)
        resolve()
      }
      const limit = setTimeout(done, this.holdMs)
      signal?.addEventListener('abort', done, { once: true })
      this.waiting.add(done)
    })
  }

  private async tick(): Promise<void> {
    if (this.stopped || !this.wantPolling || this.busy) return
    this.busy = true
    const sampledForPanel = this.panelActive
    const wasCalibration = this.calibrationPending
    this.calibrationPending = false
    try {
      await this.sampleOnce()
      if (!wasCalibration && this.needsCalibrationTick(sampledForPanel)) {
        this.calibrationPending = true
      }
    } finally {
      this.busy = false
      if (this.wantPolling) {
        const nextMs = this.calibrationPending
          ? this.scaledCalibrationMs()
          : this.nextDelayMs(this.panelActive)
        this.schedule(nextMs, this.panelActive)
      } else if (this.helperUsed && !this.wantHelper) {
        this.scheduleHelperRelease()
      }
    }
  }

  private async sampleOnce(): Promise<void> {
    const ts = this.now()
    this.lastSampleAt = ts
    this.lastSampleRealAt = Date.now()

    // 1. CPU y Memoria desde `os` (cero procesos externos).
    const osData = this.readOs()
    this.cpu = computeCpuDelta(this.prevCpus, osData.cpus)
    this.prevCpus = osData.cpus

    const totalMem = Math.max(0, osData.totalMem)
    const usedMem = Math.max(0, totalMem - Math.max(0, osData.freeMem))
    const memPct = totalMem > 0 ? Math.min(100, Math.max(0, (usedMem / totalMem) * 100)) : 0
    this.memory = { usedBytes: usedMem, totalBytes: totalMem, percent: memPct }

    // 2. Espacio de disco (`statfs`) cada 30 s solo si el panel está visible con tarjeta Disco.
    if (this.panelActive && this.prefs.cards.disk && (this.lastDiskSpaceAt === 0 || ts - this.lastDiskSpaceAt >= this.diskSpaceIntervalMs)) {
      this.lastDiskSpaceAt = ts
      try {
        this.diskSpace = await this.readDiskSpace()
      } catch {
        // Sin espacio de disco no corta el resto.
      }
    }

    // 3. Helper nativo (red, disco E/S, GPU, procesos) solo cuando hace falta.
    const wantNet = this.wantHelper && ((this.panelActive && this.prefs.cards.network) || (this.barActive && this.prefs.statusBarMetrics.net))
    const wantDisk = this.wantHelper && this.panelActive && this.prefs.cards.disk
    const wantGpu = this.wantHelper && ((this.panelActive && this.prefs.cards.gpu) || (this.barActive && this.prefs.statusBarMetrics.gpu))
    const wantProcsActive = this.wantHelper && this.panelActive && this.prefs.cards.processes
    const wantProcsNow =
      wantProcsActive &&
      (this.procSamples < 2 || ts - this.lastProcAt >= this.processIntervalMs)

    // Limpiar métricas que ya no se están muestreando (ej. panel cerrado con barra GPU activa)
    // para que el anillo registre huecos `null` y jamás mesetas congeladas.
    if (!wantNet) {
      this.network = null
      this.prevNet = null
    }
    if (!wantDisk) {
      this.diskIo = null
      this.prevDisk = null
    }
    if (!wantGpu) {
      this.gpu = null
    }
    if (!wantProcsActive) {
      this.processesByCpu = []
      this.processesByMem = []
      this.hasProcesses = false
      this.prevProcs = null
      this.prevSysTotalTicks = null
      this.procSamples = 0
      this.lastProcAt = 0
    }

    if (this.wantHelper && this.helper && (wantNet || wantDisk || wantGpu || wantProcsNow)) {
      this.helperUsed = true
      try {
        const reply = await this.helper.sample({
          net: wantNet,
          disk: wantDisk,
          gpu: wantGpu,
          processes: wantProcsNow
        })
        this.loggedError = null
        if (reply) this.applyHelperReply(reply, ts, wantProcsNow)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        if (this.loggedError !== detail) {
          this.loggedError = detail
          this.log(`No pude leer las métricas extendidas de Windows: ${detail}`)
        }
      }
    }

    // 4. Registrar en el anillo de 60 muestras: sin dato es `null` (hueco), nunca 0 inventado.
    this.ring.push({
      ts,
      cpu: this.cpu?.total ?? null,
      mem: this.memory ? this.memory.percent : null,
      gpu: wantGpu && this.gpu ? this.gpu.util : null,
      netRx: wantNet && this.network ? this.network.rxBps : null,
      netTx: wantNet && this.network ? this.network.txBps : null,
      diskRead: wantDisk && this.diskIo ? this.diskIo.readBps : null,
      diskWrite: wantDisk && this.diskIo ? this.diskIo.writeBps : null
    })

    // 5. Salud y rachas sostenidas para el tono de la barra de estado.
    const nextSnapshot = this.compose(ts)
    if (nextSnapshot.health.level === 'critico') {
      this.dangerStreak += 1
      this.warnStreak += 1
    } else if (nextSnapshot.health.level === 'exigido') {
      this.dangerStreak = 0
      this.warnStreak += 1
    } else {
      this.dangerStreak = 0
      this.warnStreak = 0
    }

    const forceBarNow =
      (this.pendingBarGpu && Boolean(this.gpu)) ||
      (this.pendingBarNet && Boolean(this.network && this.network.rxBps !== null && this.network.txBps !== null))
    if (this.pendingBarGpu && this.gpu) this.pendingBarGpu = false
    if (this.pendingBarNet && this.network && this.network.rxBps !== null && this.network.txBps !== null) {
      this.pendingBarNet = false
    }

    this.publish(nextSnapshot)
    this.emitStatusBar(forceBarNow)
  }

  private applyHelperReply(reply: SystemHelperReply, ts: number, askedProcs: boolean): void {
    if (reply.unsupported) {
      this.helperUnsupported = true
      this.helperRetryAfter = reply.retryable
        ? ts + Math.max(1, Math.round(this.helperRetryIntervalMs * this.intervalScale))
        : 0
      this.fallbackNotice = reply.fallback
        ? 'Respaldo PowerShell activo: faltan Red, Disco E/S, GPU y Procesos'
        : null
      this.support = {
        gpu: 'unsupported',
        network: 'unsupported',
        diskIo: 'unsupported',
        processes: 'unsupported'
      }
      this.gpu = null
      this.network = null
      this.diskIo = null
      this.processesByCpu = []
      this.processesByMem = []
      this.hasProcesses = false
      return
    }

    // Recuperación exitosa tras un periodo degradado (P1-C).
    this.helperUnsupported = false
    this.helperRetryAfter = 0
    if (reply.fallback) {
      const missing = Array.isArray(reply.missing) ? reply.missing.filter(Boolean) : []
      this.fallbackNotice =
        missing.length > 0
          ? `Modo respaldo (PowerShell): sin ${missing.join(', ')}`
          : 'Modo respaldo (PowerShell): sin temperatura de GPU'
    } else {
      this.fallbackNotice = null
    }

    const sampleTs = reply.ts > 0 ? reply.ts : ts

    if (reply.gpu !== undefined) {
      if (reply.gpu) {
        this.support.gpu = 'available'
        this.gpu = {
          name: reply.gpu.name,
          util: reply.gpu.util,
          memUsedBytes: reply.gpu.memUsed,
          memTotalBytes: reply.gpu.memTotal,
          memKind: reply.gpu.memKind ?? (reply.gpu.memTotal != null && reply.gpu.memTotal > 0 ? 'dedicated' : 'shared'),
          sharedLimitBytes: reply.gpu.sharedLimit ?? null,
          tempC: reply.gpu.temp,
          source: reply.gpu.source ?? reply.gpuSource
        }
      } else {
        this.support.gpu = 'unsupported'
        this.gpu = null
      }
    }

    if (reply.net !== undefined) {
      if (reply.net) {
        this.support.network = 'available'
        if (this.prevNet) {
          const dtSec = (sampleTs - this.prevNet.ts) / 1000
          const rx = computeRateDelta(this.prevNet.rx, reply.net.rxBytes, dtSec)
          const tx = computeRateDelta(this.prevNet.tx, reply.net.txBytes, dtSec)
          this.network = {
            rxBps: rx,
            txBps: tx,
            ifCount: reply.net.ifCount
          }
        } else {
          this.network = { rxBps: null, txBps: null, ifCount: reply.net.ifCount }
        }
        this.prevNet = { rx: reply.net.rxBytes, tx: reply.net.txBytes, ts: sampleTs }
      } else {
        this.support.network = 'unsupported'
        this.network = null
        this.prevNet = null
      }
    }

    if (reply.disk !== undefined) {
      if (reply.disk) {
        this.support.diskIo = 'available'
        if (this.prevDisk) {
          const dtSec = (sampleTs - this.prevDisk.ts) / 1000
          const read = computeRateDelta(this.prevDisk.read, reply.disk.readBytes, dtSec)
          const write = computeRateDelta(this.prevDisk.write, reply.disk.writeBytes, dtSec)
          this.diskIo = {
            readBps: read,
            writeBps: write,
            drives: reply.disk.drives
          }
        } else {
          this.diskIo = { readBps: null, writeBps: null, drives: reply.disk.drives }
        }
        this.prevDisk = { read: reply.disk.readBytes, write: reply.disk.writeBytes, ts: sampleTs }
      } else {
        this.support.diskIo = 'unsupported'
        this.diskIo = null
        this.prevDisk = null
      }
    }

    if (askedProcs && reply.processes !== undefined) {
      if (reply.processes) {
        this.support.processes = 'available'
        const curSysTicks = reply.sysTotalTicks ?? 0
        const deltaSys =
          this.prevSysTotalTicks !== null && curSysTicks > this.prevSysTotalTicks
            ? curSysTicks - this.prevSysTotalTicks
            : 0
        const grouped = computeProcessGroups(this.prevProcs, reply.processes, deltaSys)
        this.prevProcs = grouped.nextMap
        this.prevSysTotalTicks = curSysTicks
        this.processesByCpu = grouped.byCpu
        this.processesByMem = grouped.byMem
        this.hasProcesses = grouped.byCpu.length > 0 || grouped.byMem.length > 0
        this.procSamples += 1
        this.lastProcAt = ts
      } else {
        this.support.processes = 'unsupported'
        this.processesByCpu = []
        this.processesByMem = []
        this.hasProcesses = false
      }
    }
  }

  private compose(ts = this.now()): SystemSnapshot {
    const cpuAvg10s = this.ring.averageRecent(10_000, ts, (s) => s.cpu) ?? (this.cpu?.total ?? 0)
    const memPct = this.memory?.percent ?? 0
    const health = computeHealth(cpuAvg10s, memPct)
    const disk: DiskSnapshot | null =
      this.diskIo || this.diskSpace
        ? {
            readBps: this.diskIo?.readBps ?? null,
            writeBps: this.diskIo?.writeBps ?? null,
            drives: this.diskIo?.drives ?? 0,
            space: this.diskSpace
          }
        : null

    return {
      cpu: this.cpu,
      memory: this.memory,
      gpu: this.gpu,
      network: this.network,
      disk,
      processesByCpu: this.processesByCpu,
      processesByMem: this.processesByMem,
      hasProcesses: this.hasProcesses,
      support: { ...this.support },
      fallbackNotice: this.fallbackNotice,
      health,
      history: this.ring.snapshot(),
      paused: this.paused,
      intervalSec: this.prefs.intervalSec,
      updatedAt: ts
    }
  }

  private publish(next: SystemSnapshot): void {
    this.snapshot = next
    this.version += 1
    for (const wake of [...this.waiting]) wake()
  }

  private emitStatusBar(force: boolean): void {
    if (!this.onStatusBar) return
    const tone = computeSustainedTone(this.warnStreak, this.dangerStreak)
    const update = formatSystemStatusBar(
      this.snapshot,
      this.prefs.statusBarMetrics,
      tone,
      this.prefs.showInStatusBar
    )
    const key = JSON.stringify(update)
    if (key === this.lastBarKey) return
    const now = this.now()
    // Ocultar siempre es inmediato; actualizaciones de texto se limitan a 1 cada 3 s.
    if (!force && update.visible && this.lastBarVisible && now - this.lastBarEmitAt < this.statusBarMinIntervalMs) {
      return
    }
    this.lastBarKey = key
    this.lastBarEmitAt = now
    this.lastBarVisible = update.visible
    try {
      this.onStatusBar(update)
    } catch {
      // Sin barra de estado el plugin sigue funcionando desde el panel.
    }
  }
}

function sameSystemPrefs(a: SystemPrefs, b: SystemPrefs): boolean {
  return (
    a.showInPanel === b.showInPanel &&
    a.showInStatusBar === b.showInStatusBar &&
    a.intervalSec === b.intervalSec &&
    a.cards.cpu === b.cards.cpu &&
    a.cards.memory === b.cards.memory &&
    a.cards.gpu === b.cards.gpu &&
    a.cards.network === b.cards.network &&
    a.cards.disk === b.cards.disk &&
    a.cards.processes === b.cards.processes &&
    a.statusBarMetrics.cpu === b.statusBarMetrics.cpu &&
    a.statusBarMetrics.ram === b.statusBarMetrics.ram &&
    a.statusBarMetrics.gpu === b.statusBarMetrics.gpu &&
    a.statusBarMetrics.net === b.statusBarMetrics.net
  )
}
