import { assert, test } from 'orca/testing'
import {
  ago,
  board,
  clock,
  currentProject,
  duration,
  firstRows,
  history,
  historyProviders,
  matchesProvider,
  subagentRole
} from '../panel/view.ts'
import type { Agent, Orchestrator, Provider, Snapshot } from '../src/core/model.ts'

const agent = (
  id: string,
  state: Agent['state'],
  startedAt: number,
  orchestratorId = 'o1',
  provider: Provider = 'antigravity',
  extra: Partial<Agent> = {}
): Agent => ({
  id,
  source: 'orca',
  orchestratorId,
  title: id,
  purpose: '',
  agent: '',
  provider,
  model: '',
  state,
  startedAt,
  endedAt: null,
  report: '',
  depth: 1,
  ...extra
})

const orch = (id: string, provider: Provider = 'claude', extra: Partial<Orchestrator> = {}): Orchestrator => ({
  id,
  title: id,
  project: 'web',
  workspace: '',
  provider,
  agent: '',
  chat: null,
  ...extra
})

const snapshot = (orchestrators: Orchestrator[], agents: Agent[] = [], extra: Partial<Snapshot> = {}): Snapshot => ({
  loading: false,
  problems: [],
  workspaces: {},
  orchestrators,
  agents,
  ...extra
})

test('cada chat abierto tiene su lugar, y el subagente que llega lo ocupa', () => {
  const chats = [orch('o1', 'claude', { chat: 'working' }), orch('o2', 'claude', { chat: 'idle' }), orch('cerrado')]
  const cards = (agents: Agent[]) =>
    board(snapshot(chats, agents), 'web').here.map((card) => [card.orchestrator.id, card.slot, card.agents.length, card.launched])
  assert.deepEqual(cards([agent('viejo', 'done', 1)]), [
    ['o1', true, 0, 1],
    ['o2', true, 0, 0]
  ])
  assert.deepEqual(cards([agent('b', 'running', 20), agent('a', 'waiting', 10), agent('c', 'running', 5, 'cerrado')]), [
    ['o1', false, 2, 2],
    ['o2', true, 0, 0],
    ['cerrado', false, 1, 1]
  ])
})

test('con muchos chats inactivos solo los más recientes muestran el lugar', () => {
  const chats = ['a', 'b', 'c', 'd'].map((id) => orch(id, 'claude', { chat: 'idle' }))
  assert.deepEqual(board(snapshot(chats), 'web').here.map((card) => card.slot), [true, true, true, false])
})

test('los otros proyectos van aparte, ordenados por nombre', () => {
  const chats = [
    orch('o1', 'claude', { chat: 'working' }),
    orch('o2', 'claude', { chat: 'idle', project: 'tienda' }),
    orch('o3', 'claude', { chat: 'working', project: 'api' }),
    orch('o4', 'claude', { chat: 'working', project: 'Tienda' })
  ]
  const { here, elsewhere } = board(snapshot(chats), 'WEB')
  assert.deepEqual(here.map((card) => card.orchestrator.id), ['o1'])
  assert.deepEqual(
    elsewhere.map((group) => [group.project, group.cards.map((card) => [card.orchestrator.id, card.slot])]),
    [
      ['api', [['o3', false]]],
      ['tienda', [['o2', false], ['o4', false]]]
    ]
  )
})

test('el proyecto actual es el enfocado; si no se sabe, el del último chat', () => {
  const chats = [orch('o1', 'claude', { chat: 'working' }), orch('o2', 'claude', { project: 'api' })]
  const data = snapshot(chats, [], { workspaces: { 'wt2:x': 'api', r1: 'tienda' } })
  const focused = (workspaceId: string | undefined, displayName = 'main') =>
    currentProject(data, { displayName, ...(workspaceId ? { workspaceId } : {}) })
  assert.equal(focused('identity:wt2:x'), 'api')
  assert.equal(focused('r1::/un/worktree/nuevo'), 'tienda')
  assert.equal(focused(undefined, 'Tienda'), 'tienda')
  assert.equal(focused('desconocido'), 'web')
  assert.equal(currentProject(data, null), 'web')
  assert.equal(currentProject(snapshot([]), null), '')
})

test('el historial va por proyecto y conversación, con el actual primero', () => {
  const chats = [orch('o1'), orch('o2', 'antigravity'), orch('o3', 'claude', { project: 'api' })]
  const agents = [
    agent('a', 'done', 10),
    agent('b', 'failed', 30, 'o2'),
    agent('c', 'done', 20),
    agent('d', 'done', 99, 'o3', 'opencode'),
    agent('vivo', 'running', 100)
  ]
  const shape = (filter: { provider: Provider | null; onlyCurrent: boolean }) =>
    history(snapshot(chats, agents), 'web', filter).map((group) => [
      group.project,
      group.total,
      group.last,
      group.talks.map((talk) => [talk.orchestrator.id, talk.agents.map((item) => item.id)])
    ])
  assert.deepEqual(shape({ provider: null, onlyCurrent: false }), [
    ['web', 3, 30, [['o2', ['b']], ['o1', ['c', 'a']]]],
    ['api', 1, 99, [['o3', ['d']]]]
  ])
  assert.deepEqual(shape({ provider: null, onlyCurrent: true }).map(([project]) => project), ['web'])
  assert.deepEqual(shape({ provider: 'opencode', onlyCurrent: false }), [['api', 1, 99, [['o3', ['d']]]]])
})

test('ver más corta por filas, no por conversación', () => {
  const talks = [
    { orchestrator: orch('o1'), agents: [agent('a', 'done', 3), agent('b', 'done', 2)] },
    { orchestrator: orch('o2'), agents: [agent('c', 'done', 1)] }
  ]
  const rows = (limit: number) => firstRows(talks, limit).map((talk) => talk.agents.length)
  assert.deepEqual([rows(0), rows(1), rows(2), rows(9)], [[], [1], [2], [2, 1]])
})

test('tiempos', () => {
  assert.equal(clock(42_900), '0:42')
  assert.equal(clock(3_753_000), '1:02:33')
  assert.equal(clock(-5), '0:00')
  const lasting = (seconds: number) => duration({ ...agent('a', 'done', 1000), endedAt: 1000 + seconds * 1000 })
  assert.equal(lasting(24), '24 s')
  assert.equal(lasting(420), '7 min')
  assert.equal(lasting(3600), '1 h')
  assert.equal(lasting(4320), '1 h 12 min')
  assert.equal(duration(agent('a', 'unknown', 1000)), '')
  const now = 100 * 86_400_000
  assert.equal(ago(now - 5_000, now), 'recién')
  assert.equal(ago(now - 180_000, now), 'hace 3 min')
  assert.equal(ago(now - 7_200_000, now), 'hace 2 h')
  assert.equal(ago(now - 86_400_000, now), 'hace 1 día')
  assert.equal(ago(now - 3 * 86_400_000, now), 'hace 3 días')
})

test('lista y filtra proveedores del historial incluyendo orquestador y subagente', () => {
  const orchestrators = new Map<string, Orchestrator>([
    ['o-claude', orch('o-claude', 'claude')],
    ['o-agy', orch('o-agy', 'antigravity')]
  ])
  const finished = [
    agent('a', 'done', 10, 'o-claude', 'antigravity'),
    agent('b', 'done', 20, 'o-agy', 'opencode'),
    agent('c', 'done', 30, 'o-claude', 'claude', { source: 'claude', agent: 'web-fetch' })
  ]
  assert.deepEqual(historyProviders(finished, orchestrators), ['antigravity', 'claude', 'opencode'])
  assert.equal(matchesProvider(finished[0]!, orchestrators.get('o-claude'), 'claude'), true)
  assert.equal(matchesProvider(finished[0]!, orchestrators.get('o-claude'), 'antigravity'), true)
  assert.equal(matchesProvider(finished[0]!, orchestrators.get('o-claude'), 'opencode'), false)
  assert.equal(subagentRole(finished[2]!), 'web-fetch')
  assert.equal(subagentRole(finished[0]!), '')
})
