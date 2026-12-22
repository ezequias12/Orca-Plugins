// Chats y terminales con un agente, abiertos ahora en Orca, y los proyectos a los que pertenecen.
// Solo usa consultas: agent list, repo list y worktree list.
import { Atlas } from '../core/atlas.ts'
import type { ChatState, Session } from '../core/model.ts'
import { agentName, chatPrint, clip, plain, providerOf } from '../core/text.ts'
import type { Json, RunOrca } from './orca-cli.ts'

/** Los proyectos cambian poco: se releen cada tanto, o si aparece un workspace desconocido. */
const PROJECTS_EVERY = 5 * 60_000
const UNKNOWN_EVERY = 15_000

export function chatState(state: unknown): ChatState {
  if (state === 'working') return 'working'
  return state === 'waiting' || state === 'blocked' ? 'waiting' : 'idle'
}

export function toSession(item: Json): Session {
  const paneKey = String(item.paneKey ?? '')
  return {
    id: String(item.orcaSessionId),
    print: chatPrint(paneKey.split(':').at(-1) ?? ''),
    paneKey,
    title: clip(plain(String(item.title ?? '')), 160),
    provider: providerOf(item.agent),
    agent: agentName(item.agent),
    state: chatState(item.state),
    place: String(item.worktreeId ?? ''),
    repo: String(item.repo ?? ''),
    terminal: item.kind !== 'chat',
    updatedAt: Number(item.updatedAt ?? 0)
  }
}

export class OrcaSessions {
  private readonly run: RunOrca
  private readonly now: () => number
  private atlas = new Atlas()
  private mappedAt = 0

  constructor(run: RunOrca, now: () => number = Date.now) {
    this.run = run
    this.now = now
  }

  async read(): Promise<{ sessions: Session[]; atlas: Atlas }> {
    const { agents = [] } = await this.run(['agent', 'list'])
    // Una terminal que todavía no se presentó no tiene id: aparece en la próxima lectura.
    const sessions = (agents as Json[]).filter((item) => item.orcaSessionId).map(toSession)
    // El mismo chat abierto en dos paneles es un solo orquestador.
    const unique = [...new Map(sessions.map((session) => [session.id, session])).values()]
    await this.map(unique)
    return { sessions: unique, atlas: this.atlas }
  }

  private async map(sessions: readonly Session[]): Promise<void> {
    const age = this.now() - this.mappedAt
    const unknown = sessions.some((session) => session.place && !this.atlas.knows(session.place))
    if (this.mappedAt && age < (unknown ? UNKNOWN_EVERY : PROJECTS_EVERY)) return
    this.mappedAt = this.now()
    try {
      const [{ repos = [] }, { worktrees = [] }] = await Promise.all([
        this.run(['repo', 'list']),
        this.run(['worktree', 'list'])
      ])
      this.atlas = new Atlas(
        (repos as Json[]).map((repo) => ({ id: String(repo.id), path: String(repo.path), name: String(repo.displayName) })),
        (worktrees as Json[]).map((space) => ({
          id: String(space.id),
          key: String(space.identity?.key ?? ''),
          repoId: String(space.repoId),
          path: String(space.path)
        }))
      )
    } catch {
      // Sin los proyectos alcanza con el nombre de la carpeta; se reintenta más adelante.
    }
  }
}
