import type { Atlas } from './atlas.ts'
import type { Agent, Launcher, Orchestrator, Session, Snapshot, SourceData } from './model.ts'

/** Cuántos subagentes viajan al panel; los que siguen corriendo entran siempre. */
export const MAX_AGENTS = 150

export type Readings = {
  claude: SourceData
  orca: SourceData
  sessions: readonly Session[]
  /** Sesiones y paneles que son workers: están abiertos, pero no son orquestadores. */
  workers: ReadonlySet<string>
  atlas: Atlas
}

/** Cruza las fuentes: cada subagente queda bajo el chat que lo lanzó, y cada chat en su proyecto. */
export function compose(
  { claude, orca, sessions, workers, atlas }: Readings,
  status: Pick<Snapshot, 'loading' | 'problems'>
): Snapshot {
  // El título que Claude le pone a su conversación es mejor que el objetivo de una corrida.
  const launchers = [...claude.launchers, ...orca.launchers]
  const sessionOf = new Map<string, string>()
  for (const { print, session } of launchers) if (print && session) sessionOf.set(print, session)
  for (const { print, id } of sessions) if (print) sessionOf.set(print, id)

  const chatOf = new Map<string, string>()
  const members = new Map<string, Launcher[]>()
  for (const launcher of launchers) {
    const id = launcher.session || sessionOf.get(launcher.print) || launcher.id
    chatOf.set(launcher.id, id)
    members.set(id, [...(members.get(id) ?? []), launcher])
  }

  const agents = recent([...claude.agents, ...orca.agents]).map((agent) => ({
    ...agent,
    orchestratorId: chatOf.get(agent.orchestratorId) ?? agent.orchestratorId
  }))
  const used = new Set(agents.map((agent) => agent.orchestratorId))

  const open = [...sessions]
    .filter((session) => used.has(session.id) || !(workers.has(session.id) || workers.has(session.paneKey)))
    .sort(byActivity)
  const opened = new Set(open.map((session) => session.id))
  const closed = [...members.keys()].filter((id) => used.has(id) && !opened.has(id)).sort()

  return {
    agents,
    orchestrators: [
      ...open.map((session) => fromSession(session, members.get(session.id) ?? [], atlas)),
      ...closed.map((id) => fromLaunchers(id, members.get(id)!, atlas))
    ],
    workspaces: atlas.projects(),
    ...status
  }
}

function recent(agents: readonly Agent[]): Agent[] {
  return [...agents]
    .sort((a, b) => Number(a.endedAt !== null) - Number(b.endedAt !== null) || b.startedAt - a.startedAt)
    .slice(0, MAX_AGENTS)
    .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
}

/** Los inactivos, del más reciente al más viejo. Los que trabajan no se reordenan con cada mensaje. */
function byActivity(a: Session, b: Session): number {
  const idle = Number(a.state === 'idle') - Number(b.state === 'idle')
  if (idle) return idle
  return (a.state === 'idle' ? b.updatedAt - a.updatedAt : 0) || a.id.localeCompare(b.id)
}

const titled = (title: string, agent: string): string => title || (agent ? `Chat de ${agent}` : 'Orquestador')

function fromSession(session: Session, launchers: readonly Launcher[], atlas: Atlas): Orchestrator {
  const title = session.title || (launchers.find((item) => item.title)?.title ?? '')
  return {
    id: session.id,
    title: titled(title, session.agent),
    ...atlas.locate(session.place, session.repo),
    provider: session.provider,
    agent: session.agent,
    chat: session.state
  }
}

function fromLaunchers(id: string, launchers: readonly Launcher[], atlas: Atlas): Orchestrator {
  const known = launchers.find((item) => item.agent) ?? launchers[0]!
  const native = launchers.find((item) => item.source === 'claude')
  const { project, workspace } = atlas.locate((native ?? known).place)
  return {
    id,
    title: titled(launchers.find((item) => item.title)?.title ?? '', known.agent),
    project,
    // Un worker de Orca puede correr en otro worktree que el chat que lo lanzó.
    workspace: native ? workspace : '',
    provider: known.provider,
    agent: known.agent,
    chat: null
  }
}
