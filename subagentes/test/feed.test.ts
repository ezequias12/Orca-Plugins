import { afterEach, assert, test } from 'orca/testing'
import { Atlas } from '../src/core/atlas.ts'
import type { Agent, Session, SourceData } from '../src/core/model.ts'
import { Feed, type FeedOptions } from '../src/feed.ts'

const agent = (id: string, state: Agent['state'] = 'running'): Agent => ({
  id,
  source: 'claude',
  orchestratorId: 'o',
  title: id,
  purpose: '',
  agent: 'x',
  provider: 'claude',
  model: '',
  state,
  startedAt: 1,
  endedAt: null,
  report: '',
  depth: 1
})
const data = (...agents: Agent[]): SourceData => ({
  agents,
  launchers: [
    { id: 'o', source: 'claude', title: 'O', place: '/p', provider: 'claude', agent: 'Claude', session: '', print: '' }
  ]
})
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let feed: Feed
const make = (options: Partial<FeedOptions>) =>
  (feed = new Feed({
    claude: async () => data(),
    orca: async () => ({ data: data(), workers: new Set<string>(), more: false }),
    orcaStamp: async () => 'igual',
    sessions: async () => ({ sessions: [], atlas: new Atlas() }),
    sessionsStamp: async () => 'igual',
    sessionsMs: 0,
    log: () => undefined,
    tickMs: 5,
    holdMs: 60,
    ...options
  }))
afterEach(() => feed.stop())

/** Sigue el feed como el panel, hasta que se cumpla la condición. */
async function until(check: (ids: string[], loading: boolean) => boolean) {
  let rev: string | null = null
  for (let i = 0; i < 50; i += 1) {
    const answer = await feed.watch(rev)
    rev = answer.rev
    const { snapshot } = answer
    if (snapshot && check(snapshot.agents.map((item) => item.id), snapshot.loading)) return { rev, snapshot }
  }
  throw new Error('nunca llegó')
}

test('contesta apenas aparece un subagente', async () => {
  let current = data()
  make({ claude: async () => current, holdMs: 5000 })
  const { rev } = await until((_, loading) => !loading)
  const pending = feed.watch(rev)
  current = data(agent('nuevo'))
  const answer = await pending
  assert.deepEqual(answer.snapshot?.agents.map((item) => item.id), ['nuevo'])
})

test('sin novedades contesta vacío y sin panel deja de leer', async () => {
  let reads = 0
  make({ claude: async () => ((reads += 1), data(agent('a'))) })
  const { rev } = await until((_, loading) => !loading)
  assert.deepEqual(await feed.watch(rev), { rev, snapshot: null })
  await wait(20)
  const before = reads
  await wait(40)
  assert.equal(reads, before)
})

test('relee Orca solo cuando cambia el sello, o si quedaron detalles', async () => {
  let reads = 0
  let stamp = 'a'
  make({ orca: async () => ((reads += 1), { data: data(), workers: new Set<string>(), more: reads === 1 }), orcaStamp: async () => stamp })
  const { rev } = await until((_, loading) => !loading)
  await feed.watch(rev)
  assert.equal(reads, 2)
  stamp = 'b'
  await feed.watch(rev)
  assert.equal(reads, 3)
})

test('si una fuente falla, la otra se sigue viendo y se avisa', async () => {
  const logs: string[] = []
  make({
    claude: async () => data(agent('a')),
    orca: () => Promise.reject(new Error('sin CLI')),
    log: (message) => logs.push(message)
  })
  const { snapshot } = await until((ids, loading) => ids.length === 1 && !loading)
  assert.deepEqual(snapshot.problems, ['No pude leer los workers de Orca'])
  assert.deepEqual(logs, ['No pude leer los workers de Orca: sin CLI'])
})

test('un pedido cancelado se suelta en el momento', async () => {
  make({ holdMs: 5000 })
  const { rev } = await until((_, loading) => !loading)
  const abort = new AbortController()
  const pending = feed.watch(rev, abort.signal)
  abort.abort()
  assert.equal((await pending).snapshot, null)
})

test('un chat abierto aparece sin haber lanzado nada, y se relee cuando cambia su sello', async () => {
  const session = (state: Session['state']): Session => ({
    id: 's',
    print: '',
    paneKey: 'p',
    title: 'Chat',
    provider: 'claude',
    agent: 'Claude',
    state,
    place: '/web',
    repo: 'web',
    terminal: false,
    updatedAt: 1
  })
  let stamp = 'a'
  let state: Session['state'] = 'working'
  make({
    sessions: async () => ({ sessions: [session(state)], atlas: new Atlas() }),
    sessionsStamp: async () => stamp
  })
  const { rev, snapshot } = await until((_, loading) => !loading)
  assert.deepEqual(snapshot.orchestrators.map((item) => [item.title, item.project, item.chat]), [['Chat', 'web', 'working']])
  state = 'idle'
  assert.equal((await feed.watch(rev)).snapshot, null)
  stamp = 'b'
  assert.equal((await feed.watch(rev)).snapshot?.orchestrators[0]?.chat, 'idle')
})
