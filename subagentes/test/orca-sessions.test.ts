import { assert, test } from 'orca/testing'
import type { Json, RunOrca } from '../src/sources/orca-cli.ts'
import { OrcaSessions } from '../src/sources/orca-sessions.ts'

const chat = (id: string, extra: Json = {}): Json => ({
  orcaSessionId: id,
  kind: 'chat',
  agent: 'claude',
  state: 'working',
  worktreeId: 'r1::/web',
  repo: 'web',
  paneKey: `structured-agent-session-${id}:aaaabbbb-cccc-4ddd-8eee-ffff00001111`,
  title: 'Arreglar el **login**',
  updatedAt: 5,
  ...extra
})

function fakeOrca(agents: () => Json[], fail = false) {
  const calls: string[] = []
  const run: RunOrca = async (args) => {
    calls.push(args[0]!)
    if (args[0] === 'agent') return { agents: agents() }
    if (fail) throw new Error('sin proyectos')
    if (args[0] === 'repo') return { repos: [{ id: 'r1', path: '/web', displayName: 'Mi web' }] }
    return { worktrees: [{ id: 'r1::/web', repoId: 'r1', path: '/web', identity: { key: 'wt2:a' } }] }
  }
  return { run, calls }
}

test('lee cada chat abierto una sola vez, con su estado y proyecto', async () => {
  const { run } = fakeOrca(() => [
    chat('a'),
    chat('a'),
    chat('b', { state: 'blocked', agent: 'antigravity' }),
    chat('c', { state: 'done', kind: 'terminal' }),
    chat('', { orcaSessionId: null })
  ])
  const { sessions, atlas } = await new OrcaSessions(run).read()
  assert.deepEqual(
    sessions.map((item) => [item.id, item.agent, item.state, item.terminal, item.title]),
    [
      ['a', 'Claude', 'working', false, 'Arreglar el login'],
      ['b', 'Antigravity', 'waiting', false, 'Arreglar el login'],
      ['c', 'Claude', 'idle', true, 'Arreglar el login']
    ]
  )
  assert.equal(atlas.locate(sessions[0]!.place).project, 'Mi web')
})

test('relee los proyectos solo cada tanto o si aparece un workspace nuevo', async () => {
  let now = 1_000_000
  let agents = [chat('a')]
  const { run, calls } = fakeOrca(() => agents)
  const source = new OrcaSessions(run, () => now)
  const reads = async () => {
    calls.length = 0
    await source.read()
    return calls.filter((call) => call === 'repo').length
  }
  assert.equal(await reads(), 1)
  assert.equal(await reads(), 0)
  agents = [chat('a', { worktreeId: 'r1::/nuevo' })]
  now += 16_000
  assert.equal(await reads(), 1)
  assert.equal(await reads(), 0)
})

test('sin la lista de proyectos los chats se ven igual', async () => {
  const { sessions, atlas } = await new OrcaSessions(fakeOrca(() => [chat('a')], true).run).read()
  assert.equal(atlas.locate(sessions[0]!.place, sessions[0]!.repo).project, 'web')
})
