// Sondea SMTC con ritmo adaptativo, responde el long polling del panel y avisa a la barra de estado
// apenas cambia lo que muestra. Guarda "Escuchado recién" solo en memoria para esta sesión de Orca.
// Reposo frío: con música deshabilitada en panel y barra (o sin panel abierto y barra apagada)
// no sondea ni retiene el puente (0 MB, 0% CPU).
import {
  DEFAULT_PREFS,
  type ControlInput,
  type ControlOutput,
  type MediaSession,
  type NowPlayingPrefs,
  type NowPlayingSnapshot,
  type RecentTrack,
  type WatchOutput
} from './core/model.ts'
import {
  formatStatusBar,
  interpolatePosition,
  pushRecentTrack,
  rankSessions,
  snapshotRevision,
  type StatusBarText
} from './core/state.ts'
import type { SmtcSource } from './sources/smtc-windows.ts'

export type StatusBarUpdate = StatusBarText & { visible: boolean }

export type FeedOptions = {
  source: SmtcSource
  log: (message: string) => void
  /** Se llama solo cuando cambia lo que la barra de estado muestra (o su visibilidad). */
  onStatusBar?: (update: StatusBarUpdate) => void
  prefs?: Partial<NowPlayingPrefs>
  now?: () => number
  holdMs?: number
  liveMs?: number
  idleMs?: number
  idleGraceMs?: number
}

const SEEK_DRIFT_SEC = 2.5

export class Feed {
  private readonly source: SmtcSource
  private readonly log: (message: string) => void
  private readonly onStatusBar: FeedOptions['onStatusBar']
  private readonly now: () => number
  private readonly holdMs: number
  private readonly liveMs: number
  private readonly idleMs: number
  private readonly idleGraceMs: number
  private readonly boot = Date.now().toString(36)
  private version = 0
  private lastRevision = ''
  private snapshot: NowPlayingSnapshot
  private readonly waiting = new Set<() => void>()
  private watchers = 0
  private inFlightControls = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private followUp: ReturnType<typeof setTimeout> | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private busy = false
  private needRepoll = false
  private stopped = false
  private polling = false
  private prefs: NowPlayingPrefs
  private preferredId: string | null = null
  private lastRaw: MediaSession[] = []
  private recent: RecentTrack[] = []
  private problem: string | null = null
  private loggedProblem: string | null = null
  private lastBarKey = ''

  constructor(options: FeedOptions) {
    this.source = options.source
    this.log = options.log
    this.onStatusBar = options.onStatusBar
    this.now = options.now ?? Date.now
    this.holdMs = options.holdMs ?? 20_000
    this.liveMs = options.liveMs ?? 1000
    this.idleMs = options.idleMs ?? 3000
    this.idleGraceMs = options.idleGraceMs ?? 4000
    this.prefs = { ...DEFAULT_PREFS, ...options.prefs }
    this.snapshot = this.compose()
    this.polling = this.wantPolling
    if (this.polling) this.schedule(0)
  }

  async watch(rev: string | null, signal?: AbortSignal): Promise<WatchOutput> {
    this.watchers += 1
    if (this.wantPolling) this.wake()
    try {
      if (this.version === 0 || rev === this.rev) await this.change(signal)
      return { rev: this.rev, snapshot: this.version > 0 && rev !== this.rev ? this.snapshot : null }
    } finally {
      this.watchers -= 1
      this.maybeIdle()
    }
  }

  async control(input: ControlInput): Promise<ControlOutput> {
    this.inFlightControls += 1
    this.wake()
    try {
      const sessionId = input.sessionId ?? this.snapshot.activeSessionId ?? null
      const result = await this.source.control({ ...input, sessionId })
      if (result.ok) this.repollSoon()
      return result
    } finally {
      this.inFlightControls -= 1
      this.maybeIdle()
    }
  }

  selectSession(sessionId: string | null): NowPlayingSnapshot {
    this.preferredId = sessionId ?? null
    this.publish(this.compose())
    return this.snapshot
  }

  setPrefs(partial: Partial<NowPlayingPrefs>): NowPlayingSnapshot {
    const next: NowPlayingPrefs = { ...this.prefs }
    if (typeof partial?.showInPanel === 'boolean') next.showInPanel = partial.showInPanel
    if (typeof partial?.showInStatusBar === 'boolean') next.showInStatusBar = partial.showInStatusBar
    if (partial?.statusBarFormat === 'title-artist' || partial?.statusBarFormat === 'title') {
      next.statusBarFormat = partial.statusBarFormat
    }
    if (
      next.showInPanel === this.prefs.showInPanel &&
      next.showInStatusBar === this.prefs.showInStatusBar &&
      next.statusBarFormat === this.prefs.statusBarFormat
    ) {
      return this.snapshot
    }
    this.prefs = next
    this.publish(this.compose())
    if (this.wantPolling) this.wake()
    else this.maybeIdle()
    return this.snapshot
  }

  getSnapshot(): NowPlayingSnapshot {
    return this.snapshot
  }

  stop(): void {
    this.stopped = true
    this.polling = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.followUp) clearTimeout(this.followUp)
    this.followUp = undefined
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    for (const wake of [...this.waiting]) wake()
    try {
      this.source.stop()
    } catch {
      // Al cerrar, cualquier error de la fuente es secundario.
    }
  }

  /** Solo sondea si música está activa en el panel (con watcher), hay un control en vuelo o la barra está encendida. */
  private get wantPolling(): boolean {
    return (this.watchers > 0 && this.prefs.showInPanel) || this.inFlightControls > 0 || this.prefs.showInStatusBar
  }

  private wake(): void {
    if (this.stopped) return
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    this.polling = true
    this.schedule(0)
  }

  private goIdle(): void {
    if (this.stopped || !this.polling) return
    this.polling = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.followUp) clearTimeout(this.followUp)
    this.followUp = undefined
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    try {
      this.source.stop()
    } catch {
      // Apagar es secundario.
    }
  }

  private maybeIdle(): void {
    if (this.stopped || this.busy || this.wantPolling) return
    if (this.idleGraceMs <= 0) {
      this.goIdle()
      return
    }
    if (this.idleTimer) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (!this.stopped && !this.busy && !this.wantPolling) this.goIdle()
    }, this.idleGraceMs)
  }

  private get rev(): string {
    return `${this.boot}:${this.version}`
  }

  private change(signal?: AbortSignal): Promise<void> {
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

  private schedule(ms: number): void {
    if (this.stopped || !this.polling || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.tick()
    }, ms)
  }

  private nextDelay(): number {
    const playing = this.snapshot.sessions.some((session) => session.status === 'playing')
    return playing || (this.watchers > 0 && this.prefs.showInPanel) ? this.liveMs : this.idleMs
  }

  private async tick(): Promise<void> {
    if (this.stopped || !this.polling) return
    await this.pollOnce()
    if (this.stopped || !this.polling) return
    if (!this.wantPolling) {
      this.maybeIdle()
      return
    }
    this.schedule(this.nextDelay())
  }

  private repollSoon(): void {
    if (this.stopped || !this.polling) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.followUp) clearTimeout(this.followUp)
    this.followUp = setTimeout(() => {
      this.followUp = undefined
      if (this.timer) clearTimeout(this.timer)
      this.timer = undefined
      this.schedule(0)
    }, 250)
    this.schedule(0)
  }

  private async pollOnce(): Promise<void> {
    if (this.busy) {
      this.needRepoll = true
      return
    }
    this.busy = true
    try {
      const result = await this.source.poll()
      this.lastRaw = result.sessions
      this.problem = result.problem
      this.loggedProblem = null
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.problem = 'No pude leer la música de Windows'
      if (this.loggedProblem !== detail) {
        this.loggedProblem = detail
        this.log(`No pude leer la música de Windows: ${detail}`)
      }
    } finally {
      this.busy = false
      this.publish(this.compose())
      if (!this.wantPolling) {
        this.maybeIdle()
      } else if (this.needRepoll && !this.stopped) {
        this.needRepoll = false
        this.schedule(0)
      }
    }
  }

  private compose(): NowPlayingSnapshot {
    const now = this.now()
    const { sessions, activeSessionId } = rankSessions(this.lastRaw, this.preferredId)
    const active = sessions.find((s) => s.id === activeSessionId) ?? null
    if (active && (active.status === 'playing' || active.status === 'paused')) {
      this.recent = pushRecentTrack(this.recent, active, now)
    }
    return {
      sessions,
      activeSessionId,
      recent: this.recent,
      prefs: { ...this.prefs },
      problem: this.problem,
      updatedAt: now
    }
  }

  private publish(next: NowPlayingSnapshot): void {
    const drift = this.hasSeekDrift(this.snapshot, next)
    this.snapshot = next
    const revision = snapshotRevision(next)
    if (this.version > 0 && revision === this.lastRevision && !drift) return
    this.lastRevision = revision
    this.version += 1
    for (const wake of [...this.waiting]) wake()
    this.emitStatusBar(next)
  }

  private hasSeekDrift(previous: NowPlayingSnapshot, next: NowPlayingSnapshot): boolean {
    const now = this.now()
    for (const session of next.sessions) {
      const prev = previous.sessions.find((item) => item.id === session.id)
      if (!prev || prev.status !== session.status) continue
      const expected = interpolatePosition(prev, now)
      const actual = interpolatePosition(session, now)
      if (Math.abs(actual - expected) > SEEK_DRIFT_SEC) return true
    }
    return false
  }

  private emitStatusBar(snap: NowPlayingSnapshot): void {
    if (!this.onStatusBar) return
    const active = snap.sessions.find((session) => session.id === snap.activeSessionId) ?? null
    const update: StatusBarUpdate = {
      ...formatStatusBar(active, snap.prefs.statusBarFormat),
      visible: Boolean(active && snap.prefs.showInStatusBar)
    }
    const key = JSON.stringify(update)
    if (key === this.lastBarKey) return
    this.lastBarKey = key
    try {
      this.onStatusBar(update)
    } catch {
      // La barra de estado es un extra: si el host no la sostiene, no pasa nada.
    }
  }
}
