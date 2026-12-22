// Lo que el worker le cuenta al panel. Ningún archivo de core/ toca disco, procesos ni Orca.

/** `unknown`: dejó de dar señales sin avisar cómo terminó. */
export type AgentState = 'running' | 'waiting' | 'done' | 'failed' | 'stopped' | 'unknown'

/** `orca`: worker de `orca orchestration`. `claude`: subagente nativo de Claude Code. */
export type Source = 'orca' | 'claude'

/** Proveedor o familia del agente, usado para colorear orquestadores y subagentes. */
export type Provider = 'claude' | 'antigravity' | 'opencode' | 'codex' | 'cursor' | 'gemini' | 'copilot' | 'other'

/** `waiting`: el chat necesita a la persona. `idle`: terminó su turno. */
export type ChatState = 'working' | 'waiting' | 'idle'

export type Agent = {
  id: string
  source: Source
  orchestratorId: string
  title: string
  /** Para qué lo lanzó: un extracto del prompt. */
  purpose: string
  /** Quién lo ejecuta, por ejemplo `Antigravity` o `web-fetch`. */
  agent: string
  /** Proveedor normalizado del ejecutor (`claude`, `antigravity`, `opencode`, etc.). */
  provider: Provider
  model: string
  state: AgentState
  startedAt: number
  /** null mientras corre, o si no se sabe cuándo terminó. */
  endedAt: number | null
  /** Lo último que informó: avance si corre, resultado o error si terminó. */
  report: string
  /** 1 si lo lanzó el orquestador, 2 si lo lanzó otro subagente, etc. */
  depth: number
}

/** Un chat que lanzó subagentes, o que está abierto y podría lanzarlos. */
export type Orchestrator = {
  id: string
  title: string
  project: string
  /** Nombre del worktree si no trabaja en la carpeta principal del proyecto. */
  workspace: string
  /** Proveedor normalizado de quien lanzó el subagente. */
  provider: Provider
  /** Nombre legible del orquestador, por ejemplo `Claude` o `Antigravity`. */
  agent: string
  /** null si ya no está abierto en Orca. */
  chat: ChatState | null
}

/** Quién lanzó subagentes según una fuente, antes de cruzarlo con los chats abiertos. */
export type Launcher = {
  id: string
  source: Source
  title: string
  provider: Provider
  agent: string
  /** Workspace de Orca o carpeta donde trabaja: de ahí sale el proyecto. */
  place: string
  /** Sesión de Orca, si la fuente la conoce. */
  session: string
  /** Huella del chat de Orca (`chatPrint`), si la fuente la conoce. */
  print: string
}

export type SourceData = { agents: Agent[]; launchers: Launcher[] }

/** Un chat o terminal con un agente, abierto ahora en Orca. */
export type Session = {
  id: string
  print: string
  paneKey: string
  title: string
  provider: Provider
  agent: string
  state: ChatState
  place: string
  /** Proyecto que informa Orca, por si `place` no alcanza para saberlo. */
  repo: string
  terminal: boolean
  updatedAt: number
}

export type Snapshot = {
  agents: Agent[]
  orchestrators: Orchestrator[]
  /** Proyecto de cada workspace, para saber cuál es el que la persona tiene enfocado. */
  workspaces: Record<string, string>
  /** Todavía falta la primera lectura de alguna fuente. */
  loading: boolean
  /** Fuentes que no se pudieron leer, en palabras para la persona. */
  problems: string[]
}

export type WatchInput = { rev: string | null }
/** `snapshot` es null si no cambió nada desde `rev`. */
export type WatchOutput = { rev: string; snapshot: Snapshot | null }

export const isLive = (state: AgentState): boolean => state === 'running' || state === 'waiting'
