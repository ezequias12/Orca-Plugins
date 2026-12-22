// Lee las fuentes solo mientras alguien mira y responde apenas algo cambia (long polling): sin
// panel abierto no hay lecturas ni procesos.
import { Atlas } from './core/atlas.ts'
import { isLive, type Session, type Snapshot, type SourceData, type WatchOutput } from './core/model.ts'
import { compose } from './core/snapshot.ts'

const EMPTY: SourceData = { agents: [], launchers: [] }

export type OrcaReading = { data: SourceData; workers: ReadonlySet<string>; more: boolean }
export type SessionsReading = { sessions: Session[]; atlas: Atlas }

export type FeedOptions = {
  claude: () => Promise<SourceData>
  orca: () => Promise<OrcaReading>
  /** Cambia cuando conviene releer los workers de Orca. */
  orcaStamp: () => Promise<string>
  sessions: () => Promise<SessionsReading>
  /** Cambia cuando conviene releer las sesiones abiertas. */
  sessionsStamp: () => Promise<string>
  log: (message: string) => void
  tickMs?: number
  /** Cuánto espera un pedido antes de contestar "sin cambios". */
  holdMs?: number
  /** Relectura del CLI aunque el sello no cambie, con y sin algo corriendo. */
  liveMs?: number
  idleMs?: number
  /** Mientras un chat escribe, su sello cambia todo el tiempo: esto espacia las lecturas. */
  sessionsMs?: number
}

/** Una fuente que cuesta un proceso: se relee si cambió su sello o si pasó demasiado tiempo. */
type Gate = { stamp: string | null; readAt: number; busy: boolean }
const gate = (): Gate => ({ stamp: null, readAt: 0, busy: false })

export class Feed {
  private readonly options: Required<FeedOptions>
  private readonly boot = Date.now().toString(36)
  private version = 0
  private published = ''
  private snapshot: Snapshot = { agents: [], orchestrators: [], workspaces: {}, loading: true, problems: [] }
  private readonly waiting = new Set<() => void>()
  private watchers = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private claude: SourceData | null = null
  private orca: OrcaReading | null = null
  private sessions: SessionsReading | null = null
  private readonly orcaGate = gate()
  private readonly sessionsGate = gate()
  private readonly problems = new Map<string, string>()

  constructor(options: FeedOptions) {
    this.options = { tickMs: 1000, holdMs: 20_000, liveMs: 10_000, idleMs: 60_000, sessionsMs: 5_000, ...options }
  }

  async watch(rev: string | null, signal?: AbortSignal): Promise<WatchOutput> {
    this.watchers += 1
    try {
      if (!this.timer) this.schedule(0)
      if (this.version === 0 || rev === this.rev) await this.change(signal)
      return { rev: this.rev, snapshot: this.version > 0 && rev !== this.rev ? this.snapshot : null }
    } finally {
      this.watchers -= 1
    }
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    for (const wake of [...this.waiting]) wake()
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
      const limit = setTimeout(done, this.options.holdMs)
      signal?.addEventListener('abort', done, { once: true })
      this.waiting.add(done)
    })
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => void this.tick(), ms)
  }

  private async tick(): Promise<void> {
    await this.attempt('claude', 'No pude leer los subagentes de Claude', async () => {
      this.claude = await this.options.claude()
    })
    // El CLI tarda: corre aparte para no frenar a la otra fuente.
    void this.readOrca()
    void this.readSessions()
    this.publish()
    // Entre un pedido del panel y el siguiente no hay nadie mirando por un instante; una vuelta
    // de más no molesta, y si nadie vuelve, se detiene acá.
    if (this.watchers > 0) this.schedule(this.options.tickMs)
    else this.timer = undefined
  }

  private readOrca(): Promise<void> {
    const { orcaStamp, liveMs, idleMs } = this.options
    const live = this.orca?.data.agents.some((agent) => isLive(agent.state)) ?? false
    return this.through(this.orcaGate, orcaStamp, { min: 0, max: live ? liveMs : idleMs }, () =>
      this.attempt('orca', 'No pude leer los workers de Orca', async () => {
        this.orca = await this.options.orca()
        // Con detalles pendientes el sello queda vencido y la próxima vuelta sigue leyendo.
        if (this.orca.more) this.orcaGate.stamp = null
      })
    )
  }

  private readSessions(): Promise<void> {
    const { sessionsStamp, sessionsMs, liveMs, idleMs } = this.options
    // Lo que hace un agente en una terminal no pasa por la base que se mira para el sello.
    const live = this.sessions?.sessions.some((session) => session.terminal || session.state !== 'idle') ?? false
    return this.through(this.sessionsGate, sessionsStamp, { min: sessionsMs, max: live ? liveMs : idleMs }, () =>
      this.attempt('sessions', 'No pude leer los chats abiertos de Orca', async () => {
        this.sessions = await this.options.sessions()
      })
    )
  }

  private async through(
    gate: Gate,
    stampOf: () => Promise<string>,
    every: { min: number; max: number },
    read: () => Promise<boolean>
  ): Promise<void> {
    const age = Date.now() - gate.readAt
    if (gate.busy || age < every.min) return
    gate.busy = true
    try {
      const stamp = await stampOf()
      if (gate.stamp === stamp && age < every.max) return
      gate.readAt = Date.now()
      gate.stamp = stamp
      // Si falló, el sello queda vencido y se reintenta en la próxima vuelta.
      if (!(await read())) gate.stamp = null
      this.publish()
    } finally {
      gate.busy = false
    }
  }

  private async attempt(source: string, problem: string, read: () => Promise<void>): Promise<boolean> {
    try {
      await read()
      this.problems.delete(source)
      return true
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (!this.problems.has(source)) this.options.log(`${problem}: ${detail}`)
      this.problems.set(source, problem)
      return false
    }
  }

  private publish(): void {
    const pending = (data: unknown, source: string) => !data && !this.problems.has(source)
    const next = compose(
      {
        claude: this.claude ?? EMPTY,
        orca: this.orca?.data ?? EMPTY,
        workers: this.orca?.workers ?? new Set(),
        sessions: this.sessions?.sessions ?? [],
        atlas: this.sessions?.atlas ?? new Atlas()
      },
      {
        loading:
          pending(this.claude, 'claude') || pending(this.orca, 'orca') || pending(this.sessions, 'sessions'),
        problems: [...this.problems.values()]
      }
    )
    const text = JSON.stringify(next)
    if (text === this.published) return
    this.published = text
    this.snapshot = next
    this.version += 1
    for (const wake of [...this.waiting]) wake()
  }
}
