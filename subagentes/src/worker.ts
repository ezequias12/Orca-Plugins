// Entrada del worker. Orca lo arranca con el primer pedido del panel.
import type { OrcaWorkerApi } from 'orca/worker'
import type { WatchInput } from './core/model.ts'
import { Feed } from './feed.ts'
import { ClaudeSubagents, claudeRoots } from './sources/claude-subagents.ts'
import { databaseStamp, orcaRunner, orchestrationRunner } from './sources/orca-cli.ts'
import { OrcaSessions } from './sources/orca-sessions.ts'
import { OrcaWorkers, type OrcaCache } from './sources/orca-workers.ts'

/** Sube si cambia la forma de lo guardado: lo viejo se ignora y se vuelve a leer de Orca. */
const CACHE_KEY = 'orca-settled-v2'

let feed: Feed | undefined

export default function activate(orca: OrcaWorkerApi): void {
  const run = orcaRunner()
  const claude = claudeRoots().then((roots) => new ClaudeSubagents(roots))
  const sessions = new OrcaSessions(run)
  const workers = loadCache(orca).then(
    (cache) => new OrcaWorkers(orchestrationRunner(run), cache, (args) => run(['agent', ...args]))
  )
  let saved = ''

  feed = new Feed({
    claude: async () => (await claude).read(),
    orca: async () => {
      const source = await workers
      const answer = await source.read()
      const { cache } = source
      const stamp = JSON.stringify([Object.keys(cache.settled), cache.creators])
      if (stamp !== saved) {
        saved = stamp
        void orca.storage.set(CACHE_KEY, cache).catch((error) => orca.log(`No pude guardar el historial: ${error}`))
      }
      return answer
    },
    orcaStamp: () => databaseStamp('orchestration.db'),
    sessions: async () => {
      const answer = await sessions.read()
      ;(await workers).remember(answer.sessions)
      return answer
    },
    sessionsStamp: () => databaseStamp('agent-session-domain.db'),
    log: (message) => orca.log(message)
  })

  orca.panels.handle('watch', (input, { signal }) =>
    feed!.watch((input as WatchInput | undefined)?.rev ?? null, signal)
  )
}

export function deactivate(): void {
  feed?.stop()
}

async function loadCache(orca: OrcaWorkerApi): Promise<OrcaCache> {
  const saved = await orca.storage.get(CACHE_KEY).catch(() => null)
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    const raw = saved as Record<string, unknown>
    const settled = raw.settled && typeof raw.settled === 'object' && !Array.isArray(raw.settled) ? raw.settled : {}
    const creators = raw.creators && typeof raw.creators === 'object' && !Array.isArray(raw.creators) ? raw.creators : {}
    return { settled, creators } as OrcaCache
  }
  return { settled: {}, creators: {} }
}
