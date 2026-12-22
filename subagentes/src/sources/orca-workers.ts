// Workers de `orca orchestration`, leídos con el CLI oficial de Orca. Solo usa subcomandos de
// consulta: worker-list, worker-show, run-list, task-list, dispatch-show y agent list/read.
import { isLive, type Agent, type AgentState, type Launcher, type Session, type SourceData } from '../core/model.ts'
import { agentName, chatPrint, clip, modelName, plain, providerOf, purposeOf, timeOf } from '../core/text.ts'
import type { Json, RunOrca } from './orca-cli.ts'

/** Detalles (`worker-show`) por lectura: cada uno es un proceso, así que el historial entra de a tandas. */
const DETAILS_PER_READ = 6
const PARALLEL = 3

/** `pane`: dónde corrió, para no confundir al worker con un orquestador si quedó abierto. */
type Settled = { signature: string; agent: Agent; pane?: string }
export type SettledCache = Record<string, Settled>
/** Sin `session` es de una versión anterior y se vuelve a resolver. */
export type RunCreator = { agent: string; title: string; session?: string; print?: string }
export type OrcaCache = { settled: SettledCache; creators: Record<string, RunCreator> }

export function stateOf(worker: Json, waiting = false): AgentState {
  switch (worker.workerState) {
    case 'succeeded':
      return 'done'
    case 'failed':
      return 'failed'
    case 'stopped':
    case 'abandoned':
      return 'stopped'
    case 'start_unknown':
    case 'stop_unknown':
      return 'unknown'
  }
  if (worker.dispatchStatus === 'completed') return 'done'
  if (worker.dispatchStatus === 'failed' || worker.dispatchStatus === 'circuit_broken') return 'failed'
  if (worker.projection?.liveness?.verdict === 'exited') return 'unknown'
  return waiting ? 'waiting' : 'running'
}

function reportOf(task: Json | undefined, detail: Json | undefined, state: AgentState): string {
  if (isLive(state)) return clip(plain(String(detail?.dispatch?.progressNote ?? '')), 300)
  if (state === 'failed' || state === 'stopped') {
    const reason = detail?.dispatch?.lastFailure ?? detail?.worker?.lastError
    if (reason) return clip(plain(typeof reason === 'string' ? reason : JSON.stringify(reason)), 500)
  }
  if (typeof task?.result !== 'string') return ''
  try {
    const result = JSON.parse(task.result) as Json
    return clip(plain([result.subject, result.body].filter(Boolean).join('. ')), 500)
  } catch {
    return clip(plain(task.result), 500)
  }
}

export function toAgent(worker: Json, task: Json | undefined, detail: Json | undefined): Agent {
  const state = stateOf(worker, Boolean(detail?.observation?.agentWait))
  const { dispatch, worker: started } = detail ?? {}
  const launch = started?.startOptions?.launch?.effective ?? started?.startOptions?.launch?.requested
  const rawAgent = launch?.agent ?? started?.startOptions?.agent
  const title = plain(String(task?.display_name || task?.task_title || '')) || 'Subagente'
  return {
    id: String(worker.dispatchId),
    source: 'orca',
    orchestratorId: String(worker.runId),
    title: clip(title, 160),
    purpose: purposeOf(String(task?.spec ?? ''), title),
    // Vacío hasta que llega el detalle: mejor nada que un nombre genérico que después cambia.
    agent: detail ? agentName(rawAgent) : '',
    provider: detail ? providerOf(rawAgent, launch?.model, 'orca') : 'other',
    model: modelName(launch?.model, launch?.effort),
    state,
    startedAt: timeOf(dispatch?.dispatchedAt) ?? timeOf(dispatch?.createdAt) ?? timeOf(task?.created_at) ?? 0,
    endedAt: isLive(state) ? null : (timeOf(dispatch?.completedAt) ?? timeOf(task?.completed_at)),
    report: reportOf(task, detail, state),
    depth: Number(dispatch?.depth ?? 1)
  }
}

export class OrcaWorkers {
  private readonly run: RunOrca
  private readonly runAgent: RunOrca | undefined
  /** Terminados con todos sus datos: no se vuelven a consultar. */
  private readonly settled: Map<string, Settled>
  /** Qué agente lanzó cada corrida, para colorear el orquestador sin reconsultar. */
  private readonly creators: Map<string, RunCreator>
  private readonly runs = new Map<string, Json>()
  private readonly tasks = new Map<string, Json>()
  private readonly panes = new Map<string, string>()

  constructor(run: RunOrca, cache: OrcaCache | SettledCache = {}, runAgent?: RunOrca) {
    this.run = run
    this.runAgent = runAgent
    const isStructured = 'settled' in cache && typeof cache.settled === 'object' && !Array.isArray(cache.settled)
    const settled = isStructured ? (cache as OrcaCache).settled : (cache as SettledCache)
    const creators = isStructured ? (cache as OrcaCache).creators : {}
    this.settled = new Map(Object.entries(settled ?? {}))
    this.creators = new Map(Object.entries(creators ?? {}))
  }

  get cache(): OrcaCache {
    return {
      settled: Object.fromEntries(this.settled),
      creators: Object.fromEntries(this.creators)
    }
  }

  /** Guarda el título de los chats abiertos: al cerrarse, Orca ya no lo informa. */
  remember(sessions: readonly Session[]): void {
    const open = new Map(sessions.map((session) => [session.id, session]))
    for (const [runId, creator] of this.creators) {
      const session = open.get(creator.session ?? '')
      if (session) this.creators.set(runId, { ...creator, title: session.title || creator.title, print: session.print })
    }
  }

  /**
   * `more`: quedaron detalles por traer; conviene volver a leer enseguida. `workers`: sesiones y
   * paneles donde corre un worker.
   */
  async read(): Promise<{ data: SourceData; workers: Set<string>; more: boolean }> {
    const workers: Json[] = (await this.run(['worker-list', '--limit', '100'])).workers ?? []
    const signature = (worker: Json) =>
      [worker.workerState, worker.dispatchStatus, worker.projection?.liveness?.verdict].join('|')
    const fresh = workers.filter((worker) => this.settled.get(worker.dispatchId)?.signature !== signature(worker))

    if (workers.some((worker) => !this.runs.has(worker.runId))) {
      const { runs = [] } = await this.run(['run-list', '--limit', '100'])
      for (const run of runs) this.runs.set(run.id, run)
    }
    // Una tarea terminada recién trae su resultado, así que se relee la corrida de lo que cambió.
    for (const runId of new Set(fresh.filter((w) => this.needsTask(w)).map((w) => String(w.runId)))) {
      const { tasks = [] } = await this.run(['task-list', '--run', runId])
      for (const task of tasks) this.tasks.set(task.id, task)
    }

    const moreCreators = await this.resolveCreators(workers)

    const urgent = [...fresh].sort((a, b) => Number(isLive(stateOf(b))) - Number(isLive(stateOf(a))))
    const batch = urgent.slice(0, DETAILS_PER_READ)
    const details = new Map<string, Json>()
    for (let i = 0; i < batch.length; i += PARALLEL) {
      await Promise.all(
        batch.slice(i, i + PARALLEL).map(async (worker) => {
          details.set(worker.dispatchId, await this.run(['worker-show', '--dispatch', worker.dispatchId]))
        })
      )
    }

    const agents = workers.map((worker) => {
      const known = this.settled.get(worker.dispatchId)
      if (known?.signature === signature(worker)) return known.agent
      const detail = details.get(worker.dispatchId)
      const agent = toAgent(worker, this.tasks.get(worker.taskId), detail)
      const pane = String(detail?.dispatch?.assigneePaneKey ?? '')
      if (pane) this.panes.set(agent.id, pane)
      if (detail && !isLive(agent.state)) {
        this.settled.set(agent.id, { signature: signature(worker), agent, pane })
      }
      return agent
    })
    const listed = new Set(agents.map((agent) => agent.id))
    for (const id of this.settled.keys()) if (!listed.has(id)) this.settled.delete(id)
    for (const id of this.panes.keys()) if (!listed.has(id)) this.panes.delete(id)
    const activeRuns = new Set(workers.map((worker) => String(worker.runId)))
    for (const runId of this.creators.keys()) if (!activeRuns.has(runId)) this.creators.delete(runId)

    return {
      data: { agents, launchers: this.launchers(workers, agents) },
      workers: this.places(workers),
      more: fresh.length > batch.length || moreCreators
    }
  }

  private async resolveCreators(workers: Json[]): Promise<boolean> {
    if (!this.runAgent) return false
    const pending = new Map<string, string>()
    for (const worker of workers) {
      const runId = String(worker.runId)
      if (this.creators.get(runId)?.session === undefined && !pending.has(runId) && worker.taskId) {
        pending.set(runId, String(worker.taskId))
      }
    }
    if (pending.size === 0) return false

    const entries = [...pending.entries()]
    const batch = entries.slice(0, DETAILS_PER_READ)
    const listed = await this.runAgent(['list'])
      .then((res) => (Array.isArray(res?.agents) ? (res.agents as Json[]) : []))
      .catch(() => [])
    const sessions = new Map(listed.map((item) => [String(item.orcaSessionId ?? ''), item]))

    for (let i = 0; i < batch.length; i += PARALLEL) {
      await Promise.all(
        batch.slice(i, i + PARALLEL).map(async ([runId, taskId]) => {
          const info = await this.run(['dispatch-show', '--task', taskId]).catch(() => null)
          const sid = String(info?.dispatch?.creator_orca_session_id ?? '')
          if (!sid) {
            this.creators.set(runId, { agent: '', title: '', session: '' })
            return
          }
          const open = sessions.get(sid)
          if (open?.agent) {
            this.creators.set(runId, {
              agent: String(open.agent),
              title: clip(plain(String(open.title ?? '')), 160),
              session: sid,
              print: chatPrint(String(open.paneKey ?? '').split(':').at(-1) ?? '')
            })
            return
          }
          const archived = await this.runAgent!(['read', sid, '--limit', '1']).catch(() => null)
          this.creators.set(runId, {
            agent: String(archived?.agent ?? ''),
            title: this.creators.get(runId)?.title ?? '',
            session: sid
          })
        })
      )
    }
    return entries.length > batch.length
  }

  private needsTask(worker: Json): boolean {
    const task = this.tasks.get(worker.taskId)
    return !task || (!isLive(stateOf(worker)) && !task.completed_at)
  }

  /** Un chat estructurado se reconoce por su sesión; una terminal, por su panel. */
  private places(workers: Json[]): Set<string> {
    const places = new Set<string>()
    for (const worker of workers) {
      const session = /^structured:(.+)$/.exec(String(worker.resource?.endpointIncarnation ?? ''))?.[1]
      const pane = this.panes.get(worker.dispatchId) ?? this.settled.get(worker.dispatchId)?.pane
      for (const place of [session, pane]) if (place) places.add(place)
    }
    return places
  }

  private launchers(workers: Json[], agents: Agent[]): Launcher[] {
    const found = new Map<string, Launcher>()
    // Si nadie le puso objetivo a la corrida, Orca le copia el título de su primera tarea:
    // repetirlo confunde al orquestador con uno de sus subagentes.
    const copied = new Set(agents.map((agent) => `${agent.orchestratorId}|${agent.title}`))
    for (const worker of workers) {
      const runId = String(worker.runId)
      if (found.has(runId)) continue
      const creator = this.creators.get(runId)
      const objective = clip(plain(String(this.runs.get(runId)?.objective ?? '')), 160)
      const own = (title: string) => (copied.has(`${runId}|${title}`) ? '' : title)
      found.set(runId, {
        id: runId,
        source: 'orca',
        title: own(creator?.title ?? '') || own(objective),
        provider: providerOf(creator?.agent, null, 'orca'),
        agent: creator?.agent ? agentName(creator.agent) : '',
        place: String(worker.projection?.workspace?.id ?? worker.resource?.worktreeId ?? ''),
        session: creator?.session ?? '',
        print: creator?.print ?? ''
      })
    }
    return [...found.values()]
  }
}
