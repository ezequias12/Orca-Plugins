// Puente compartido de Windows: un solo proceso helper C# (WindowsBridge.cs, compilado una vez con
// csc.exe de .NET Framework vía windows-helper-compiler.ts, sin paquetes) atiende tanto música (SMTC)
// como métricas de sistema (red, disco E/S, GPU NVML/genérica y procesos).
// Si no se puede compilar, cae a smtc-bridge.ps1 con reintento acotado ante fallos transitorios.
// Consumidores independientes (música y sistema) comparten el proceso con conteo de uso: se apaga
// recién cuando ningún consumidor lo necesita.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveApp } from '../core/apps.ts'
import type { ControlInput, ControlOutput, MediaSession, PlaybackStatus, RepeatMode } from '../core/model.ts'
import {
  buildCandidate,
  cleanupStaleBinaries,
  defaultBinDir,
  detectHostArch,
  normalizeArchName,
  planCompileCandidates,
  verifyCompiledExe,
  type CompileCandidate,
  type CompileEnvironment,
  type HostArchInfo,
  type WindowsArch
} from './windows-helper-compiler.ts'

export { cleanupStaleBinaries, verifyCompiledExe }

export type PollResult = { sessions: MediaSession[]; problem: string | null }

export interface SmtcSource {
  /** Sesiones actuales. Rechaza ante un fallo de transporte (el feed conserva las anteriores). */
  poll(): Promise<PollResult>
  control(input: ControlInput): Promise<ControlOutput>
  stop(): void
}

export type RawHelperNet = { rxBytes: number; txBytes: number; ifCount: number }
export type RawHelperDisk = { readBytes: number; writeBytes: number; drives: number }
export type RawHelperGpuMemoryKind = 'dedicated' | 'shared'
export type RawHelperGpu = {
  name: string
  util: number
  memUsed: number
  memTotal: number | null
  memKind?: RawHelperGpuMemoryKind
  sharedLimit?: number | null
  temp: number | null
  source?: string
}
export type RawHelperProcess = {
  p: number
  c: number
  n: string
  t: number
  m: number
}
export type SystemHelperRequest = {
  net: boolean
  disk: boolean
  gpu: boolean
  processes: boolean
  gpuMode?: 'auto' | 'generic'
  gpuFilter?: string
}
export type SystemHelperReply = {
  unsupported?: boolean
  /** True cuando el helper C# falló de forma transitoria y puede recuperarse en un reintento. */
  retryable?: boolean
  /** True cuando responde el respaldo PowerShell en lugar del helper C#. */
  fallback?: boolean
  /** Motivo breve de las métricas faltantes en modo respaldo (null si está completo). */
  missing?: string[]
  hostArch?: string
  helperArch?: string
  gpuSource?: string
  ts: number
  cpuCount: number
  net?: RawHelperNet | null
  disk?: RawHelperDisk | null
  gpu?: RawHelperGpu | null
  sysTotalTicks?: number
  processes?: RawHelperProcess[] | null
}

export interface SystemHelperSource {
  sample(req: SystemHelperRequest): Promise<SystemHelperReply | null>
  stop(): void
}

export type HelperDiagnostics = {
  hostArch: WindowsArch
  helperArch: WindowsArch
  compiler: string
  usingFallback: boolean
  gpuSource: string | null
  gpuName: string | null
  transientFailures: number
  permanentFallbackReason: string | null
}

type Raw = Record<string, any>
type Pending = { resolve: (value: Raw) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
type VerifiedHelper = {
  exePath: string
  candidate: CompileCandidate | null
  hostArch: WindowsArch
  helperArch: WindowsArch
  emulated: boolean
  compilerLabel: string
}

const STATUSES: ReadonlySet<string> = new Set(['playing', 'paused', 'stopped', 'closed', 'unknown'])
const REPEATS: ReadonlySet<string> = new Set(['none', 'list', 'track'])
const WINDOWS_PROBLEM = 'Solo disponible en Windows (SMTC)'
/** Una línea de respuesta nunca debería acercarse: si el buffer crece sin corte, algo anda mal. */
const MAX_BUFFER = 6 * 1024 * 1024
const MAX_THUMBNAIL_CHARS = 3_000_000
const THUMBNAIL_CACHE_MAX = 32
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000]

/** Data URL de imagen con base64 bien formado (grupos de 4 y padding válido). */
export const THUMBNAIL_DATA_URL =
  /^data:image\/(png|jpeg|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function validThumbnailDataUrl(url: string): boolean {
  if (!url || url.length > MAX_THUMBNAIL_CHARS || !THUMBNAIL_DATA_URL.test(url)) return false
  const payload = url.slice(url.indexOf(',') + 1)
  return payload.length > 0
}

export type WindowsBridgeOptions = {
  timeoutMs?: number
  probeTimeoutMs?: number
  scriptPath?: string
  csPath?: string
  exePath?: string
  binDir?: string
  platform?: string
  forceScript?: boolean
  gpuMode?: 'auto' | 'generic'
  gpuFilter?: string
  /** Esperas crecientes (ms) para reintentos acotados tras un fallo transitorio de compilación. */
  retryDelaysMs?: readonly number[]
  now?: () => number
  compilerEnv?: CompileEnvironment
  log?: (message: string) => void
}

function attachSafeStreamErrorHandlers(proc: ChildProcess): void {
  proc.stdin?.on('error', () => undefined)
  proc.stdout?.on('error', () => undefined)
  proc.stderr?.on('error', () => undefined)
}

function isProcessAlive(proc: ChildProcess | null): proc is ChildProcess {
  return Boolean(proc && !proc.killed && proc.exitCode === null)
}

function isWritableStdin(proc: ChildProcess): boolean {
  const stdin = proc.stdin
  return Boolean(stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable)
}

export class SmtcWindowsBridge implements SmtcSource {
  private proc: ChildProcess | null = null
  private starting: Promise<ChildProcess> | null = null
  private compileProc: ChildProcess | null = null
  private procUsingExe = false
  private procReplied = false
  private generation = 0
  private releasePending = false
  private inFlightRequests = 0
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly activeConsumers = new Set<string>()
  private buffer = ''
  private stderrTail = ''
  private verifiedHelper: VerifiedHelper | null = null
  private permanentFallbackReason: string | null = null
  private transientFailures = 0
  private retryNotBefore = 0
  private recoveringNative = false
  private loggedFallback = false
  private loggedDiagnosticKey = ''
  private lastGpuSource: string | null = null
  private lastGpuName: string | null = null
  private hostInfo: HostArchInfo
  /** Carátulas recibidas, por clave del puente (LRU, máximo 32): los bytes no viajan dos veces. */
  private readonly thumbCache = new Map<string, string>()

  private readonly timeoutMs: number
  private readonly probeTimeoutMs: number
  private readonly scriptPath: string
  private readonly csPath: string
  private readonly exeOverride: string | undefined
  private readonly binDirOverride: string | undefined
  private readonly platform: string
  private readonly forceScript: boolean
  private readonly gpuMode: 'auto' | 'generic'
  private readonly gpuFilter: string
  private readonly retryDelaysMs: readonly number[]
  private readonly now: () => number
  private readonly compilerEnv: CompileEnvironment
  private readonly log: ((message: string) => void) | undefined

  constructor(options: WindowsBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 5000
    this.probeTimeoutMs = options.probeTimeoutMs ?? Math.min(8000, Math.max(2500, this.timeoutMs))
    this.scriptPath = options.scriptPath ?? fileURLToPath(new URL('./smtc-bridge.ps1', import.meta.url))
    this.csPath = options.csPath ?? join(dirname(this.scriptPath), 'WindowsBridge.cs')
    this.exeOverride = options.exePath
    this.binDirOverride = options.binDir
    this.platform = options.platform ?? process.platform
    this.forceScript = options.forceScript ?? false
    this.gpuMode =
      options.gpuMode ??
      (process.env.ORCA_NOW_PLAYING_GPU_SOURCE?.trim().toLowerCase() === 'generic' ? 'generic' : 'auto')
    this.gpuFilter = options.gpuFilter ?? (process.env.ORCA_NOW_PLAYING_GPU_FILTER?.trim() || '')
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    this.now = options.now ?? Date.now
    this.compilerEnv = options.compilerEnv ?? {}
    this.log = options.log
    this.hostInfo = detectHostArch(this.compilerEnv)
    if (this.forceScript) this.permanentFallbackReason = 'forceScript'
    else if (this.platform !== 'win32') this.permanentFallbackReason = WINDOWS_PROBLEM
  }

  /** Indica si el proceso helper está levantado ahora mismo (útil para tests y diagnóstico). */
  get isRunning(): boolean {
    return isProcessAlive(this.proc)
  }

  /** Indica si está corriendo con el helper C# nativo (false si está parado o en respaldo PowerShell). */
  get isUsingNativeHelper(): boolean {
    return this.isRunning && this.procUsingExe
  }

  /** Resumen actual de arquitectura, compilador y GPU para diagnóstico y tests. */
  getDiagnostics(): HelperDiagnostics {
    const helperArch: WindowsArch = this.verifiedHelper
      ? this.verifiedHelper.helperArch
      : this.hostInfo.processArch
    const compiler = this.verifiedHelper ? this.verifiedHelper.compilerLabel : 'powershell'
    return {
      hostArch: this.verifiedHelper?.hostArch ?? this.hostInfo.hostArch,
      helperArch,
      compiler,
      usingFallback: !this.procUsingExe,
      gpuSource: this.lastGpuSource,
      gpuName: this.lastGpuName,
      transientFailures: this.transientFailures,
      permanentFallbackReason: this.permanentFallbackReason
    }
  }

  /** Consumidor de música que comparte este proceso con sistema sin cerrárselo al otro. */
  musicConsumer(): SmtcSource {
    return {
      poll: () => {
        this.activeConsumers.add('music')
        this.releasePending = false
        return this.poll()
      },
      control: (input) => {
        this.activeConsumers.add('music')
        this.releasePending = false
        return this.control(input)
      },
      stop: () => this.releaseConsumer('music')
    }
  }

  /** Consumidor de sistema que comparte el mismo proceso helper con música. */
  systemConsumer(): SystemHelperSource {
    return {
      sample: (req) => {
        this.activeConsumers.add('system')
        this.releasePending = false
        return this.sampleSystem(req)
      },
      stop: () => this.releaseConsumer('system')
    }
  }

  private releaseConsumer(name: string): void {
    this.activeConsumers.delete(name)
    if (this.activeConsumers.size === 0) {
      if (this.pending.size === 0 && this.inFlightRequests === 0 && !this.starting) {
        this.releasePending = false
        this.teardown(new Error('Puente de Windows detenido'))
      } else {
        this.releasePending = true
      }
    }
  }

  private maybeReleaseAfterPending(): void {
    if (
      this.releasePending &&
      this.activeConsumers.size === 0 &&
      this.pending.size === 0 &&
      this.inFlightRequests === 0 &&
      !this.starting
    ) {
      this.releasePending = false
      this.teardown(new Error('Puente de Windows detenido'))
    }
  }

  async poll(): Promise<PollResult> {
    if (this.platform !== 'win32') return { sessions: [], problem: WINDOWS_PROBLEM }
    const answer = await this.request({ cmd: 'poll' })
    if (!answer || answer.ok === false) {
      throw new Error(string(answer?.error) || 'Windows no respondió el sondeo')
    }
    const raw = Array.isArray(answer.sessions) ? answer.sessions : []
    const sessions: MediaSession[] = []
    for (const item of raw) {
      const session = toSession(item, (key) => this.cachedThumbnail(key))
      if (!session) continue
      const key = string((item as Raw)?.thumbnailKey)
      if (session.thumbnail && key) this.storeThumbnail(key, session.thumbnail)
      sessions.push(session)
    }
    return { sessions, problem: null }
  }

  async control(input: ControlInput): Promise<ControlOutput> {
    if (this.platform !== 'win32') return { ok: false, error: WINDOWS_PROBLEM }
    try {
      const payload: Record<string, unknown> = {
        cmd: 'control',
        sessionId: input.sessionId ?? null,
        action: input.action
      }
      if (input.positionSec != null) payload.positionSec = Math.max(0, input.positionSec)
      if (typeof input.shuffle === 'boolean') payload.shuffle = input.shuffle
      if (input.repeatMode) payload.repeatMode = input.repeatMode
      if (typeof input.volume === 'number' && Number.isFinite(input.volume)) {
        payload.volume = Math.min(1, Math.max(0, input.volume))
      }
      if (typeof input.muted === 'boolean') payload.muted = input.muted
      const answer = await this.request(payload)
      if (answer?.ok) return { ok: true }
      return { ok: false, error: string(answer?.error) || 'La app no aceptó la acción' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async sampleSystem(req: SystemHelperRequest): Promise<SystemHelperReply | null> {
    if (this.platform !== 'win32') return null
    const gpuMode = req.gpuMode ?? this.gpuMode
    const gpuFilter = req.gpuFilter ?? this.gpuFilter
    const payload: Record<string, unknown> = {
      cmd: 'system',
      net: req.net,
      disk: req.disk,
      gpu: req.gpu,
      processes: req.processes
    }
    if (gpuMode === 'generic') payload.gpuMode = 'generic'
    if (gpuFilter) payload.gpuFilter = gpuFilter
    const answer = await this.request(payload)
    if (!answer || answer.ok === false) {
      throw new Error(string(answer?.error) || 'Windows no respondió las métricas de sistema')
    }
    if (answer.unsupported === true) {
      const retryable = this.canRetryNativeLater()
      return { unsupported: true, retryable, fallback: !this.procUsingExe, ts: Date.now(), cpuCount: 0 }
    }
    const parsed = parseSystemReply(answer)
    if (!this.procUsingExe) {
      parsed.fallback = true
      parsed.retryable = this.canRetryNativeLater()
    }
    this.recordSystemDiagnostics(parsed)
    return parsed
  }

  stop(): void {
    this.activeConsumers.clear()
    this.releasePending = false
    this.generation += 1
    if (this.compileProc) {
      try {
        this.compileProc.kill()
      } catch {
        /* ya murió */
      }
      this.compileProc = null
    }
    this.teardown(new Error('Puente de Windows detenido'))
  }

  private cachedThumbnail(key: string): string | null {
    const url = this.thumbCache.get(key)
    if (!url) return null
    this.thumbCache.delete(key)
    this.thumbCache.set(key, url)
    return url
  }

  private storeThumbnail(key: string, url: string): void {
    this.thumbCache.delete(key)
    this.thumbCache.set(key, url)
    while (this.thumbCache.size > THUMBNAIL_CACHE_MAX) {
      const oldest = this.thumbCache.keys().next().value
      if (oldest === undefined) break
      this.thumbCache.delete(oldest)
    }
  }

  private canRetryNativeLater(): boolean {
    if (this.permanentFallbackReason || this.forceScript || this.platform !== 'win32') return false
    return this.transientFailures > 0 && this.transientFailures <= this.retryDelaysMs.length
  }

  private shouldAttemptNativeCompileNow(): boolean {
    if (this.permanentFallbackReason || this.forceScript || this.platform !== 'win32') return false
    if (this.transientFailures === 0) return true
    if (this.transientFailures > this.retryDelaysMs.length) return false
    return this.now() >= this.retryNotBefore
  }

  private recordTransientFailure(detail: string): void {
    const delayIdx = Math.min(this.transientFailures, Math.max(0, this.retryDelaysMs.length - 1))
    const delay = this.retryDelaysMs.length > 0 ? this.retryDelaysMs[delayIdx]! : 60_000
    this.transientFailures += 1
    this.retryNotBefore = this.now() + delay
    this.noteFallback(detail)
  }

  private recordSystemDiagnostics(reply: SystemHelperReply): void {
    if (reply.hostArch) {
      const h = normalizeArchName(reply.hostArch)
      if (h !== 'unknown') this.hostInfo = { ...this.hostInfo, hostArch: h }
    }
    const gpuSource = reply.gpuSource ?? reply.gpu?.source ?? (reply.gpu ? 'nvml' : 'none')
    const gpuName = reply.gpu?.name?.trim() || null
    this.lastGpuSource = gpuSource
    this.lastGpuName = gpuName

    const hostArch = this.verifiedHelper?.hostArch ?? this.hostInfo.hostArch
    const helperArch =
      normalizeArchName(reply.helperArch) !== 'unknown'
        ? normalizeArchName(reply.helperArch)
        : this.verifiedHelper?.helperArch ?? this.hostInfo.processArch
    const emulated =
      this.verifiedHelper?.emulated ??
      (hostArch !== 'unknown' && helperArch !== 'unknown' && hostArch !== helperArch)
    const compiler = this.procUsingExe
      ? this.verifiedHelper?.compilerLabel ?? 'exe'
      : 'powershell'
    const helperDesc = `${helperArch}${emulated ? ' emulado' : ''} (${compiler})`
    const gpuDesc = gpuName ? `${gpuSource} (${gpuName})` : gpuSource
    const key = `${hostArch}|${helperDesc}|${gpuDesc}`
    if (key === this.loggedDiagnosticKey) return
    this.loggedDiagnosticKey = key
    this.log?.(`Diagnóstico Windows: equipo=${hostArch}, helper=${helperDesc}, gpu=${gpuDesc}`)
  }

  private async request(payload: Record<string, unknown>): Promise<Raw> {
    // Contabiliza el pedido ANTES del primer `await` para que `releaseConsumer()` en el mismo tick
    // marque `releasePending` en vez de cerrar `stdin` antes de escribir (P1-A).
    this.inFlightRequests += 1
    try {
      const proc = await this.ensure()
      // Verificación defensiva inmediatamente antes de escribir: si `stop()` o una muerte súbita cerró
      // el proceso entre `await ensure()` y aquí, rechazamos limpio sin tocar el stream cerrado (P1-A).
      if (proc !== this.proc || !isProcessAlive(proc) || !isWritableStdin(proc)) {
        throw new Error('Puente de Windows detenido')
      }
      const id = this.nextId++
      return await new Promise<Raw>((resolve, reject) => {
        let settled = false
        const finishResolve = (value: Raw) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.pending.delete(id)
          resolve(value)
        }
        const finishReject = (error: Error) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          this.pending.delete(id)
          reject(error)
        }
        const timer = setTimeout(() => {
          const error = new Error(this.withTail('Windows tardó demasiado en responder'))
          finishReject(error)
          this.teardown(error)
        }, this.timeoutMs)
        this.pending.set(id, { resolve: finishResolve, reject: finishReject, timer })
        try {
          proc.stdin!.write(`${JSON.stringify({ ...payload, id })}\n`, (error) => {
            if (!error) return
            finishReject(error instanceof Error ? error : new Error(String(error)))
          })
        } catch (error) {
          finishReject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    } finally {
      this.inFlightRequests -= 1
      this.maybeReleaseAfterPending()
    }
  }

  private async ensure(): Promise<ChildProcess> {
    if (isProcessAlive(this.proc)) {
      // Si corremos en respaldo PowerShell pero ya venció el enfriamiento de un fallo transitorio,
      // reintentamos recuperar el helper nativo C# sin perder la sesión activa (P1-C).
      if (
        !this.procUsingExe &&
        !this.recoveringNative &&
        this.pending.size === 0 &&
        this.shouldAttemptNativeCompileNow()
      ) {
        const recovered = await this.tryUpgradeFromFallback()
        if (recovered) return recovered
      }
      if (isProcessAlive(this.proc)) return this.proc
    }
    if (this.starting) return this.starting
    const promise = this.startProcess().finally(() => {
      if (this.starting === promise) this.starting = null
    })
    this.starting = promise
    return promise
  }

  private async tryUpgradeFromFallback(): Promise<ChildProcess | null> {
    this.recoveringNative = true
    const gen = this.generation
    try {
      const built = await this.resolveAndLaunchNativeHelper(gen)
      if (!built) return null
      if (gen !== this.generation || (this.releasePending && this.activeConsumers.size === 0)) {
        this.killDetachedProc(built.proc)
        return null
      }
      // Reemplaza el proceso PowerShell antiguo solo si no llegaron pedidos pendientes mientras compilaba.
      const oldProc = this.proc
      if (this.pending.size > 0) {
        this.killDetachedProc(built.proc)
        return null
      }
      this.attachActiveProcess(built.proc, true, built.helper, true)
      if (oldProc && oldProc !== built.proc) {
        this.killDetachedProc(oldProc)
      }
      return built.proc
    } catch {
      return null
    } finally {
      this.recoveringNative = false
    }
  }

  private async startProcess(): Promise<ChildProcess> {
    if (isProcessAlive(this.proc)) return this.proc
    const gen = this.generation

    let launched: { proc: ChildProcess; helper: VerifiedHelper } | null = null
    if (this.verifiedHelper && existsSync(this.verifiedHelper.exePath)) {
      const spawned = this.trySpawnNative(this.verifiedHelper.exePath)
      if (spawned) {
        launched = { proc: spawned, helper: this.verifiedHelper }
      } else {
        this.verifiedHelper = null
        this.recordTransientFailure('el helper compilado no pudo volver a arrancar')
      }
    } else if (this.shouldAttemptNativeCompileNow()) {
      launched = await this.resolveAndLaunchNativeHelper(gen)
    }

    // Si todos los consumidores se detuvieron o se llamó stop() mientras compilaba/verificaba,
    // nunca spawnear un huérfano ni contar la cancelación como fallo (P1-C).
    if (gen !== this.generation || (this.releasePending && this.activeConsumers.size === 0)) {
      if (launched) this.killDetachedProc(launched.proc)
      this.releasePending = false
      throw new Error('Puente de Windows detenido')
    }

    if (isProcessAlive(this.proc)) {
      if (launched) this.killDetachedProc(launched.proc)
      return this.proc
    }

    if (launched) {
      this.attachActiveProcess(launched.proc, true, launched.helper, launched.proc.stdout !== null && this.verifiedHelper === launched.helper)
      return launched.proc
    }

    const psProc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    )
    this.attachActiveProcess(psProc, false, null, false)
    return psProc
  }

  private attachActiveProcess(
    proc: ChildProcess,
    usingExe: boolean,
    helper: VerifiedHelper | null,
    alreadyReplied: boolean
  ): void {
    attachSafeStreamErrorHandlers(proc)
    this.proc = proc
    this.procUsingExe = usingExe
    this.procReplied = alreadyReplied
    if (helper) this.verifiedHelper = helper
    this.buffer = ''
    this.stderrTail = ''
    proc.stdout?.removeAllListeners('data')
    proc.stderr?.removeAllListeners('data')
    proc.removeAllListeners('error')
    proc.removeAllListeners('exit')
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => {
      if (this.proc !== proc) return
      this.onData(chunk)
    })
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      if (this.proc !== proc) return
      this.stderrTail = (this.stderrTail + chunk).slice(-2000)
    })
    proc.on('error', (error) => {
      if (this.proc !== proc) return
      const detail = error instanceof Error ? error.message : String(error)
      if (this.procUsingExe && !this.procReplied) {
        this.verifiedHelper = null
        this.recordTransientFailure(detail)
      }
      this.teardown(new Error(this.withTail(detail)))
    })
    proc.on('exit', (code) => {
      if (this.proc !== proc) return
      if (this.procUsingExe && !this.procReplied) {
        this.verifiedHelper = null
        this.recordTransientFailure(`el helper cerró antes de responder (exit ${code ?? '?'})`)
      }
      this.teardown(new Error(this.withTail('Se cerró el puente con Windows')))
    })
  }

  private trySpawnNative(exePath: string): ChildProcess | null {
    try {
      const proc = spawn(exePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      attachSafeStreamErrorHandlers(proc)
      return proc
    } catch {
      return null
    }
  }

  private killDetachedProc(proc: ChildProcess): void {
    try {
      proc.stdin?.end()
    } catch {
      /* ya murió */
    }
    try {
      proc.kill()
    } catch {
      /* ya murió */
    }
  }

  private isCancelledFor(gen: number): boolean {
    return gen !== this.generation || (this.releasePending && this.activeConsumers.size === 0)
  }

  /**
   * Prueba candidatos en orden (nativo ARM64 -> AnyCPU+manifiesto -> x64 emulado -> AnyCPU en ARM64;
   * x64 -> AnyCPU en x64) y verifica cada uno con un arranque y respuesta `info` reales.
   * Una cancelación por `stop()` / `releaseConsumer()` jamás incrementa `transientFailures` ni loguea fallback.
   */
  private async resolveAndLaunchNativeHelper(
    gen: number
  ): Promise<{ proc: ChildProcess; helper: VerifiedHelper } | null> {
    if (this.forceScript || this.platform !== 'win32') return null

    if (this.exeOverride) {
      const probed = await this.spawnAndProbe(this.exeOverride, null, gen)
      if (probed.cancelled) return null
      if (probed.ok) {
        this.verifiedHelper = probed.helper
        this.transientFailures = 0
        this.retryNotBefore = 0
        this.loggedFallback = false
        return { proc: probed.proc, helper: probed.helper }
      }
      this.recordTransientFailure(probed.detail)
      return null
    }

    const plan = planCompileCandidates(this.compilerEnv)
    this.hostInfo = plan.host
    if (plan.permanentUnavailable) {
      this.permanentFallbackReason = plan.reason
      this.noteFallback(plan.reason)
      return null
    }

    const binDir = this.binDirOverride ?? defaultBinDir(this.compilerEnv.env)
    let lastError = 'ningún candidato del helper C# pudo compilar y responder'

    for (const candidate of plan.candidates) {
      if (this.isCancelledFor(gen)) return null
      const built = await buildCandidate({
        candidate,
        csPath: this.csPath,
        metaDir: plan.metaDir,
        binDir,
        cleanLegacyTemp: !this.binDirOverride,
        deps: this.compilerEnv,
        isCancelled: () => this.isCancelledFor(gen),
        onSpawnCompile: (child) => {
          this.compileProc = child
        }
      })

      if (built.cancelled || this.isCancelledFor(gen)) return null
      if (!built.ok) {
        lastError = `${candidate.label}: ${built.detail}`
        continue
      }

      const probed = await this.spawnAndProbe(built.exePath, candidate, gen)
      if (probed.cancelled || this.isCancelledFor(gen)) return null
      if (probed.ok) {
        this.verifiedHelper = probed.helper
        this.transientFailures = 0
        this.retryNotBefore = 0
        this.loggedFallback = false
        return { proc: probed.proc, helper: probed.helper }
      }
      lastError = `${candidate.label}: ${probed.detail}`
    }

    if (this.isCancelledFor(gen)) return null
    this.recordTransientFailure(lastError)
    return null
  }

  /** Arranca el .exe candidato y verifica una respuesta JSON real a `{"cmd":"info"}`. */
  private async spawnAndProbe(
    exePath: string,
    candidate: CompileCandidate | null,
    gen: number
  ): Promise<
    | { ok: true; proc: ChildProcess; helper: VerifiedHelper; cancelled?: false }
    | { ok: false; detail: string; cancelled?: boolean }
  > {
    if (this.isCancelledFor(gen)) return { ok: false, detail: 'cancelado', cancelled: true }
    let proc: ChildProcess
    try {
      proc = spawn(exePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
    attachSafeStreamErrorHandlers(proc)
    proc.stdout?.setEncoding('utf8')
    proc.stderr?.setEncoding('utf8')

    return new Promise((resolve) => {
      let settled = false
      let buf = ''
      let errTail = ''
      const finish = (
        result:
          | { ok: true; proc: ChildProcess; helper: VerifiedHelper; cancelled?: false }
          | { ok: false; detail: string; cancelled?: boolean }
      ) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        proc.stdout?.removeListener('data', onData)
        proc.stderr?.removeListener('data', onErr)
        proc.removeListener('error', onProcErr)
        proc.removeListener('exit', onProcExit)
        if (!result.ok) this.killDetachedProc(proc)
        resolve(result)
      }

      const timer = setTimeout(() => {
        finish({ ok: false, detail: `el helper no respondió al arranque (${errTail.trim() || 'timeout'})` })
      }, this.probeTimeoutMs)

      const onErr = (chunk: string) => {
        errTail = (errTail + chunk).slice(-500)
      }
      const onProcErr = (error: Error) => {
        if (this.isCancelledFor(gen)) finish({ ok: false, detail: 'cancelado', cancelled: true })
        else finish({ ok: false, detail: error.message })
      }
      const onProcExit = (code: number | null) => {
        if (this.isCancelledFor(gen)) finish({ ok: false, detail: 'cancelado', cancelled: true })
        else finish({ ok: false, detail: `el helper cerró antes de responder (exit ${code ?? '?'})` })
      }
      const onData = (chunk: string) => {
        buf += chunk
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        const line = buf.slice(0, nl).trim()
        if (!line) return
        let msg: Raw
        try {
          msg = JSON.parse(line) as Raw
        } catch {
          finish({ ok: false, detail: 'respuesta inválida al arranque del helper' })
          return
        }
        if (this.isCancelledFor(gen)) {
          finish({ ok: false, detail: 'cancelado', cancelled: true })
          return
        }
        // Acepta `ok: true` de `info` y también un helper antiguo/override que responda JSON válido con el mismo id.
        if (msg.id !== 0) return
        if (msg.ok !== true && !String(msg.error ?? '').includes('Comando desconocido')) {
          finish({ ok: false, detail: string(msg.error) || 'el helper rechazó la verificación inicial' })
          return
        }
        const hostArch =
          normalizeArchName(msg.hostArch) !== 'unknown'
            ? normalizeArchName(msg.hostArch)
            : this.hostInfo.hostArch
        const helperArch =
          normalizeArchName(msg.helperArch) !== 'unknown'
            ? normalizeArchName(msg.helperArch)
            : candidate?.targetArch === 'arm64'
              ? 'arm64'
              : candidate?.targetArch === 'x64'
                ? 'x64'
                : this.hostInfo.processArch
        const emulated =
          typeof msg.emulated === 'boolean'
            ? msg.emulated
            : hostArch !== 'unknown' && helperArch !== 'unknown' && hostArch !== helperArch
        const helper: VerifiedHelper = {
          exePath,
          candidate,
          hostArch,
          helperArch,
          emulated,
          compilerLabel: candidate ? candidate.compilerTag : 'exe'
        }
        finish({ ok: true, proc, helper })
      }

      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onErr)
      proc.on('error', onProcErr)
      proc.on('exit', onProcExit)

      try {
        if (!isWritableStdin(proc)) {
          finish({ ok: false, detail: 'stdin cerrado al verificar el helper' })
          return
        }
        proc.stdin!.write('{"id":0,"cmd":"info"}\n', (error) => {
          if (error) finish({ ok: false, detail: error.message })
        })
      } catch (error) {
        finish({ ok: false, detail: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  private noteFallback(detail: string): void {
    if (this.loggedFallback) return
    this.loggedFallback = true
    this.log?.(`Puente con PowerShell (sin helper C#): ${detail}`)
  }

  private teardown(error: Error): void {
    this.generation += 1
    const proc = this.proc
    this.proc = null
    this.procUsingExe = false
    this.procReplied = false
    this.buffer = ''
    for (const pending of [...this.pending.values()]) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    if (proc) {
      this.killDetachedProc(proc)
    }
  }

  private withTail(base: string): string {
    const tail = this.stderrTail
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1)
    return tail ? `${base} — ${tail.slice(0, 200)}` : base
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let end = this.buffer.indexOf('\n')
    while (end >= 0) {
      const line = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end + 1)
      end = this.buffer.indexOf('\n')
      if (!line) continue
      let message: Raw
      try {
        message = JSON.parse(line) as Raw
      } catch {
        continue
      }
      const id = Number(message?.id)
      const pending = this.pending.get(id)
      if (!pending) continue
      this.procReplied = true
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(message)
    }
    if (this.buffer.length > MAX_BUFFER) {
      this.teardown(new Error(this.withTail('La salida del puente superó el límite esperado')))
      return
    }
    this.maybeReleaseAfterPending()
  }
}

export const WindowsBridge = SmtcWindowsBridge

export function parseSystemReply(raw: Raw): SystemHelperReply {
  const out: SystemHelperReply = {
    ts: num(raw.ts) || Date.now(),
    cpuCount: Math.max(0, Math.round(num(raw.cpuCount)))
  }
  if (raw.fallback === true) out.fallback = true
  if (raw.retryable === true) out.retryable = true
  if (typeof raw.hostArch === 'string' && raw.hostArch) out.hostArch = raw.hostArch
  if (typeof raw.helperArch === 'string' && raw.helperArch) out.helperArch = raw.helperArch
  if (typeof raw.gpuSource === 'string' && raw.gpuSource) out.gpuSource = raw.gpuSource
  if (Array.isArray(raw.missing)) {
    const missing = raw.missing.map((x) => string(x)).filter(Boolean)
    if (missing.length > 0) out.missing = missing
  }
  if (raw.net && typeof raw.net === 'object') {
    out.net = {
      rxBytes: Math.max(0, num(raw.net.rxBytes)),
      txBytes: Math.max(0, num(raw.net.txBytes)),
      ifCount: Math.max(0, Math.round(num(raw.net.ifCount)))
    }
  } else if (raw.net === null) {
    out.net = null
  }
  if (raw.disk && typeof raw.disk === 'object') {
    out.disk = {
      readBytes: Math.max(0, num(raw.disk.readBytes)),
      writeBytes: Math.max(0, num(raw.disk.writeBytes)),
      drives: Math.max(0, Math.round(num(raw.disk.drives)))
    }
  } else if (raw.disk === null) {
    out.disk = null
  }
  if (raw.gpu && typeof raw.gpu === 'object') {
    const temp = raw.gpu.temp == null ? null : num(raw.gpu.temp)
    const rawMemTotal = raw.gpu.memTotal == null ? null : num(raw.gpu.memTotal)
    const rawSharedLimit = raw.gpu.sharedLimit == null ? null : num(raw.gpu.sharedLimit)
    const memKind: RawHelperGpuMemoryKind =
      raw.gpu.memKind === 'shared' ? 'shared' : 'dedicated'
    out.gpu = {
      name: string(raw.gpu.name),
      util: Math.min(100, Math.max(0, num(raw.gpu.util))),
      memUsed: Math.max(0, num(raw.gpu.memUsed)),
      memTotal:
        rawMemTotal != null && Number.isFinite(rawMemTotal) && rawMemTotal > 0
          ? rawMemTotal
          : null,
      memKind,
      sharedLimit:
        rawSharedLimit != null && Number.isFinite(rawSharedLimit) && rawSharedLimit > 0
          ? rawSharedLimit
          : null,
      temp: temp != null && Number.isFinite(temp) ? temp : null,
      source: typeof raw.gpu.source === 'string' && raw.gpu.source ? raw.gpu.source : undefined
    }
  } else if (raw.gpu === null) {
    out.gpu = null
  }
  if (raw.sysTotalTicks !== undefined) {
    out.sysTotalTicks = Math.max(0, num(raw.sysTotalTicks))
  }
  if (Array.isArray(raw.processes)) {
    const list: RawHelperProcess[] = []
    for (const item of raw.processes) {
      if (!item || typeof item !== 'object') continue
      const name = string(item.n)
      if (!name) continue
      list.push({
        p: Math.max(0, Math.round(num(item.p))),
        c: num(item.c),
        n: name,
        t: Math.max(0, num(item.t)),
        m: Math.max(0, num(item.m))
      })
    }
    out.processes = list
  } else if (raw.processes === null) {
    out.processes = null
  }
  return out
}

/**
 * Traduce una sesión cruda del puente a MediaSession. Si el puente avisa `thumbnailUnchanged`,
 * la carátula se resuelve desde la caché del cliente con `thumbnailKey`.
 */
export function toSession(raw: unknown, lookupThumbnail?: (key: string) => string | null): MediaSession | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Raw
  const appId = string(item.appId)
  const id = string(item.sessionId) || appId
  if (!id && !appId) return null
  const statusText = string(item.status).toLowerCase()
  const status: PlaybackStatus = STATUSES.has(statusText) ? (statusText as PlaybackStatus) : 'unknown'
  const sent = string(item.thumbnail)
  const key = string(item.thumbnailKey)
  let thumbnail: string | null = sent && validThumbnailDataUrl(sent) ? sent : null
  if (!thumbnail && item.thumbnailUnchanged === true && key && lookupThumbnail) {
    const cached = lookupThumbnail(key)
    thumbnail = cached && validThumbnailDataUrl(cached) ? cached : null
  }
  const rawRepeat = string(item.repeatMode).toLowerCase()
  const repeatMode: RepeatMode | null = REPEATS.has(rawRepeat) ? (rawRepeat as RepeatMode) : null
  const shuffleActive = typeof item.shuffleActive === 'boolean' ? item.shuffleActive : null
  const numericVolume =
    typeof item.volume === 'number' && Number.isFinite(item.volume) ? Math.min(1, Math.max(0, item.volume)) : null
  const canVolume = item.canVolume === true && numericVolume !== null
  return {
    id: id || appId,
    appId,
    app: resolveApp(appId || id),
    title: string(item.title),
    artist: string(item.artist),
    album: string(item.album),
    status,
    timeline: {
      positionSec: Math.max(0, num(item.positionSec)),
      durationSec: Math.max(0, num(item.durationSec)),
      lastUpdatedMs: Math.max(0, num(item.lastUpdatedMs))
    },
    capabilities: {
      canPlay: item.canPlay === true,
      canPause: item.canPause === true,
      canNext: item.canNext === true,
      canPrevious: item.canPrevious === true,
      canSeek: item.canSeek === true,
      canShuffle: item.canShuffle === true,
      canRepeat: item.canRepeat === true,
      canVolume
    },
    shuffleActive,
    repeatMode,
    volume: canVolume ? numericVolume : null,
    muted: canVolume && item.muted === true,
    thumbnail
  }
}

const string = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : String(value))
const num = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}
