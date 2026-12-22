// Qué se muestra y con qué palabras. Sin DOM, para poder probarlo.
import {
  isLive,
  type Agent,
  type AgentState,
  type ChatState,
  type Orchestrator,
  type Provider,
  type Snapshot
} from '../src/core/model.ts'

export type Card = {
  orchestrator: Orchestrator
  /** Los que están corriendo, en el orden en que los lanzó. */
  agents: Agent[]
  /** Cuántos lanzó en total, terminados incluidos. */
  launched: number
  /** Muestra el lugar vacío donde va a aparecer el próximo subagente. */
  slot: boolean
}

export type Board = { here: Card[]; elsewhere: { project: string; cards: Card[] }[] }

/** Chats inactivos del proyecto actual que se muestran con su lugar; el resto va en una línea. */
const IDLE_WITH_SLOT = 3

/** Los nombres son lo que la persona ve: dos carpetas con el mismo nombre son el mismo proyecto. */
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
const byName = (a: { project: string }, b: { project: string }): number => a.project.localeCompare(b.project)

/** Workspace que la persona tiene enfocado, como lo informa Orca. */
export type Focus = { workspaceId?: string; displayName: string }

/** Proyecto del workspace enfocado; si no se sabe, el del último chat con actividad. */
export function currentProject(snapshot: Snapshot, focus: Focus | null): string {
  if (focus) {
    // Orca nombra `identity:<clave>` a un worktree de Git y `<repo>::<carpeta>` al resto.
    const id = (focus.workspaceId ?? '').replace(/^identity:/, '')
    const project =
      snapshot.workspaces[id] ??
      snapshot.workspaces[id.split('::')[0]!] ??
      // A veces no manda el id: en un proyecto sin Git, el workspace se llama como él.
      Object.values(snapshot.workspaces).find((name) => same(name, focus.displayName))
    if (project) return project
  }
  return snapshot.orchestrators.find((item) => item.chat)?.project ?? snapshot.orchestrators[0]?.project ?? ''
}

export function board(snapshot: Snapshot, project: string): Board {
  const cards = snapshot.orchestrators.flatMap((orchestrator): Card[] => {
    const own = snapshot.agents.filter((agent) => agent.orchestratorId === orchestrator.id)
    const agents = own.filter((agent) => isLive(agent.state)).sort((a, b) => a.startedAt - b.startedAt)
    // Un chat cerrado solo importa acá si todavía tiene algo corriendo.
    return orchestrator.chat || agents.length ? [{ orchestrator, agents, launched: own.length, slot: false }] : []
  })
  const here = cards.filter((card) => same(card.orchestrator.project, project))
  let idle = 0
  for (const card of here) {
    if (card.agents.length === 0) card.slot = card.orchestrator.chat !== 'idle' || (idle += 1) <= IDLE_WITH_SLOT
  }
  const others = new Map<string, { project: string; cards: Card[] }>()
  for (const card of cards) {
    if (here.includes(card)) continue
    const name = card.orchestrator.project
    const group = others.get(name.toLowerCase()) ?? { project: name, cards: [] }
    group.cards.push(card)
    others.set(name.toLowerCase(), group)
  }
  return { here, elsewhere: [...others.values()].sort(byName) }
}

export type Talk = { orchestrator: Orchestrator; agents: Agent[] }
export type ProjectHistory = { project: string; total: number; last: number; talks: Talk[] }

/** Lo terminado, por proyecto y conversación; el proyecto actual va primero. */
export function history(
  snapshot: Snapshot,
  project: string,
  filter: { provider: Provider | null; onlyCurrent: boolean }
): ProjectHistory[] {
  const orchestrators = new Map(snapshot.orchestrators.map((item) => [item.id, item]))
  const projects = new Map<string, ProjectHistory>()
  for (const agent of past(snapshot)) {
    const orchestrator = orchestrators.get(agent.orchestratorId)
    if (!orchestrator || !matchesProvider(agent, orchestrator, filter.provider)) continue
    const name = orchestrator.project
    if (filter.onlyCurrent && !same(name, project)) continue
    const group = projects.get(name.toLowerCase()) ?? { project: name, total: 0, last: agent.startedAt, talks: [] }
    let talk = group.talks.find((item) => item.orchestrator === orchestrator)
    if (!talk) group.talks.push((talk = { orchestrator, agents: [] }))
    talk.agents.push(agent)
    group.total += 1
    projects.set(name.toLowerCase(), group)
  }
  return [...projects.values()].sort(
    (a, b) => Number(same(b.project, project)) - Number(same(a.project, project)) || b.last - a.last
  )
}

/** Subagentes que ya no corren, del más reciente al más viejo. */
export const past = (snapshot: Snapshot): Agent[] =>
  snapshot.agents.filter((agent) => !isLive(agent.state)).sort((a, b) => b.startedAt - a.startedAt)

/** Las primeras `limit` filas, sin dejar conversaciones vacías. */
export function firstRows(talks: readonly Talk[], limit: number): Talk[] {
  let left = limit
  return talks.flatMap((talk) => {
    const agents = talk.agents.slice(0, Math.max(0, left))
    left -= agents.length
    return agents.length ? [{ ...talk, agents }] : []
  })
}

/** Proveedores distintos presentes en el historial, ordenados por frecuencia. */
export function historyProviders(
  history: readonly Agent[],
  orchestrators: ReadonlyMap<string, Orchestrator>
): Provider[] {
  const counts = new Map<Provider, number>()
  const bump = (provider: Provider | undefined) => {
    if (!provider || provider === 'other') return
    counts.set(provider, (counts.get(provider) ?? 0) + 1)
  }
  for (const agent of history) {
    bump(agent.provider)
    const orch = orchestrators.get(agent.orchestratorId)?.provider
    if (orch && orch !== agent.provider) bump(orch)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([provider]) => provider)
}

export function matchesProvider(
  agent: Agent,
  orchestrator: Orchestrator | undefined,
  filter: Provider | null
): boolean {
  if (!filter) return true
  return agent.provider === filter || orchestrator?.provider === filter
}

/** Rol interno de un subagente nativo de Claude (ej. `web-fetch`, `Explore`) si aporta dato extra. */
export function subagentRole(agent: Agent): string {
  if (agent.source !== 'claude') return ''
  const raw = agent.agent.trim()
  return raw && raw.toLowerCase() !== 'claude' ? raw : ''
}

export const CHAT_LABEL: Record<ChatState, string> = {
  working: 'Trabajando',
  waiting: 'Te espera',
  idle: 'Inactivo'
}

export const STATE_LABEL: Record<AgentState, string> = {
  running: 'Trabajando',
  waiting: 'Te está esperando',
  done: 'Terminó',
  failed: 'Falló',
  stopped: 'Detenido',
  unknown: 'Sin señal'
}

const two = (value: number): string => String(value).padStart(2, '0')

/** Reloj de lo que está corriendo: `0:42`, `12:05`, `1:02:33`. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  return hours > 0 ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`
}

/** Duración estimada de lo que ya terminó: `42 s`, `7 min`, `1 h 12 min`. */
export function duration(agent: Agent): string {
  if (agent.endedAt === null || agent.startedAt <= 0) return ''
  const seconds = Math.max(1, Math.round((agent.endedAt - agent.startedAt) / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes / 60} h`
}

export function ago(at: number, now: number): string {
  if (at <= 0) return ''
  const minutes = Math.floor((now - at) / 60_000)
  if (minutes < 1) return 'recién'
  if (minutes < 60) return `hace ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `hace ${hours} h`
  const days = Math.floor(hours / 24)
  return days === 1 ? 'hace 1 día' : `hace ${days} días`
}

export const joined = (...parts: string[]): string => parts.filter(Boolean).join(' · ')
